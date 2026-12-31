// Test templates and file checks: what their VM gets, names, uploads, Defender, auto sign-in.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('test template readiness: Windows and Linux answers become a checklist', async () => {
  const { windowsItems, linuxItems, WINDOWS_SCRIPT } = await import('../src/checkready.js');
  const good = windowsItems('noise\n{"defender":{"on":true,"realtime":true,"signatureAgeDays":1},"powershell":"5.1.26100","arch":"ARM64","build":26100,"users":["tester"],"autoSignIn":true}');
  assert.ok(good.every((x) => x.ok), JSON.stringify(good));
  assert.match(good.find((x) => x.id === 'user').label, /tester/);
  const off = windowsItems('{"defender":{"on":true,"realtime":false,"signatureAgeDays":40},"users":[]}');
  assert.equal(off.find((x) => x.id === 'defender').ok, false);
  assert.match(off.find((x) => x.id === 'signatures').label, /40 days/);
  assert.ok(off.every((x) => !x.blocking), 'Defender, definitions and signing in are warnings, not blockers');
  const sign = off.find((x) => x.id === 'autosignin');
  assert.equal(sign.ok, false);
  assert.match(sign.hint, /AutoAdminLogon/);
  assert.match(WINDOWS_SCRIPT, /AutoAdminLogon/);
  const fast = windowsItems('{"defender":{"on":true,"realtime":true,"signatureAgeDays":1},"users":["tester"],"fastStartup":1}').find((x) => x.id === 'faststartup');
  assert.deepEqual([fast.ok, fast.blocking], [false, true], 'copies of a hibernated Windows never answer');
  assert.match(fast.hint, /HiberbootEnabled 0/);
  const broken = windowsItems('not json');
  assert.equal(broken[0].blocking, true);
  assert.equal(broken[0].ok, false);
  const lin = linuxItems('strace\nfile\n');
  assert.equal(lin.find((x) => x.id === 'tool-strace').ok, true);
  assert.equal(lin.find((x) => x.id === 'tool-python3').ok, false);
  assert.match(lin.find((x) => x.id === 'tool-python3').hint, /apt install python3/);
  assert.doesNotMatch(WINDOWS_SCRIPT, /Set-MpPreference|Disable/i, 'the check only reads; it never turns Defender off');
});

test('file check: the VM is an isolated copy, on no network or the fake internet only', async () => {
  const fc = await import('../src/filecheck.js');
  const isolation = await import('../src/isolation.js');
  const spec = { id: 'tpl12345', name: 'win', os: 'windows', arch: 'aarch64', engine: 'qemu', cpus: 4, memoryMB: 8192,
    network: { mode: 'nat' }, shares: [{ tag: 'x', path: '/Users/x' }], clipboard: true, isolated: true };
  const r = { id: 'fck0123abcd', network: 'none', template: { id: 'tpl12345', name: 'win', spec } };
  const s = fc.checkSpec(r);
  assert.equal(s.id, 'fck0123abcd');
  assert.equal(s.isolated, true);
  assert.equal(s.disguise, true);
  assert.deepEqual(s.network, { mode: 'none' });
  assert.deepEqual(s.nics, []);
  const locked = isolation.lockDown(s); // what qemu.start really runs
  assert.deepEqual([locked.shares, locked.clipboard], [[], false]);
  assert.deepEqual(fc.checkSpec({ ...r, network: 'fakenet' }).network, { mode: 'internal', name: 'fakenet' });
  assert.throws(() => fc.validateRequest({ template: { id: 'tpl12345', spec: { ...spec, os: 'macos' } } }), /Windows or Linux/);
  assert.throws(() => fc.validateRequest({ template: { id: 'tpl12345', spec }, durationSec: 5 }), /durationSec/);
  assert.equal(fc.validateRequest({ template: { id: 'tpl12345', spec }, network: 'internet' }).network, 'none', 'no real internet, ever');
});

