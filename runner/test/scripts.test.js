// The shell scripts James runs on the Mac.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
