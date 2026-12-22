// Live migration between two Macs running StackMini (like vMotion / VirtualBox teleporting).
//
// The destination starts the same VM with `-incoming defer` and empty disks of the same size,
// and serves those disks over NBD. The source mirrors its disks into them while the VM keeps
// running, then migrates memory and device state; the guest carries on at the destination.
// Both the disk copy and the memory stream are encrypted (TLS with a one-time pre-shared key
// that the destination makes and hands over through the authenticated API).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { QmpSession, qmp } from './qmp.js';
import { sleep, pidAlive, readPid, run, which } from './util.js';
import * as qemu from './qemu.js';
import * as crypt from './crypt.js';
import { createVmDir, removeVmDir } from './storage.js';
import { endAtRestart } from './freshrestart.js';

const TLS_ID = 'vmmtls';
// the source's client credentials: a VM that arrived here still holds the server ones (TLS_ID)
const TLS_OUT = 'vmmtlsout';
const PSK_USER = 'vmm';
const jobs = new Map(); // vm id -> { phase, pct, error, startedAt }
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

// left in a VM's folder when it has moved away, so that's still known after a restart (start() removes it)
const movedFile = (id) => path.join(qemu.paths(id).dir, 'migrated-out.json');

export const progressOf = (id) => jobs.get(id) || (fs.existsSync(movedFile(id)) ? { phase: 'done', pct: 100 } : null);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function writePsk(dir, key) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'keys.psk'), `${PSK_USER}:${key}\n`, { mode: 0o600 });
}

const pskDir = (id) => path.join(qemu.paths(id).dir, 'migration-tls');

/** What the destination needs to know to prepare: disk sizes, firmware, host. */
export async function info(id) {
  const st = qemu.status(id);
  if (!st.running) throw bad('Only a running VM can be live-migrated', 409);
  const disks = [];
  for (const d of qemu.allDisks(id)) {
    const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', d.file]);
    disks.push({ drive: d.drive, diskId: d.diskId || null, sizeBytes: JSON.parse(stdout)['virtual-size'] });
  }
  let qemuVersion = null;
  const s = await QmpSession.open(qemu.paths(id).qmp);
  try {
    const v = await s.cmd('query-version');
    qemuVersion = `${v.qemu.major}.${v.qemu.minor}.${v.qemu.micro}`;
  } finally {
    s.close();
  }
  return { disks, uefi: fs.existsSync(qemu.paths(id).vars), qemuVersion, hostArch: process.arch === 'arm64' ? 'aarch64' : 'x86_64', cpu: os.cpus()[0]?.model || '' };
}

// ---------- destination ----------
/**
 * Prepare to receive VM spec.id: create its disks, start QEMU waiting for the migration and
 * serve the disks. Returns the ports and the one-time key the source connects with.
 */