test('file check: names in the VM and the opening scripts never splice in raw text', async () => {
  const fc = await import('../src/filecheck.js');
  const sha = 'ab'.repeat(32);
  assert.equal(fc.guestFileName('Invoice 2026.EXE'), 'Invoice-2026.exe');
  assert.equal(fc.guestFileName('notes'), 'notes');
  assert.equal(fc.guestFileName('x.$(rm -rf)'), 'x-rm--rf');
  assert.equal(fc.guestFileName('%PATH%&calc.bat'), 'PATH-calc.bat');
  for (const lab of ['malware-sample.exe', `${sha}.exe`, '.exe', '日本.exe']) assert.equal(fc.guestFileName(lab), 'Setup.exe', 'a name that gives a lab away, or has no plain letters');
  assert.equal(fc.cleanFileName('C:\\evil\\..\\a"b.exe'), 'a_b.exe');
  // a long name full of spaces is an old way to hide the .exe: without it the file wouldn't be started as a program
  const hidden = fc.cleanFileName(`Invoice.pdf${' '.repeat(180)}.exe`);
  assert.equal(hidden, 'Invoice.pdf.exe');
  assert.match(fc.guestFileName(fc.cleanFileName(`${'Invoice '.repeat(25)}.exe`)), /\.exe$/);
  const ps = fc.windowsOpenScript("C:\\Users\\o'brien\\Downloads\\sample-abababab.exe", "o'brien");
  assert.doesNotMatch(ps, /o'brien/, 'values arrive base64-encoded');
  assert.match(ps, /LogonType Interactive/);
  assert.match(fc.LINUX_OPEN_SCRIPT, /runuser -u "\$u"/);
});

test('file check: the upload is hashed, size-limited and stored read-only, then queued', async () => {
  const fc = await import('../src/filecheck.js');
  const { Readable } = await import('node:stream');
  const crypto = await import('node:crypto');
  const spec = { id: 'tplzzzz1', os: 'linux', arch: 'aarch64', engine: 'qemu' };
  const run = fc.createRun({ template: { id: 'tplzzzz1', name: 't', spec }, fileName: 'eicar.com', durationSec: 60 });
  assert.match(run.id, /^fck[a-f0-9]{8}$/);
  assert.equal(run.state, 'uploading');
  const body = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
  const got = await fc.receiveFile(run.id, Readable.from([Buffer.from(body)]));
  assert.equal(got.sha256, crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(got.size, body.length);
  await assert.rejects(() => fc.receiveFile(run.id, Readable.from([Buffer.from('x')])), /already has its file/);
  const empty = fc.createRun({ template: { id: 'tplzzzz1', name: 't', spec }, fileName: 'e' });
  await assert.rejects(() => fc.receiveFile(empty.id, Readable.from([])), /empty/);
  // no such template, so the run ends in an error once it tries to clone; it must not hang
  for (let i = 0; i < 50 && !fc.getRun(run.id).final; i++) await new Promise((r) => setTimeout(r, 50));
  const done = fc.getRun(run.id);
  assert.ok(done.final, done.state);
  assert.ok(!fs.existsSync(path.join(process.env.VMM_DATA_DIR, 'filecheck', run.id, 'sample')), 'the Mac keeps no copy of the file');
  fc.deleteRun(run.id);
  fc.deleteRun(empty.id);
});

test('file check: Windows 11 is named as such, and what Defender found becomes red flags', async () => {
  const { windowsName } = await import('../src/guestagent.js');
  assert.equal(windowsName({ 'pretty-name': 'Windows 10 Pro', 'kernel-release': '26100' }), 'Windows 11 Pro');
  assert.equal(windowsName({ 'pretty-name': 'Windows 10 Pro', 'kernel-release': '19045' }), 'Windows 10 Pro');
  assert.equal(windowsName({}), null);
  const fc = await import('../src/filecheck.js');
  const ps = fc.defenderScript("C:\\Users\\Public\\Downloads\\sample-275a021b.com");
  assert.match(ps, /LastBootUpTime/, "only this copy's detections, or ones naming the file");
  assert.match(ps, /Start-MpScan -ScanType CustomScan -ScanPath \$path/, 'the file is scanned again at the end');
  assert.doesNotMatch(ps, /sample-275a021b/, 'the path arrives base64-encoded');
  assert.match(fc.DEFENDER_READY_SCRIPT, /RealTimeProtectionEnabled/);
  const one = fc.parseDefender('x\n{"ok":true,"detections":{"name":"Virus:DOS/EICAR_Test_File","severity":5,"files":["file:_C:\\\\Users\\\\Public\\\\Downloads\\\\sample-275a021b.com"],"removed":true}}');
  assert.equal(one.checked, true);
  assert.deepEqual(one.detections.map((d) => [d.name, d.severity, d.removed]), [['Virus:DOS/EICAR_Test_File', 'severe', true]]);
  assert.match(one.detections[0].files[0], /sample-275a021b\.com/);
  const d = { name: 'Virus:DOS/EICAR_Test_File', severity: 5, files: ['file:_C:\\x.com'], removed: true };
  assert.equal(fc.parseDefender(JSON.stringify({ ok: true, detections: [d, d, { ...d, files: ['file:_C:\\y.com'] }] })).detections.length, 2, 'the same find is listed once');
  assert.deepEqual(fc.parseDefender('{"ok":true,"realtime":true,"fileThere":false,"dropped":2,"detections":[]}'),
    { checked: true, realtime: true, scanned: false, fileThere: false, dropped: 2, detections: [] });
  assert.equal(fc.parseDefender('{"ok":true,"detections":[]}').realtime, false, 'no answer about protection is not "on"');
  assert.equal(fc.parseDefender('{"ok":false,"error":"Access denied"}').error, 'Access denied');
  assert.equal(fc.parseDefender('').checked, false);
});

test('file check: cancelled while the file is uploading, it stays cancelled', async () => {
  const fc = await import('../src/filecheck.js');
  const { PassThrough } = await import('node:stream');
  const spec = { id: 'tplzzzz2', os: 'linux', arch: 'aarch64', engine: 'qemu' };
  const run = fc.createRun({ template: { id: 'tplzzzz2', name: 't', spec }, fileName: 'slow.bin', durationSec: 60 });
  const body = new PassThrough();
  const got = fc.receiveFile(run.id, body);
  body.write('first half ');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fc.cancelRun(run.id)).state, 'cancelled');
  body.end('second half');
  await assert.rejects(got, /cancelled while the file was uploading/);
  assert.equal(fc.getRun(run.id).state, 'cancelled', 'the check never runs');
  assert.ok(!fs.existsSync(path.join(process.env.VMM_DATA_DIR, 'filecheck', run.id, 'sample')), 'and its file is gone');
  fc.deleteRun(run.id);
});

