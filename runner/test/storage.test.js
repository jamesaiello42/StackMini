// VM folders, backups, appliances and Recently deleted.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('backup paths cannot escape the backup folder', async () => {
  const { readManifest, deleteBackup } = await import('../src/backup.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-bk-'));
  const dest = path.join(root, 'backups');
  fs.mkdirSync(path.join(dest, 'web-ab12', '2026-01-01T00-00-00'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'web-ab12', '2026-01-01T00-00-00', 'vm.json'), '{"vm":{"name":"web"}}');
  fs.mkdirSync(path.join(root, 'victim'), { recursive: true });
  fs.writeFileSync(path.join(root, 'victim', 'vm.json'), '{}');
  assert.equal(readManifest(dest, 'web-ab12/2026-01-01T00-00-00').vm.name, 'web');
  for (const bad of ['../victim', './web-ab12', '../../etc', 'a/..', 'web-ab12/2026-01-01T00-00-00/x', '']) {
    assert.throws(() => deleteBackup(dest, bad), /bad backup path/, bad);
  }
  assert.ok(fs.existsSync(path.join(root, 'victim', 'vm.json')));
  // deleting the last backup of a VM removes its now-empty folder; one with backups left stays
  fs.mkdirSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00', 'vm.json'), '{}');
  deleteBackup(dest, 'web-ab12/2026-01-01T00-00-00');
  assert.ok(fs.existsSync(path.join(dest, 'web-ab12', '2026-01-02T00-00-00', 'vm.json')));
  deleteBackup(dest, 'web-ab12/2026-01-02T00-00-00');
  assert.equal(fs.existsSync(path.join(dest, 'web-ab12')), false);
  assert.ok(fs.existsSync(dest), 'the backup folder itself stays');
  fs.rmSync(root, { recursive: true, force: true });
});

test('restoring a backup brings back every file, leaves the backup alone and cleans up after a failure', async () => {
  const { restoreBackup } = await import('../src/backup.js');
  const { vmDir } = await import('../src/util.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-rs-'));
  const set = path.join(root, 'web-ab12', '2026-01-01T00-00-00');
  fs.mkdirSync(path.join(set, 'tpm'), { recursive: true });
  const files = ['disk.qcow2', 'disk-d1.qcow2', 'efi-vars.fd', 'efi-vars.standard.fd', 'efi-code.fd', 'efi-firmware.txt', 'cidata.iso', 'encryption.json', 'tpm/tpm2-00.permall'];
  // the disks start like a qcow2 image that names no other file
  const contents = (f) => `${/^disk/.test(f) ? `QFI\u00fb\0\0\0\u0003${'\0'.repeat(72)}` : ''}contents of ${f}`;
  for (const f of files) fs.writeFileSync(path.join(set, f), contents(f), 'latin1');
  fs.writeFileSync(path.join(set, 'vm.json'), '{"vm":{"name":"web"}}');
  const id = 'rest0001';
  try {
    await restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id, name: 'web (restored)' });
    for (const f of files) {
      assert.equal(fs.readFileSync(path.join(vmDir(id), f), 'latin1'), contents(f), f);
      assert.equal(fs.readFileSync(path.join(set, f), 'latin1'), contents(f), `${f} in the backup`);
    }
    // a cloud image's VM that had run has to look for its network card again, and one that never ran still needs its first start
    for (const [vm, backup, kept] of [[{}, { started: true }, false], [{}, { started: false }, true], [{}, { live: true }, false], [{ lastAction: { action: 'stop' } }, {}, false], [{}, {}, true]]) {
      fs.writeFileSync(path.join(set, 'vm.json'), JSON.stringify({ vm, backup }));
      await restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id: 'rest0003', name: 'web', cloudInit: { username: 'dev' } });
      const seed = fs.readFileSync(path.join(vmDir('rest0003'), 'cidata.iso'), 'latin1');
      assert.equal(seed === contents('cidata.iso'), kept, JSON.stringify({ vm, backup }));
      if (!kept) assert.match(seed, /instance-id: vmm-rest0003-/);
      fs.rmSync(vmDir('rest0003'), { recursive: true });
    }
    // never over a VM that exists
    fs.writeFileSync(path.join(vmDir(id), 'disk.qcow2'), 'newer work');
    await assert.rejects(restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id, name: 'web' }), /target exists/);
    assert.equal(fs.readFileSync(path.join(vmDir(id), 'disk.qcow2'), 'utf8'), 'newer work');
    // a backup without its disk fails and leaves no half-restored VM
    fs.rmSync(path.join(set, 'disk.qcow2'));
    await assert.rejects(restoreBackup(root, 'web-ab12/2026-01-01T00-00-00', { id: 'rest0002', name: 'web' }), /no disk\.qcow2/);
    assert.equal(fs.existsSync(vmDir('rest0002')), false);
  } finally {
    fs.rmSync(vmDir(id), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shared folder paths: must exist, never the data folder', async () => {
  const { checkSharePath } = await import('../src/qemu.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('../src/util.js');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  assert.throws(() => checkSharePath('relative/dir'), /absolute/);
  assert.throws(() => checkSharePath('/no/such/folder/here'), /doesn't exist/);
  assert.throws(() => checkSharePath('/'), /whole disk/);
  assert.throws(() => checkSharePath(DATA_DIR), /data folder/);
  assert.throws(() => checkSharePath(path.dirname(DATA_DIR)), /data folder/);
  const ok = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'vmm-share-'));
  assert.equal(checkSharePath(ok), fs.realpathSync(ok));
  fs.rmSync(ok, { recursive: true });
});