export async function incoming(spec, { disks = [], qemuVersion = null } = {}) {
  const id = spec.id;
  if (fs.existsSync(qemu.paths(id).dir)) throw bad('A VM with this id already exists on this Mac', 409);
  if (crypt.isEncrypted(id)) throw bad('Encrypted VMs can\'t be live-migrated yet', 409);
  createVmDir(id, { location: spec.location || null, name: spec.name });
  try {
    const p = qemu.paths(id);
    for (const d of disks) {
      if (!/^(hd0|hd-d[1-8])$/.test(d.drive)) throw bad(`bad drive ${d.drive}`);
      const file = d.drive === 'hd0' ? p.disk : qemu.extraDiskFile(id, d.drive.slice(3));
      const size = parseInt(d.sizeBytes, 10);
      if (!(size > 0)) throw bad('bad disk size');
      await run(which('qemu-img'), ['create', '-q', '-f', 'qcow2', file, String(size)]);
    }
    const key = crypto.randomBytes(32).toString('hex');
    writePsk(pskDir(id), key);
    const started = await qemu.start(spec, { incoming: { tlsDir: pskDir(id) } });
    const nbdPort = await freePort();
    const migPort = await freePort();
    const s = await QmpSession.open(p.qmp);
    const exports = [];
    try {
      const v = await s.cmd('query-version');
      const here = `${v.qemu.major}.${v.qemu.minor}.${v.qemu.micro}`;
      await s.cmd('nbd-server-start', { addr: { type: 'inet', data: { host: '0.0.0.0', port: String(nbdPort) } }, 'tls-creds': TLS_ID });
      for (const b of await s.cmd('query-block')) {
        const wanted = /^(hd0|hd-d[1-8])$/.test(b.device) || b.device === 'pflash1';
        if (!wanted || !b.inserted?.['node-name']) continue;
        await s.cmd('block-export-add', { type: 'nbd', id: `exp-${b.device}`, 'node-name': b.inserted['node-name'], name: b.device, writable: true });
        exports.push(b.device);
      }
      await s.cmd('migrate-set-parameters', { 'tls-creds': TLS_ID });
      await s.cmd('migrate-incoming', { uri: `tcp:0.0.0.0:${migPort}` });
      fs.writeFileSync(path.join(p.dir, 'incoming.json'), JSON.stringify({ since: new Date().toISOString(), from: qemuVersion }));
      return { ok: true, nbdPort, migPort, key, exports, qemuVersion: here, ...(started.warning ? { warning: started.warning } : {}) };
    } finally {
      s.close();
    }
  } catch (e) {
    await abortIncoming(id).catch(() => {});
    throw e;
  }
}

/** The source says the migration finished: stop serving the disks, check the VM runs here. */
export async function finishIncoming(id) {
  const p = qemu.paths(id);
  const s = await QmpSession.open(p.qmp);
  try {
    let st = null;
    for (let i = 0; i < 100; i++) {
      st = (await s.cmd('query-status')).status;
      if (st !== 'inmigrate') break;
      await sleep(100);
    }
    if (st === 'inmigrate') throw bad('The VM has not arrived', 409);
    await s.cmd('nbd-server-stop').catch(() => {});
    // the source pauses the guest for the memory copy (a paused VM can't be migrated in the
    // first place), so it arrives paused: let it carry on
    if (st === 'paused' || st === 'postmigrate') await s.cmd('cont');
  } finally {
    s.close();
  }
  fs.rmSync(pskDir(id), { recursive: true, force: true });
  fs.rmSync(path.join(p.dir, 'incoming.json'), { force: true });
  return { ok: true, ...qemu.status(id) };
}

/**
 * Give up on an incoming VM: stop its QEMU and delete what was made for it. onlyWaiting: not when
 * its memory is here already, because then it may be the only copy that's up to date.
 */
export async function abortIncoming(id, { onlyWaiting = false } = {}) {
  const p = qemu.paths(id);
  if (!fs.existsSync(p.dir)) return { ok: true };
  if (onlyWaiting && qemu.status(id).running && (await qmp(p.qmp, 'query-status')).status !== 'inmigrate') throw bad('This VM has arrived. Choose "It has arrived" to use it here.', 409);
  if (!fs.existsSync(path.join(p.dir, 'incoming.json')) && qemu.status(id).running) {
    // already arrived and running here: not ours to delete
    throw bad('This VM already runs here', 409);
  }
  await qemu.stop(id, { force: true }).catch(() => {});
  for (let i = 0; i < 30 && pidAlive(readPid(p.pid)); i++) await sleep(100);
  removeVmDir(id);
  return { ok: true };
}

// ---------- source ----------
async function waitJobsReady(s, ids, job) {
  for (;;) {
    const list = (await s.cmd('query-block-jobs')).filter((j) => ids.includes(j.device));
    const ev = s.events.find((e) => e.event === 'BLOCK_JOB_COMPLETED' && ids.includes(e.data?.device) && e.data.error);
    if (ev) throw new Error(`Copying the disk ${ev.data.device} failed: ${ev.data.error}`);
    if (list.length < ids.length) throw new Error('A disk copy stopped unexpectedly');
    const len = list.reduce((t, j) => t + (j.len || 0), 0);
    const off = list.reduce((t, j) => t + (j.offset || 0), 0);
    job.pct = len ? Math.min(99, Math.round((off / len) * 80)) : 0;
    if (list.every((j) => j.ready)) return;
    await sleep(300);
  }
}