test('auto sign-in: what is typed goes into the script only as base64', async () => {
  const c = await import('../src/checkready.js');
  const evil = "x'; Remove-Item C:\\ -Recurse; '$(calc)";
  const script = c.autoSignInScript('tester', evil);
  assert.ok(!script.includes(evil) && !script.includes('$(calc)'), 'the password is not in the script as text');
  assert.ok(script.includes(Buffer.from(evil, 'utf8').toString('base64')));
  assert.match(script, /\[VmmLsa\]::Logon\(\$u, \$p\)/, 'the password is checked by signing in with it, before it is stored');
  assert.ok(script.indexOf('[VmmLsa]::Logon') < script.indexOf('AutoAdminLogon'));
  assert.deepEqual(c.autoSignInRequest({ user: ' tester ', password: 'p w' }), { user: 'tester', password: 'p w' });
  for (const bad of [{}, { user: 'a\\b', password: 'x' }, { user: '..', password: 'x' }, { user: 'x'.repeat(21), password: 'x' },
    { user: 'tester', password: 'a\nb' }, { user: 'tester', password: 'x'.repeat(128) }, { user: 'tester', password: 5 }]) {
    assert.throws(() => c.autoSignInRequest(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('auto sign-in: the answer from the VM becomes a result or a clear error', async () => {
  const c = await import('../src/checkready.js');
  const agent = (word) => ({
    async cmd(name) {
      if (name === 'guest-exec') return { pid: 1 };
      return { exited: true, exitcode: 0, 'out-data': Buffer.from(`${word}\n`).toString('base64') };
    },
  });
  const win = { os: 'windows' };
  const body = { user: 'tester', password: 'secret-pass' };
  assert.deepEqual(await c.autoSignIn(agent('on'), win, body), { on: true, user: 'tester' });
  await assert.rejects(c.autoSignIn(agent('badpassword'), win, body), (e) => e.status === 400 && !e.message.includes('secret-pass'));
  await assert.rejects(c.autoSignIn(agent('nouser'), win, body), (e) => e.status === 400 && /tester/.test(e.message));
  await assert.rejects(c.autoSignIn(agent('???'), win, body), (e) => e.status === 502);
  await assert.rejects(c.autoSignIn(agent('on'), { os: 'linux' }, body), (e) => e.status === 400);
});

test('auto sign-in: off removes the stored password', async () => {
  const c = await import('../src/checkready.js');
  assert.match(c.AUTO_SIGNIN_OFF_SCRIPT, /AutoAdminLogon -Value '0'/);
  assert.match(c.AUTO_SIGNIN_OFF_SCRIPT, /Remove-ItemProperty -Path \$w -Name DefaultPassword/);
  const agent = (word) => ({ async cmd(name) { return name === 'guest-exec' ? { pid: 1 } : { exited: true, exitcode: 0, 'out-data': Buffer.from(`${word}\n`).toString('base64') }; } });
  assert.deepEqual(await c.autoSignIn(agent('off'), { os: 'windows' }, { off: true }), { on: false });
  await assert.rejects(c.autoSignIn(agent('stillthere'), { os: 'windows' }, { off: true }), (e) => e.status === 502);
});

test('auto sign-in: the password goes into the LSA secret, never the plain registry value', async () => {
  const c = await import('../src/checkready.js');
  const script = c.autoSignInScript('tester', 'pw');
  assert.match(script, /\[VmmLsa\]::Store\('DefaultPassword', \$p\)/, 'Winlogon reads the secret first, so a stale one is replaced');
  assert.doesNotMatch(script, /-Name DefaultPassword -Value \$p/, 'no plain-text copy in the registry');
  assert.match(script, /if \(\$p -eq ''\)/, 'only a blank password goes in the registry, as an empty value');
  assert.match(script, /Remove-ItemProperty -Path \$w -Name DefaultPassword/, 'an old plain-text copy is removed');
  assert.ok(script.indexOf('[VmmLsa]::Logon') < script.indexOf("Store('DefaultPassword'"), 'checked before it is stored');
  assert.ok(script.indexOf("Store('DefaultPassword'") < script.indexOf("AutoAdminLogon -Value '1'"), 'stored before it is turned on');
  assert.match(c.AUTO_SIGNIN_OFF_SCRIPT, /\[VmmLsa\]::Store\('DefaultPassword', \[NullString\]::Value\)/, 'off deletes the secret too (a plain $null would store an empty one)');
  const agent = (word) => ({ async cmd(name) { return name === 'guest-exec' ? { pid: 1 } : { exited: true, exitcode: 0, 'out-data': Buffer.from(`${word}\n`).toString('base64') }; } });
  await assert.rejects(c.autoSignIn(agent('nosecret'), { os: 'windows' }, { user: 'tester', password: 'pw' }), (e) => e.status === 502 && /store the password/.test(e.message));
});

test('auto sign-in: the readiness check says why it would fail, never the password', async () => {
  const c = await import('../src/checkready.js');
  const s = c.AUTO_SIGNIN_STATE_SCRIPT;
  assert.match(s, /\[VmmLsa\]::Read\('DefaultPassword'\)/, 'tests the password Winlogon will use: the secret first');
  assert.match(s, /\[VmmLsa\]::Logon\(\$r\.user, \$p\)/);
  assert.doesNotMatch(s, /\$r\.\w+ = \$p\b/, 'the password itself is never in the answer');
  const one = (x) => c.autoSignInItem(JSON.stringify({ on: true, user: 'tester', domain: 'PC', computer: 'PC', regPassword: false, passwordless: 0, userEnabled: true, secret: true, works: true, ...x }));
  assert.equal(one({}).ok, true);
  assert.equal(one({}).label, 'Windows signs in by itself (as tester)');
  assert.match(one({ works: false }).hint, /doesn't work for tester/);
  assert.match(one({ works: false }).hint, /saved sign-in password overrides it/);
  assert.match(one({ works: null, secret: false }).hint, /no password saved/);
  assert.match(one({ passwordless: 2 }).hint, /Windows Hello/);
  assert.match(one({ userEnabled: false }).hint, /no enabled local account/);
  assert.match(one({ domain: 'OTHER' }).hint, /signs in to "OTHER"/);
  assert.equal(one({ domain: '.' }).ok, true, '"." is this computer');
  assert.match(one({ logonCount: 0 }).hint, /run out/);
  assert.equal(one({ logonCount: 3 }).ok, true);
  assert.equal(c.autoSignInItem(JSON.stringify({ on: false })).ok, false);
  assert.equal(c.autoSignInItem('not json', true).ok, true, 'falls back to the first check');
  assert.equal(c.autoSignInItem('', false).ok, false);
});

test('auto sign-in: an account with no password works too', async () => {
  const c = await import('../src/checkready.js');
  assert.deepEqual(c.autoSignInRequest({ user: 'tester', password: '' }), { user: 'tester', password: '' });
  const script = c.autoSignInScript('tester', '');
  assert.match(script, /Logon\(\$u, \$p\) -notin @\(0, 1327\)/, 'a right blank password is "restricted" (1327), not wrong (1326)');
  assert.match(script, /Store\('DefaultPassword', \[NullString\]::Value\)/, 'an old saved secret would win over the empty password');
});

test('auto sign-in: the account from setup is read back from the answer file', async () => {
  const w = await import('../src/windrivers.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-unattend-'));
  try {
    assert.equal(w.setupAccount(dir), null, 'no answer file: nothing known');
    fs.writeFileSync(path.join(dir, w.UNATTEND), w.unattendXml('aarch64', { name: 'tester', password: `a&b<c>"d'e` }, 'vm'));
    assert.deepEqual(w.setupAccount(dir), { name: 'tester', password: `a&b<c>"d'e` });
    fs.writeFileSync(path.join(dir, w.UNATTEND), w.unattendXml('aarch64', { name: 'tester' }, 'vm'));
    assert.deepEqual(w.setupAccount(dir), { name: 'tester', password: '' }, 'made without a password');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auto sign-in: turning it on also turns off "only allow Windows Hello sign-in"', async () => {
  const c = await import('../src/checkready.js');
  const script = c.autoSignInScript('tester', 'pw');
  assert.match(script, /DevicePasswordLessBuildVersion -Value 0 -Type DWord/);
  assert.ok(script.indexOf('[VmmLsa]::Logon') < script.indexOf('DevicePasswordLessBuildVersion'), 'only after the password is checked');
});

test('file check: Windows with auto sign-in waits for the user before opening the file', async () => {
  const fc = await import('../src/filecheck.js');
  assert.match(fc.WINDOWS_AUTOLOGON_SCRIPT, /Winlogon'/);
  assert.match(fc.WINDOWS_AUTOLOGON_SCRIPT, /\.AutoAdminLogon$/);
  const src = fs.readFileSync(new URL('../src/filecheck.js', import.meta.url), 'utf8');
  const inside = src.slice(src.indexOf('async function prepareInside('));
  assert.match(inside.slice(0, inside.indexOf('\n}\n')), /await waitForSignIn\(say, qga, booted, ctl\)/, 'preparing the VM waits');
  const run = src.slice(src.indexOf('async function execute('));
  const prepared = run.indexOf('await prepareInside(say, p.qga, booted, ctl)');
  assert.ok(prepared > 0 && prepared < run.indexOf('windowsOpenScript(put.path'), 'it waits before the file opens');
  assert.match(src, /while \(Date\.now\(\) < by && !ctl\.cancel\)/, 'a cancel ends the wait');
});

test('file check: in the copy, an administrator gets no admin question; the name arrives as base64', async () => {
  const { windowsAllowAdminScript } = await import('../src/filecheck.js');
  const s = windowsAllowAdminScript("te'ster");
  assert.match(s, /ConsentPromptBehaviorAdmin -Value 0/);
  assert.match(s, /PromptOnSecureDesktop -Value 0/);
  assert.doesNotMatch(s, /te'ster/);
  assert.doesNotMatch(s, /EnableLUA/, 'programs still have to ask, so the report can say that they did');
});

test('file check: more time is added up to an hour in all, and only while the file runs', async () => {
  const { laterEnd, changeTime } = await import('../src/filecheck.js');
  assert.equal(laterEnd(300e3, 0, 300), 600e3);
  assert.equal(laterEnd(3500e3, 0, 300), 3600e3);
  assert.throws(() => laterEnd(3600e3, 0, 300), /an hour at most/);
  for (const bad of [0, -5, 'x', undefined, 1e9]) assert.throws(() => laterEnd(300e3, 0, bad), /between/);
  assert.throws(() => changeTime('fck00000000', { finish: true }), (e) => e.status >= 400);
});

test('file check: the longest check gets screenshots until its end', async () => {
  const { SHOT_EVERY_MS, MAX_SHOTS, shot } = await import('../src/filecheck.js');
  assert.ok(MAX_SHOTS * SHOT_EVERY_MS > 3600e3);
  assert.throws(() => shot('fck00000000', MAX_SHOTS), /no such screenshot/, 'a number this high can be asked for');
});

test('file check: its page gets the run, the time and the log; nobody takes over a check that is not running', async () => {
  const { createRun, liveView, tookOver, cancelRun, deleteRun } = await import('../src/filecheck.js');
  const r = createRun({ fileName: 'a.exe', template: { id: 'tpl00001', name: 'tpl', spec: { os: 'windows' } } });
  const v = liveView(r.id);
  assert.equal(v.run.state, 'uploading');
  assert.equal('spec' in v.run.template, false);
  assert.deepEqual([v.live, v.reporting], [null, false]);
  assert.ok(Math.abs(Date.parse(v.now) - Date.now()) < 5000);
  assert.throws(() => tookOver(r.id), (e) => e.status === 409);
  await cancelRun(r.id);
  assert.match(liveView(r.id).log, /Cancelled/);
  await deleteRun(r.id);
  assert.throws(() => liveView(r.id), (e) => e.status === 404);
});