test('OVF: export descriptor reads back; VirtualBox and VMware descriptors parse', async () => {
  const { buildOvf, parseOvf } = await import('../src/appliance.js');
  const xml = buildOvf({ id: 'x', name: 'Dev <box> & co', os: 'windows', arch: 'aarch64', cpus: 4, memoryMB: 8192, firmware: 'uefi', tpm: true, notes: 'hi' },
    [{ href: 'a-disk1.vmdk', size: 10, capacity: 64 * 1024 ** 3 }, { href: 'a-disk2.vmdk', size: 10, capacity: 8 * 1024 ** 3 }]);
  const r = parseOvf(xml);
  assert.deepEqual({ ...r, disks: r.disks.map((d) => [d.href, d.capacity]) }, {
    name: 'Dev <box> & co', os: 'windows', arch: 'aarch64', firmware: 'uefi', tpm: true, cpus: 4, memoryMB: 8192, notes: 'hi',
    disks: [['a-disk1.vmdk', 64 * 1024 ** 3], ['a-disk2.vmdk', 8 * 1024 ** 3]],
  });
  // a cloud image's VM says so, because the copy has to look for its network card again
  const linux = (cloudInit) => parseOvf(buildOvf({ name: 'web', os: 'linux', arch: 'x86_64', cpus: 1, memoryMB: 512, cloudInit }, [])).cloudInit;
  assert.deepEqual([linux({ username: 'dev' }), linux(null)], [true, undefined]);
  // shaped like VirtualBox 7's File → Export Appliance
  const vbox = `<?xml version="1.0"?><Envelope ovf:version="1.0" xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="x" xmlns:vbox="http://www.virtualbox.org/ovf/machine">
  <References><File ovf:id="file1" ovf:href="Ubuntu-disk001.vmdk"/></References>
  <DiskSection><Info>x</Info><Disk ovf:capacity="26843545600" ovf:diskId="vmdisk1" ovf:fileRef="file1" ovf:format="http://www.vmware.com/interfaces/specifications/vmdk.html#streamOptimized"/></DiskSection>
  <VirtualSystem ovf:id="Ubuntu Server"><Info>A virtual machine</Info>
    <OperatingSystemSection ovf:id="94"><Info>x</Info><Description>Ubuntu</Description><vbox:OSType ovf:required="false">Ubuntu_64</vbox:OSType></OperatingSystemSection>
    <VirtualHardwareSection><Info>x</Info>
      <Item><rasd:Caption>2 virtual CPU</rasd:Caption><rasd:InstanceID>1</rasd:InstanceID><rasd:ResourceType>3</rasd:ResourceType><rasd:VirtualQuantity>2</rasd:VirtualQuantity></Item>
      <Item><rasd:AllocationUnits>MegaBytes</rasd:AllocationUnits><rasd:InstanceID>2</rasd:InstanceID><rasd:ResourceType>4</rasd:ResourceType><rasd:VirtualQuantity>4096</rasd:VirtualQuantity></Item>
      <Item><rasd:HostResource>/disk/vmdisk1</rasd:HostResource><rasd:InstanceID>9</rasd:InstanceID><rasd:Parent>3</rasd:Parent><rasd:ResourceType>17</rasd:ResourceType></Item>
    </VirtualHardwareSection>
    <vbox:Machine ovf:required="false" version="1.19-macosx" uuid="{x}" name="Ubuntu Server"><Hardware><Firmware type="EFI"/></Hardware></vbox:Machine>
  </VirtualSystem></Envelope>`;
  const v = parseOvf(vbox);
  assert.equal(v.name, 'Ubuntu Server');
  assert.deepEqual([v.os, v.arch, v.firmware, v.cpus, v.memoryMB, v.disks[0].href, v.disks[0].capacity], ['linux', 'x86_64', 'uefi', 2, 4096, 'Ubuntu-disk001.vmdk', 26843545600]);
  // VMware Fusion on Apple Silicon: ARM guest, GB capacity units
  const vmw = vbox.replace('ovf:capacity="26843545600"', 'ovf:capacity="40" ovf:capacityAllocationUnits="byte * 2^30"')
    .replace('<Description>Ubuntu</Description><vbox:OSType ovf:required="false">Ubuntu_64</vbox:OSType>', '').replace('ovf:id="94">', 'ovf:id="101" vmw:osType="arm-windows11-64">')
    .replace(/<vbox:Machine[\s\S]*<\/vbox:Machine>/, '');
  const w = parseOvf(vmw);
  // an older Windows needs the older PC: its version is kept in our own files and read from others
  const xp = buildOvf({ id: 'x', name: 'Old', os: 'windows', winVersion: 'xp', arch: 'x86_64', cpus: 1, memoryMB: 512, firmware: 'bios' }, []);
  assert.equal(parseOvf(xp).winVersion, 'xp');
  const named = (text) => { const o = parseOvf(vbox.replace('Ubuntu_64', text).replace('<Description>Ubuntu</Description>', '')); return [o.os, o.winVersion]; };
  assert.deepEqual(['WindowsXP', 'Windows98', 'WindowsMe', 'Windows7_64', 'Windows10_64', 'windows9_64Guest', 'Windows11_64', 'MacOS_64 Darwin'].map(named),
    [['windows', 'xp'], ['windows', '9x'], ['windows', '9x'], ['windows', '7'], ['windows', '10'], ['windows', '10'], ['windows', undefined], ['other', undefined]]);
  assert.deepEqual([w.os, w.arch, w.firmware, w.disks[0].capacity], ['windows', 'aarch64', 'uefi', 40 * 1024 ** 3]);
  assert.throws(() => parseOvf('<Envelope/>'), /no virtual machine/);
});