/**
 * Move running VM `id` to the destination that incoming() prepared.
 * `target`: { host, nbdPort, migPort, key, exports }.
 */
export async function migrateOut(id, target) {
  const { host, nbdPort, migPort, key, exports = [] } = target || {};
  if (!/^[\w.\-:]{1,253}$/.test(host || '')) throw bad('bad destination host');
  if (!(nbdPort > 0 && nbdPort < 65536 && migPort > 0 && migPort < 65536)) throw bad('bad destination ports');
  if (!/^[0-9a-f]{64}$/.test(key || '')) throw bad('bad key');
  if (!qemu.status(id).running) throw bad('The VM is not running', 409);
  if (crypt.isEncrypted(id)) throw bad("Encrypted VMs can't be live-migrated yet", 409);
  if (jobs.get(id)?.phase && !['done', 'failed'].includes(jobs.get(id).phase)) throw bad('This VM is already being migrated', 409);
  const job = { phase: 'copying disks', pct: 0, startedAt: new Date().toISOString() };
  jobs.set(id, job);
  const p = qemu.paths(id);
  writePsk(pskDir(id), key);
  const s = await QmpSession.open(p.qmp);
  const mirrors = [];
  let migrated = false;
  let paused = false;
  const addr = host.includes(':') ? `[${host}]` : host;
  try {
    await s.cmd('object-add', { 'qom-type': 'tls-creds-psk', id: TLS_OUT, endpoint: 'client', dir: pskDir(id), username: PSK_USER });
    const blocks = await s.cmd('query-block');
    for (const b of blocks) {
      if (!exports.includes(b.device) || !b.inserted?.['node-name']) continue;
      const node = `mig-${b.device}`;
      await s.cmd('blockdev-add', { driver: 'nbd', 'node-name': node, server: { type: 'inet', host, port: String(nbdPort) }, export: b.device, 'tls-creds': TLS_OUT });
      await s.cmd('blockdev-mirror', { 'job-id': node, device: b.inserted['node-name'], target: node, sync: 'full' });
      mirrors.push(node);
    }
    if (!mirrors.some((m) => m === 'mig-hd0')) throw new Error("The destination didn't offer the boot disk");
    for (const d of exports) if (!mirrors.includes(`mig-${d}`)) throw new Error(`This VM has no ${d} to copy; its hardware differs from the destination's`);
    await waitJobsReady(s, mirrors, job);
    // Pause the guest for the last step. Tested Mac to Mac (Apple's hypervisor): when the guest
    // kept running while its memory was copied, it arrived with stale memory and its kernel
    // crashed seconds later (corrupted lists in the timer and slab code). Paused, nothing changes
    // during the copy. Then finish the disk copies (a mirror cancelled while ready first writes
    // what is still outstanding), so the destination's disks match exactly.
    job.phase = 'moving memory';
    await s.cmd('stop');
    paused = true;
    for (const m of mirrors) await s.cmd('block-job-cancel', { device: m });
    for (let i = 0; i < 600 && (await s.cmd('query-block-jobs')).some((j) => mirrors.includes(j.device)); i++) await sleep(100);
    if ((await s.cmd('query-block-jobs')).some((j) => mirrors.includes(j.device))) throw new Error("The disk copy didn't finish");
    await s.cmd('migrate-set-parameters', { 'tls-creds': TLS_OUT, 'max-bandwidth': 10 * 1024 ** 3 });
    await endAtRestart(s, id); // for when it fails and the VM goes on here
    await s.cmd('migrate', { uri: `tcp:${addr}:${migPort}` });
    for (;;) {
      const m = await s.cmd('query-migrate');
      if (m.status === 'completed') break;
      if (['failed', 'cancelled'].includes(m.status)) throw new Error(m['error-desc'] || `migration ${m.status}`);
      if (m.ram?.total) job.pct = 80 + Math.min(19, Math.round(((m.ram.transferred || 0) / m.ram.total) * 19));
      await sleep(300);
    }
    migrated = true;
    fs.writeFileSync(movedFile(id), JSON.stringify({ at: new Date().toISOString() }));
    job.phase = 'finishing';
  } catch (e) {
    await s.cmd('migrate_cancel').catch(() => {});
    if (paused) await s.cmd('cont').catch(() => {}); // the VM carries on here
    job.phase = 'failed';
    job.error = e.message;
    throw bad(`Live migration failed, the VM keeps running here: ${e.message}`, 409);
  } finally {
    // stop the disk copies (the destination has everything once the migration completed)
    for (const m of mirrors) await s.cmd('block-job-cancel', { device: m, force: true }).catch(() => {});
    for (let i = 0; i < 50 && (await s.cmd('query-block-jobs').catch(() => [])).some((j) => mirrors.includes(j.device)); i++) await sleep(100);
    for (const m of mirrors) await s.cmd('blockdev-del', { 'node-name': m }).catch(() => {});
    await s.cmd('object-del', { id: TLS_OUT }).catch(() => {});
    if (migrated) await s.cmd('quit').catch(() => {});
    s.close();
    fs.rmSync(pskDir(id), { recursive: true, force: true });
  }
  for (let i = 0; i < 50 && pidAlive(readPid(p.pid)); i++) await sleep(100);
  job.phase = 'done';
  job.pct = 100;
  return { ok: true, migrated: true };
}

