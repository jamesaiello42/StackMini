// The shell scripts James runs on the Mac.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

test('shell scripts: no $NAME right before a special character such as …', () => {
  // macOS's own bash (3.2) takes the first byte of the … as part of the name, so "$IFACE…" stops
  // the script with "unbound variable". "${IFACE}…" works everywhere.
  const root = new URL('../../', import.meta.url);
  const inFolder = (dir) => fs.readdirSync(new URL(dir, root)).map((n) => `${dir}${n}`);
  const files = ['setup.sh', 'install.sh', ...inFolder('runner/scripts/'), ...inFolder('scripts/').filter((n) => n.endsWith('.sh'))].filter((n) => !/\/\._/.test(n));
  assert.ok(files.includes('runner/scripts/enable-bridged-macos.sh'));
  for (const f of files) {
    const bad = fs.readFileSync(new URL(f, root), 'utf8').match(/\$[A-Za-z_]\w*[^\x00-\x7f]/g);
    assert.equal(bad, null, `${f}: write \${NAME} in ${bad}`);
  }
});

test('bridging service: waits for the connection, gives up on a socket_vmnet that hangs, and stops cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bridge-'));
  const at = (n) => path.join(dir, n);
  const tool = (name, text) => fs.writeFileSync(at(name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  const read = (n) => { try { return fs.readFileSync(at(n), 'utf8'); } catch { return ''; } };
  const until = async (what, fn) => { for (let i = 0; i < 150; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(`waited for ${what}; the log says: ${read('log')}`); };
  fs.copyFileSync(new URL('../scripts/bridge-service.sh', import.meta.url), at('bridge-service.sh'));
  tool('ifconfig', `[ -f ${at('connected')} ] && echo "status: active" || exit 1`);
  // stands in for socket_vmnet: makes its socket first, like the real one, then hangs or gets going
  tool('socket_vmnet', `trap '[ -f ${at('hang')} ] || exit 0' TERM\necho "$@" > ${at('args')}\necho $$ > ${at('pid')}\ntouch "\${@: -1}"\n[ -f ${at('hang')} ] || echo "INFO | * vmnet_interface_id: X" >&2\nwhile :; do sleep 0.1; done`);
  const alive = () => { try { process.kill(Number(read('pid')), 0); return true; } catch { return false; } };
  const start = () => {
    const p = spawn('bash', [at('bridge-service.sh'), 'en9', at('sock'), at('log'), '2', '1'], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    return { p, ended: new Promise((r) => { p.on('exit', (code) => r(code)); }) };
  };
  let service;
  try {
    fs.writeFileSync(at('sock'), ''); // left over from before
    fs.writeFileSync(at('hang'), '');
    service = start();
    await until('the wait for the connection', () => read('log').includes('Waiting for en9'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(read('args'), '', 'socket_vmnet is not started without a connection');
    assert.ok(!fs.existsSync(at('sock')), 'StackMini must not see a socket that nobody answers');
    fs.writeFileSync(at('connected'), '');
    assert.equal(await service.ended, 1, 'ends, so that launchd starts it again');
    assert.match(read('log'), /didn't start on en9/);
    assert.ok(!alive(), 'the one that hung is gone');
    assert.ok(!fs.existsSync(at('sock')));

    fs.rmSync(at('hang'));
    service = start();
    await until('the bridge', () => read('log').includes('en9 is ready'));
    assert.match(read('args'), /^--vmnet-mode=bridged --vmnet-interface=en9 --socket-group=staff \S+\/sock$/m);
    assert.match(read('log.1'), /didn't start on en9/, 'the log of the failed start is kept');
    service.p.kill('SIGTERM');
    assert.equal(await service.ended, 0);
    assert.ok(!alive());
    assert.ok(!fs.existsSync(at('sock')));
  } finally {
    service?.p.kill('SIGKILL');
    if (alive()) process.kill(Number(read('pid')), 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