test('tar index reads what VM Manager writes (and long names)', async () => {
  const { readTarIndex } = await import('../src/appliance.js');
  const dir = fs.mkdtempSync('/tmp/vmm-tar-');
  fs.mkdirSync(`${dir}/in`);
  fs.writeFileSync(`${dir}/in/a.ovf`, '<x/>');
  fs.writeFileSync(`${dir}/in/${'d'.repeat(120)}.vmdk`, Buffer.alloc(1500, 7));
  const { execFileSync } = await import('node:child_process');
  execFileSync('tar', ['-cf', `${dir}/x.ova`, '-C', `${dir}/in`, 'a.ovf', `${'d'.repeat(120)}.vmdk`]);
  const idx = readTarIndex(`${dir}/x.ova`);
  assert.deepEqual(idx.map((e) => [e.name, e.size]), [['a.ovf', 4], [`${'d'.repeat(120)}.vmdk`, 1500]]);
  const buf = fs.readFileSync(`${dir}/x.ova`);
  assert.equal(buf.subarray(idx[1].offset, idx[1].offset + 1500).every((b) => b === 7), true);
  // a file over 8 GB can have its size only in the pax header before it (Python's and other tar programs)
  const whole = Buffer.from(execFileSync('tar', ['--format=ustar', '-cf', '-', '-C', `${dir}/in`, 'a.ovf']));
  const pax = Buffer.alloc(1024);
  whole.copy(pax, 0, 0, 512);
  pax.write('00000000012\0', 124); // 10 bytes
  pax.write('x', 156);
  pax.write('10 size=4\n', 512);
  whole.write('00000000000\0', 124);
  fs.writeFileSync(`${dir}/pax.ova`, Buffer.concat([pax, whole]));
  assert.deepEqual(readTarIndex(`${dir}/pax.ova`), [{ name: 'a.ovf', offset: 1536, size: 4 }]);
  fs.rmSync(dir, { recursive: true });
});