/**
 * After a runner restart: a VM that was moving away is let go on here, or turned off when all of it
 * had already arrived on the other Mac. Returns 'continued', 'moved' or null (it wasn't moving).
 */
export async function settleOut(id) {
  const p = qemu.paths(id);
  if (!fs.existsSync(pskDir(id)) || fs.existsSync(path.join(p.dir, 'incoming.json'))) return null;
  const job = { phase: 'checking after a restart', pct: 0, startedAt: new Date().toISOString() };
  jobs.set(id, job);
  try {
    if (!qemu.status(id).running) { jobs.delete(id); return null; }
    const s = await QmpSession.open(p.qmp);
    try {
      const state = async () => (await s.cmd('query-status')).status;
      if ((await state()) === 'inmigrate') { jobs.delete(id); return null; } // it was about to arrive here
      let m = await s.cmd('query-migrate');
      for (; ['setup', 'active', 'device', 'cancelling'].includes(m.status); m = await s.cmd('query-migrate')) await sleep(300);
      if (m.status === 'completed') {
        fs.writeFileSync(movedFile(id), JSON.stringify({ at: new Date().toISOString() }));
        await s.cmd('quit').catch(() => {});
        for (let i = 0; i < 50 && pidAlive(readPid(p.pid)); i++) await sleep(100);
        Object.assign(job, { phase: 'done', pct: 100 });
        return 'moved';
      }
      const copies = async () => (await s.cmd('query-block-jobs')).map((j) => j.device).filter((d) => /^mig-/.test(d));
      const nodes = (await s.cmd('query-named-block-nodes', { flat: true })).map((n) => n['node-name']).filter((n) => /^mig-/.test(n));
      for (const d of await copies()) await s.cmd('block-job-cancel', { device: d, force: true }).catch(() => {});
      for (let i = 0; i < 50 && (await copies()).length; i++) await sleep(100);
      for (const n of nodes) await s.cmd('blockdev-del', { 'node-name': n }).catch(() => {});
      await s.cmd('object-del', { id: TLS_OUT }).catch(() => {});
      if (!fs.existsSync(p.paused) && ['paused', 'postmigrate'].includes(await state())) await s.cmd('cont');
      Object.assign(job, { phase: 'failed', error: 'the runner was restarted' });
      return 'continued';
    } finally {
      s.close();
    }
  } catch (e) {
    Object.assign(job, { phase: 'failed', error: e.message });
    throw e;
  } finally {
    fs.rmSync(pskDir(id), { recursive: true, force: true });
  }
}