test('storage: folder checks, VM folder names, library paths', async () => {
  const { checkFolder, folderName } = await import('../src/storage.js');
  const { dataPath, libraryPath, isoDir } = await import('../src/util.js');
  assert.equal(folderName('Win 11: Pro/x', 'ab12'), 'Win 11_ Pro_x-ab12');
  assert.equal(folderName('', 'ab12'), 'ab12');
  for (const p of ['relative/x', '/usr/local/vms', '/', '/tmp/../etc', '/nonexistent-parent-xyz/child']) {
    assert.throws(() => checkFolder(p), (e) => e.status === 400, p);
  }
  const dir = fs.mkdtempSync('/tmp/vmm-folder-');
  assert.equal(checkFolder(`${dir}/new`).path, fs.realpathSync(`${dir}/new`)); // created
  assert.equal(dataPath('isos/a.iso'), `${isoDir()}/a.iso`);
  assert.throws(() => libraryPath('../x.iso'));
  assert.throws(() => dataPath('isos/../../x.iso'));
  fs.rmSync(dir, { recursive: true });
});

test('folder browser: lists folders (and files on request), falls back to the nearest existing folder', async () => {
  const fsb = await import('../src/fsbrowse.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-fsb-'));
  fs.mkdirSync(path.join(d, 'b'));
  fs.mkdirSync(path.join(d, 'a'));
  fs.mkdirSync(path.join(d, '.hidden'));
  fs.writeFileSync(path.join(d, 'x.iso'), 'x');
  fs.writeFileSync(path.join(d, 'y.txt'), 'y');
  try {
    let r = fsb.list(d);
    assert.deepEqual(r.dirs, ['a', 'b']);
    assert.equal(r.files, undefined);
    r = fsb.list(d, { files: true, ext: 'iso' });
    assert.deepEqual(r.files.map((f) => f.name), ['x.iso']);
    assert.ok(fsb.list(d, { hidden: true }).dirs.includes('.hidden'));
    r = fsb.list(path.join(d, 'new', 'deeper'));
    assert.equal(r.path, d);
    assert.equal(r.missing, path.join(d, 'new', 'deeper'));
    assert.throws(() => fsb.list('relative/path'), /full path/);
    assert.equal(fsb.mkdir(d, 'made').path, path.join(d, 'made'));
    assert.throws(() => fsb.mkdir(d, '../escape'), /can't contain/);
    assert.throws(() => fsb.mkdir(d, 'made'), /already exists/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Recently deleted: trash, list, restore and purge, in the default folder and on another drive', async (t) => {
  const { createVmDir } = await import('../src/storage.js');
  const { moveToTrash, listTrash, restoreFromTrash, purge, purgeExpired, TRASH_DIR } = await import('../src/trash.js');
  const { vmDir, DATA_DIR } = await import('../src/util.js');
  assert.ok(DATA_DIR.includes('scratch') || DATA_DIR.startsWith('/tmp') || DATA_DIR.startsWith('/var') || DATA_DIR.startsWith('/private'), 'tests must not use the real data folder');
  // default folder: a rename into <data>/.trash
  createVmDir('trasha1');
  fs.writeFileSync(`${vmDir('trasha1')}/disk.qcow2`, Buffer.alloc(4096, 1));
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const rec = moveToTrash('trasha1', { entry: { id: 'trasha1', name: 'Alpha', os: 'linux' }, now: t0 });
  assert.equal(rec.key, `trasha1-${t0}`);
  assert.equal(rec.path, `${TRASH_DIR}/trasha1-${t0}`);
  assert.equal(fs.existsSync(vmDir('trasha1')), false);
  assert.ok(fs.existsSync(`${rec.path}/disk.qcow2`));
  let list = listTrash({ now: t0 + 1000 });
  const it = list.items.find((i) => i.key === rec.key);
  assert.equal(it.name, 'Alpha');
  assert.equal(it.available, true);
  assert.equal(it.expired, false);
  assert.ok(it.bytes >= 4096);
  assert.equal(it.purgeAt, '2026-01-08T00:00:00.000Z');
  // restore puts it back with its saved settings
  const back = restoreFromTrash(rec.key);
  assert.deepEqual(back.entry, { id: 'trasha1', name: 'Alpha', os: 'linux' });
  assert.ok(fs.existsSync(`${vmDir('trasha1')}/disk.qcow2`));
  assert.equal(listTrash().items.some((i) => i.key === rec.key), false);
  // a VM on another drive goes to that folder's .trash (still a rename) and comes back as a link
  const ext = fs.mkdtempSync('/tmp/vmm-ext-');
  createVmDir('trashb2', { location: ext, name: 'Beta' });
  const extTarget = fs.realpathSync(vmDir('trashb2'));
  const rb = moveToTrash('trashb2', { entry: { id: 'trashb2', name: 'Beta' }, now: t0 });
  assert.equal(rb.path, `${fs.realpathSync(ext)}/.trash/trashb2-${t0}`);
  assert.equal(fs.existsSync(vmDir('trashb2')), false);
  // the data drive is full: it stays in Recently deleted
  const full = t.mock.method(fs, 'symlinkSync', () => { throw new Error('ENOSPC: no space left on device'); });
  assert.throws(() => restoreFromTrash(rb.key), /ENOSPC/);
  full.mock.restore();
  assert.equal(listTrash({ now: t0 + 1000 }).items.find((i) => i.key === rb.key).available, true);
  restoreFromTrash(rb.key);
  assert.ok(fs.lstatSync(vmDir('trashb2')).isSymbolicLink());
  assert.equal(fs.realpathSync(vmDir('trashb2')), extTarget);
  // restoring over a VM with the same id is refused
  const again = moveToTrash('trasha1', { entry: { id: 'trasha1', name: 'Alpha' }, now: t0 });
  createVmDir('trasha1');
  assert.throws(() => restoreFromTrash(again.key), /same id/);
  // purge erases only the trashed folder
  await purge(again.key);
  assert.equal(fs.existsSync(again.path), false);
  assert.ok(fs.existsSync(vmDir('trasha1')), 'the live VM with the same id is untouched');
  await assert.rejects(() => purge(again.key), /Not in Recently deleted/);
  assert.throws(() => restoreFromTrash('../../etc-1234567890123'), /bad trash item/);
  // items older than 7 days are erased automatically; newer ones stay
  const old = moveToTrash('trashb2', { entry: { name: 'Beta' }, now: t0 });
  createVmDir('trashc3');
  const fresh = moveToTrash('trashc3', { entry: { name: 'Gamma' }, now: t0 + 6 * 86400000 });
  const gone = await purgeExpired({ now: t0 + 7 * 86400000 + 1 });
  assert.deepEqual(gone, [old.key]);
  assert.equal(fs.existsSync(old.path), false);
  assert.ok(fs.existsSync(fresh.path));
  const auditLog = fs.readFileSync(`${DATA_DIR}/audit.log`, 'utf8');
  assert.match(auditLog, /"action":"delete-permanent".*"vmId":"trashb2".*runner \(automatic\)/);
  await purge(fresh.key);
  fs.rmSync(ext, { recursive: true });
});

test('a VM on another drive keeps its sockets in the data folder (ExFAT and FAT drives can\'t hold them)', async () => {
  const { createVmDir } = await import('../src/storage.js');
  const { paths, buildArgs, argsHash, withMovedSockets } = await import('../src/qemu.js');
  const { vmDir, DATA_DIR } = await import('../src/util.js');
  createVmDir('sockin1');
  const inside = paths('sockin1');
  assert.equal(inside.sockDir, inside.dir);
  assert.equal(inside.qmp, `${vmDir('sockin1')}/qmp.sock`);
  assert.equal(inside.tpmSock, `${vmDir('sockin1')}/tpm/swtpm.sock`);
  const ext = fs.mkdtempSync('/tmp/vmm-ext-');
  createVmDir('sockex2', { location: ext, name: 'Ext' });
  const out = paths('sockex2');
  assert.equal(out.sockDir, `${DATA_DIR}/run/sockex2`);
  for (const k of ['qmp', 'vnc', 'qga', 'tpmSock']) assert.ok(out[k].startsWith(`${DATA_DIR}/run/sockex2/`), k);
  assert.ok(out.disk.startsWith(vmDir('sockex2')), 'the disk stays on the drive');
  assert.ok(Buffer.byteLength(out.tpmSock) < 104, 'macOS socket paths are limited to 104 bytes');
  // moved there while suspended: only the sockets' places differ, so its saved memory still fits
  const argsAt = (p) => buildArgs({ id: 'sockex2', name: 'vm', arch: 'x86_64', firmware: 'bios', cpus: 1, memoryMB: 512, tpm: true }, { p, accel: 'tcg', tpm: true });
  const dir = vmDir('sockex2');
  const before = { ...out, sockDir: dir, qmp: `${dir}/qmp.sock`, vnc: `${dir}/vnc.sock`, qga: `${dir}/qga.sock`, tpmSock: `${dir}/tpm/swtpm.sock` };
  assert.notEqual(argsHash(argsAt(out)), argsHash(argsAt(before)));
  assert.deepEqual(withMovedSockets(argsAt(out), 'sockex2'), argsAt(before));
  // a VM that was already running with its sockets in its folder keeps them there
  fs.writeFileSync(`${vmDir('sockex2')}/qmp.sock`, '');
  assert.equal(paths('sockex2').qmp, `${vmDir('sockex2')}/qmp.sock`);
  // deleting the VM takes its socket folder with it
  fs.rmSync(`${vmDir('sockex2')}/qmp.sock`);
  fs.mkdirSync(`${DATA_DIR}/run/sockex2`, { recursive: true });
  const { remove } = await import('../src/qemu.js');
  await remove('sockex2');
  assert.equal(fs.existsSync(`${DATA_DIR}/run/sockex2`), false);
  assert.equal(fs.existsSync(vmDir('sockex2')), false);
});

test('a QEMU VM with no folder reports no location (the runner marks it missing, not just off)', async () => {
  const qemu = await import('../src/qemu.js');
  const st = qemu.status('nosuchvm0');
  assert.equal(st.running, false);
  assert.ok('location' in st);
  assert.equal(st.location, null);
});

test('exports: two VMs never write the same file, and a long file name can be imported again', async (t) => {
  const { exportOva, inspect } = await import('../src/appliance.js');
  const { createVmDir } = await import('../src/storage.js');
  const { paths } = await import('../src/qemu.js');
  const { isoDir } = await import('../src/util.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-exp-'));
  // "convert … OUT" makes OUT a moment later; "info" gives a size
  fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/bin/sh
if [ "$1" = info ]; then echo '{"virtual-size": 1073741824}'; exit 0; fi
sleep 0.3
for out in "$@"; do :; done
echo disk > "$out"
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  const long = `${'n'.repeat(99)}.ova`;
  t.after(() => {
    process.env.PATH = before;
    for (const d of [bin, paths('exptwin1').dir, paths('exptwin2').dir, path.join(isoDir(), long)]) fs.rmSync(d, { recursive: true, force: true });
  });
  fs.mkdirSync(isoDir(), { recursive: true });
  const spec = { name: 'twin', os: 'linux', arch: 'x86_64', cpus: 1, memoryMB: 512, firmware: 'bios' };
  for (const id of ['exptwin1', 'exptwin2']) { createVmDir(id); fs.writeFileSync(paths(id).disk, ''); }
  const first = exportOva('exptwin1', { ...spec, id: 'exptwin1' }, long);
  await assert.rejects(exportOva('exptwin2', { ...spec, id: 'exptwin2' }, long.toUpperCase()), /right now/);
  assert.equal((await first).name, long);
  assert.equal(inspect(long).disks.length, 1);
});

test('a VM whose folder is gone is refused by name, and copying it leaves no folder behind', async () => {
  const qemu = await import('../src/qemu.js');
  const { vmDir } = await import('../src/util.js');
  await assert.rejects(qemu.clone('nofolder1', { id: 'nofolder2', name: 'copy', diskGB: 1 }), (e) => e.status === 409 && /folder isn't there/.test(e.message));
  assert.equal(fs.existsSync(vmDir('nofolder2')), false);
});

test('Recently deleted: a VM from before folders had a marker can be erased; a template waits for its linked clones', async () => {
  const { createVmDir } = await import('../src/storage.js');
  const { moveToTrash, purge, purgeExpired } = await import('../src/trash.js');
  const { vmDir } = await import('../src/util.js');
  fs.mkdirSync(vmDir('oldvm001'), { recursive: true });
  const old = moveToTrash('oldvm001', { entry: { name: 'Old' } });
  await purge(old.key);
  assert.equal(fs.existsSync(old.path), false);

  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const later = { now: t0 + 8 * 86400000 };
  createVmDir('tplclone');
  createVmDir('tplbase1');
  const clone = moveToTrash('tplclone', { entry: { name: 'clone', baseTemplate: 'tplbase1' }, now: t0 });
  const base = moveToTrash('tplbase1', { entry: { name: 'base', template: true }, now: t0 + 1000 });
  fs.renameSync(clone.path, `${clone.path}.away`); // its drive isn't connected
  assert.deepEqual(await purgeExpired(later), []);
  assert.ok(fs.existsSync(base.path));
  fs.renameSync(`${clone.path}.away`, clone.path);
  assert.deepEqual(await purgeExpired(later), [clone.key, base.key]);
});

test('.ova from VMware: a disk whose name is written as part of an address (My%20VM) is found', async (t) => {
  const { buildOvf, inspect } = await import('../src/appliance.js');
  const { isoDir } = await import('../src/util.js');
  const { execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-ova-'));
  const ova = path.join(isoDir(), 'from-vmware.ova');
  t.after(() => { for (const f of [dir, ova]) fs.rmSync(f, { recursive: true, force: true }); });
  fs.mkdirSync(isoDir(), { recursive: true });
  const spec = { name: 'My VM', os: 'linux', arch: 'x86_64', cpus: 1, memoryMB: 512, firmware: 'bios' };
  fs.writeFileSync(path.join(dir, 'My VM.ovf'), buildOvf(spec, [{ href: 'My%20VM-disk1.vmdk', size: 4, capacity: 1024 ** 3 }]));
  fs.writeFileSync(path.join(dir, 'My VM-disk1.vmdk'), 'disk');
  execFileSync('tar', ['-cf', ova, '-C', dir, 'My VM.ovf', 'My VM-disk1.vmdk']);
  assert.deepEqual(inspect('from-vmware.ova').disks, [{ file: 'My%20VM-disk1.vmdk', sizeGB: 1 }]);
});

test('an extra disk that could not be made leaves nothing behind that takes its place', async (t) => {
  const { createVmDir } = await import('../src/storage.js');
  const { addDisk } = await import('../src/qemu-disks.js');
  const { paths } = await import('../src/qemu.js');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-add-'));
  const qemuImg = (last) => fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/bin/sh
if [ "$1" = info ]; then echo '{"virtual-size": 1073741824}'; exit 0; fi
for size in "$@"; do out=$file; file=$size; done
echo disk > "$out"
${last}
`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  t.after(() => {
    process.env.PATH = before;
    for (const d of [bin, paths('adddisk1').dir]) fs.rmSync(d, { recursive: true, force: true });
  });
  createVmDir('adddisk1');
  qemuImg('echo "No space left on device" >&2; exit 1');
  await assert.rejects(addDisk('adddisk1', { diskId: 'd1', sizeGB: 1 }), /No space left/);
  qemuImg('exit 0');
  assert.deepEqual(await addDisk('adddisk1', { diskId: 'd1', sizeGB: 1 }), { ok: true, sizeGB: 1 });
});

test('moving a VM that was cut off by a restart: half a copy is deleted, a whole one is finished', async (t) => {
  const { createVmDir, moveVm, settleMoves, vmLocation } = await import('../src/storage.js');
  const { vmDir } = await import('../src/util.js');
  const ext = fs.realpathSync(fs.mkdtempSync('/tmp/vmm-cut-'));
  const made = [];
  t.after(() => { for (const d of [ext, ...made.flatMap((id) => ['', '.new', '.old'].map((x) => vmDir(id) + x))]) fs.rmSync(d, { recursive: true, force: true }); });
  const vm = (id) => { createVmDir(id, { name: 'Cut' }); fs.writeFileSync(`${vmDir(id)}/disk`, 'whole'); made.push(id); return vmDir(id); };
  const left = () => [...fs.readdirSync(ext), ...fs.readdirSync(path.dirname(vmDir('cuta0001'))).filter((n) => /\.(new|old|moving)$|^\./.test(n))].sort();
  const disk = (id) => fs.readFileSync(`${vmDir(id)}/disk`, 'utf8');
  const partial = (dir, files) => { fs.mkdirSync(dir); for (const [n, x] of Object.entries(files)) fs.writeFileSync(`${dir}/${n}`, x); };
  const mark = (id) => ({ 'vm-manager-vm.json': JSON.stringify({ id }) });

  // while it was copied: to another folder, and back into the default one
  let link = vm('cuta0001');
  fs.symlinkSync(`${ext}/Cut-cuta0001`, `${link}.new`);
  partial(`${ext}/.Cut-cuta0001.moving`, { ...mark('cuta0001'), disk: 'wh' });
  assert.deepEqual(settleMoves(), [['cuta0001', 'cleaned up']]);
  assert.deepEqual([left(), disk('cuta0001')], [[], 'whole']);
  await moveVm('cuta0001', ext, { name: 'Cut' });
  partial(`${path.dirname(link)}/.cuta0001.moving`, { ...mark('cuta0001'), disk: 'wh' });
  assert.deepEqual(settleMoves(), [['cuta0001', 'cleaned up']]);
  assert.deepEqual([left(), disk('cuta0001')], [['Cut-cuta0001'], 'whole']);
  assert.deepEqual(settleMoves(), []);

  // while the places were switched: the copy was whole, and the entry was gone
  link = vm('cuta0002');
  fs.symlinkSync(`${ext}/Cut-cuta0002`, `${link}.new`);
  partial(`${ext}/.Cut-cuta0002.moving`, { ...mark('cuta0002'), disk: 'whole', 'move-complete': '' });
  fs.renameSync(link, `${link}.old`);
  assert.deepEqual(settleMoves(), [['cuta0002', 'finished']]);
  assert.deepEqual([left(), disk('cuta0002')], [['Cut-cuta0001', 'Cut-cuta0002'], 'whole']);
  assert.equal(vmLocation('cuta0002').path, `${ext}/Cut-cuta0002`);
  assert.ok(!fs.existsSync(`${link}/move-complete`));

  // the VM was deleted since, or its drive isn't connected: half a copy never becomes the VM, and nothing is deleted
  link = `${path.dirname(link)}/cuta0003`;
  made.push('cuta0003');
  fs.symlinkSync(`${ext}/Cut-cuta0003`, `${link}.new`);
  partial(`${ext}/.Cut-cuta0003.moving`, { ...mark('cuta0003'), disk: 'wh' });
  fs.symlinkSync(`${ext}/gone/Cut-cuta0003`, link);
  assert.deepEqual(settleMoves(), [], 'no drive');
  fs.rmSync(link);
  assert.deepEqual(settleMoves(), [], 'deleted');
  assert.equal(fs.readFileSync(`${ext}/.Cut-cuta0003.moving/disk`, 'utf8'), 'wh');
  fs.rmSync(`${link}.new`);
  link = vm('cuta0004');
  fs.symlinkSync(`${ext}/unplugged/Cut-cuta0004`, `${link}.new`);
  assert.deepEqual(settleMoves(), [], 'the new place is away: next time');
  assert.equal(disk('cuta0004'), 'whole');
});

test('moving a VM to another folder: when the new place can\'t be linked, the VM stays where it was', async (t) => {
  const { createVmDir, moveVm, vmLocation, removeVmDir } = await import('../src/storage.js');
  const { vmDir } = await import('../src/util.js');
  const ext = fs.realpathSync(fs.mkdtempSync('/tmp/vmm-move-'));
  createVmDir('movea1', { name: 'Mover' });
  fs.writeFileSync(`${vmDir('movea1')}/notes.txt`, 'mine');
  const full = t.mock.method(fs, 'symlinkSync', () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
  await assert.rejects(moveVm('movea1', ext, { name: 'Mover' }), /ENOSPC/);
  full.mock.restore();
  assert.equal(vmLocation('movea1').external, false);
  assert.equal(fs.readFileSync(`${vmDir('movea1')}/notes.txt`, 'utf8'), 'mine');
  assert.deepEqual(fs.readdirSync(ext), []);

  assert.equal((await moveVm('movea1', ext, { name: 'Mover' })).path, `${ext}/Mover-movea1`);
  assert.equal(fs.readFileSync(`${vmDir('movea1')}/notes.txt`, 'utf8'), 'mine');
  await moveVm('movea1', null);
  assert.equal(vmLocation('movea1').external, false);
  assert.equal(fs.readFileSync(`${vmDir('movea1')}/notes.txt`, 'utf8'), 'mine');
  assert.deepEqual([...fs.readdirSync(ext), ...fs.readdirSync(`${vmDir('movea1')}/..`).filter((n) => n.startsWith('movea1.'))], []);
  removeVmDir('movea1');
  fs.rmSync(ext, { recursive: true });
});
