// Snapshots, stored inside the qcow2 disks.
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { which, run, sleep, err, readJsonFile } from './util.js';
import { QmpSession } from './qmp.js';
import { paths, allDisks, status, requireStopped, err409 } from './qemu-paths.js';
import { diskSnapshots } from './qemu-disks.js';
import { freeBytes } from './storage.js';
import { start, stop, pausedAt, monitorsOf, wasTurnedOff } from './qemu.js';
import { untilLoaded } from './manymonitors.js';
import { restoreCable } from './qemu-live.js';
import { endAtRestart } from './freshrestart.js';
import { unplugSound, plugSound } from './usbsound.js';
import { unplugLiveUsb, plugLiveUsb } from './usb.js';
import { runningMachine, hardwareChanged, madeByOther } from './samemachine.js';
import { firmwareOf, putVars, varsKind } from './qemu-firmware.js';
import { whyNotSaved } from './save-errors.js';
import { copyWhole, writeWhole } from './durable.js';

// ---------- snapshots (stored inside the qcow2 disks; UEFI vars saved alongside) ----------
// Taken while the VM is shut down, a snapshot holds the disks. Taken while it runs (a "live"
// snapshot, like VirtualBox and VMware), it also holds the VM's memory and device state, and
// restoring it puts the VM back exactly where it was, running.
const SNAP_RE = /^[\w.\-]{1,40}$/;
/** What a live snapshot's memory needs to load again, and may change meanwhile: { machine, usb, drivers, tpm, shares, hardware, places, firmware } (samemachine.js). */
const hadFile = (p, name) => path.join(p.snapDir, `${name}.had.json`);
/** The same of the VM as it runs. All but machine are missing when an older StackMini started it. */
async function hasNow(s, p) {
  const { usb, drivers, tpm, shares, hardware, places, firmware } = readJsonFile(`${p.stateInfo}.next`) || {};
  return { machine: await runningMachine(s), usb, drivers, tpm, shares, hardware, places, firmware };
}

export async function listSnapshots(id) {
  const p = paths(id);
  if (!fs.existsSync(p.disk)) return [];
  const { stdout } = await run(which('qemu-img'), ['info', '-U', '--output=json', p.disk]);
  return (JSON.parse(stdout).snapshots || []).map((s) => ({
    name: s.name,
    created: new Date(s['date-sec'] * 1000).toISOString(),
    live: (s['vm-state-size'] || 0) > 0,
    memoryBytes: s['vm-state-size'] || 0,
  }));
}

/** The running VM's disks as QMP block nodes: [{ drive, node, file }] (boot disk first). */
async function diskNodes(s, id) {
  const blocks = await s.cmd('query-block');
  const files = new Map(allDisks(id).map((d) => [d.drive, d.file]));
  return blocks.filter((b) => files.has(b.device) && b.inserted?.['node-name'])
    .map((b) => ({ drive: b.device, node: b.inserted['node-name'], file: files.get(b.device) }))
    .sort((a, b) => (a.drive === 'hd0' ? -1 : b.drive === 'hd0' ? 1 : a.drive.localeCompare(b.drive)));
}

/** Run a QMP job (snapshot-save/load/delete) to the end. */
async function runJob(s, cmd, args, { timeoutMs = 30 * 60e3 } = {}) {
  const jobId = `vmm-${cmd}-${Date.now()}`;
  await s.cmd(cmd, { 'job-id': jobId, ...args });
  const until = Date.now() + timeoutMs;
  for (;;) {
    const j = (await s.cmd('query-jobs')).find((x) => x.id === jobId);
    if (!j) return;
    if (j.status === 'concluded' || j.status === 'null') {
      await s.cmd('job-dismiss', { id: jobId }).catch(() => {});
      if (j.error) throw new Error(j.error);
      return;
    }
    if (Date.now() > until) throw new Error(`${cmd} took too long`);
    await sleep(100);
  }
}

/**
 * A live snapshot puts the VM's memory into the boot disk's file, which never shrinks again by
 * itself: a drive that fills up halfway would stay full, and freeze every VM on it.
 */
export function roomForMemory(memory, free) {
  const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;
  const need = memory + 2 * 1024 ** 3;
  if (free != null && free < need) throw new Error(`the VM's memory is saved with it, which needs ${gb(need)} free on its drive, and there is ${gb(free)}`);
}

export async function createSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw err(400, 'Snapshot names: letters, numbers, . _ - (max 40)');
  const p = paths(id);
  const st = status(id);
  if (st.suspended) throw err409('The VM is suspended. Start it first, then take the snapshot');
  if ((await listSnapshots(id)).some((s) => s.name === name)) throw err409('A snapshot with that name exists');
  // first: with no room for it, there is no snapshot either
  const keepVars = () => {
    fs.mkdirSync(p.snapDir, { recursive: true });
    if (!fs.existsSync(p.vars)) return;
    copyWhole(p.vars, path.join(p.snapDir, `${name}.vars.fd`));
    writeWhole(varsFor(p, name), varsKind(p));
  };
  if (st.running) {
    // the memory would be saved unencrypted, and QEMU can't write it into an encrypted disk
    if (crypt.isEncrypted(id)) throw err409("Encrypted VMs can't take live snapshots (their memory would be saved unencrypted). Shut it down and take the snapshot then.");
    const s = await QmpSession.open(p.qmp);
    let sound = false;
    let liveUsb = [];
    try {
      const nodes = await diskNodes(s, id);
      if (!nodes.length) throw new Error('no disks found');
      const mem = await s.cmd('query-memory-size-summary');
      roomForMemory(mem['base-memory'] + (mem['plugged-memory'] || 0), freeBytes(p.dir));
      keepVars();
      writeWhole(hadFile(p, name), JSON.stringify(await hasNow(s, p)));
      await endAtRestart(s, id);
      liveUsb = await unplugLiveUsb(s);
      sound = await unplugSound(s, p);
      await runJob(s, 'snapshot-save', { tag: name, vmstate: nodes[0].node, devices: nodes.map((n) => n.node) });
    } catch (e) {
      throw err409(`Couldn't take a live snapshot: ${whyNotSaved(e.message)}. You can still take one while the VM is shut down.`);
    } finally {
      if (sound) await plugSound(s);
      await plugLiveUsb(s, liveUsb);
      s.close();
    }
  } else {
    await crypt.withKey(id, async (k) => {
      keepVars();
      const snap = (what, d) => run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), what, name, ...crypt.imgArgs(k, d.file)]);
      const done = [];
      try {
        for (const d of allDisks(id)) { await snap('-c', d); done.push(d); }
      } catch (e) {
        // on some disks only, going back to it would mix old and new
        for (const d of done) await snap('-d', d).catch(() => {});
        throw e;
      }
    });
  }
  return { ok: true, live: st.running };
}

const FORCED_OFF = 'The VM was forced off while it went back to the snapshot.';

/**
 * Go back to a snapshot. A live snapshot is loaded into the running VM, or, with the VM shut
 * down, the VM is started (with the spec) and the snapshot loaded before it runs.
 */
export async function restoreSnapshot(id, name, { spec = null, disksOnly = false } = {}) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  const p = paths(id);
  const snap = (await listSnapshots(id)).find((x) => x.name === name);
  if (!snap) throw err(404, 'No such snapshot');
  const st = status(id);
  if (st.suspended) throw err409('The VM is suspended. Start it and shut it down (or discard its saved state) before you restore a snapshot');
  if (st.running && !snap.live) throw err409('This snapshot was taken while the VM was shut down. Shut the VM down to restore it.');
  if (st.running && disksOnly) throw err409('Shut the VM down to put back only its disks.');
  if (!st.running) {
    if (snap.live && spec && !disksOnly) {
      const like = readJsonFile(hadFile(p, name));
      const why = otherFirmware(like?.firmware, firmwareOf(spec));
      if (why) throw err409(`${why}, so it can't be loaded. Change that back in the VM's settings, then restore the snapshot.`);
      const before = fs.existsSync(p.vars) ? { bytes: fs.readFileSync(p.vars), kind: varsKind(p) } : null;
      const putBack = () => { if (before) putVars(p, before.bytes, before.kind); };
      writeWhole(goingBack(p), JSON.stringify({ off: true })); // for settleRestore
      const startAndLoad = (withSpec) => untilLoaded(withSpec, async () => {
        restoreVars(p, name);
        const started = await start(withSpec, { paused: true, like }).catch((e) => { putBack(); throw e; });
        const { pid } = status(id);
        try {
          await loadLive(id, name);
        } catch (e) {
          const byHand = wasTurnedOff(pid);
          const { said, back } = await turnOffAndPutBack(id, e);
          putBack();
          const other = madeByOther(like?.machine);
          const again = !!e.undo && back;
          if (byHand) throw err409(`${FORCED_OFF} ${said}`);
          throw Object.assign(err409(`Couldn't load the snapshot's memory (${whyNotSaved(e.message)}). ${other || 'Its hardware may have changed since.'} ${said}`), { again, notLoaded: again && !other });
        }
        return { ok: true, live: true, started: true, ...(started.warning ? { warning: started.warning } : {}) };
      });
      return await startAndLoad(spec).catch((e) => {
        // ARM VMs had no shared clipboard for a while, and a snapshot from then only loads without it
        if (!e.again || spec.clipboard === false) throw e;
        return startAndLoad({ ...spec, clipboard: false }).catch(() => { throw e; });
      }).finally(() => fs.rmSync(goingBack(p), { force: true }));
    }
    // disks added after the snapshot have no copy of it and keep their contents
    await crypt.withKey(id, async (k) => {
      for (const d of allDisks(id)) {
        if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
        await run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), '-a', name, ...crypt.imgArgs(k, d.file)]);
      }
    });
    restoreVars(p, name);
    return { ok: true, live: false };
  }
  // running: load memory and disks in place (the firmware's variables come back with memory)
  const why = await otherHardware(p, name);
  if (why) throw err409(`${why}, so it can't be loaded while the VM is on. Shut the VM down, then restore the snapshot.`);
  if (spec && hasNvme(p)) { // it goes back to a new QEMU, as when the VM is off
    await stop(id, { force: true });
    for (let i = 0; i < 100 && status(id).running; i++) await sleep(100);
    fs.rmSync(p.paused, { force: true });
    return await restoreSnapshot(id, name, { spec });
  }
  try {
    await loadLive(id, name);
  } catch (e) {
    const failed = `Couldn't restore the snapshot: ${whyNotSaved(e.message)}.`;
    const byHand = wasTurnedOff(st.pid);
    if (!e.undo && !byHand) throw err409(`${failed} The VM goes on as it was.`);
    const { said, back } = await turnOffAndPutBack(id, e);
    fs.rmSync(p.paused, { force: true });
    if (back && !byHand && spec && monitorsOf(spec) > 1) return await restoreSnapshot(id, name, { spec }); // it may load into a new QEMU
    if (byHand) throw err409(`${FORCED_OFF} ${said}`);
    throw err409(`${failed} Its hardware may have changed since. The VM had to be turned off. ${said}`);
  } finally {
    fs.rmSync(goingBack(p), { force: true });
  }
  fs.rmSync(p.paused, { force: true });
  return { ok: true, live: true };
}

/** QEMU (11.1.4 at least) crashes when it loads a memory into a running VM with an NVMe disk, which Windows VMs have. */
function hasNvme(p) {
  try { return /(^|\s)nvme,drive=/.test(fs.readFileSync(path.join(p.dir, 'last-command.txt'), 'utf8')); } catch { return false; }
}

/** Which firmware a snapshot's UEFI variables are for ('secure' or 'standard'). Not noted by an older StackMini. */
const varsFor = (p, name) => path.join(p.snapDir, `${name}.vars.txt`);
function restoreVars(p, name) {
  const vars = path.join(p.snapDir, `${name}.vars.fd`);
  if (!fs.existsSync(vars)) return;
  let kind = varsKind(p);
  try { kind = fs.readFileSync(varsFor(p, name), 'utf8').trim() || kind; } catch { /* older */ }
  putVars(p, fs.readFileSync(vars), kind);
}

const FIRMWARE = { secure: 'Secure Boot', standard: 'UEFI without Secure Boot', bios: 'BIOS' };
const otherFirmware = (had, now) => (had && now && had !== now ? `The VM had ${FIRMWARE[had]} when this snapshot was taken, and has ${FIRMWARE[now]} now` : null);

/** Why the running VM can't load this live snapshot, or null. Started for it, the VM gets what it had then. */
async function otherHardware(p, name) {
  const had = readJsonFile(hadFile(p, name));
  if (!had) return null;
  const s = await QmpSession.open(p.qmp);
  const now = await hasNow(s, p).finally(() => s.close());
  if (had.machine && now.machine && had.machine !== now.machine) return 'QEMU was updated after this snapshot was taken';
  const ids = (usb) => usb.map((d) => `${d.vendorId}:${d.productId}`).join();
  if (had.usb && now.usb && ids(had.usb) !== ids(now.usb)) return 'The VM had other USB devices at its start when this snapshot was taken';
  if (had.shares && now.shares && had.shares.some((g) => !now.shares.some((n) => n.slot === g.slot))) return 'The VM had a shared folder that was removed after this snapshot was taken';
  if (had.drivers && now.drivers === false) return 'The disc with the Windows drivers was in the VM when this snapshot was taken';
  return otherFirmware(had.firmware, now.firmware) || hardwareChanged(had.hardware, now.hardware);
}

// What QEMU says when it refuses before it has changed anything.
const NOTHING_LOADED = /does not exist in one or more devices|disk-only snapshot|does not support snapshots/i;

/**
 * Load a live snapshot into the running (or paused) VM. QEMU goes back on the disks first and only
 * then loads the memory, and when that fails it leaves the VM stopped, half loaded, on the old
 * disks. So the disks as they are now are kept in a snapshot of their own until the load has
 * worked. An error with `undo` (its name) needs turnOffAndPutBack(); without it the VM goes on.
 */
async function loadLive(id, name) {
  const p = paths(id);
  const s = await QmpSession.open(p.qmp);
  let sound = false;
  let liveUsb = [];
  try {
    const nodes = [];
    for (const n of await diskNodes(s, id)) if ((await diskSnapshots(n.file)).includes(name)) nodes.push(n);
    if (!nodes.length || nodes[0].drive !== 'hd0') throw new Error('the boot disk has no copy of this snapshot');
    const devices = nodes.map((n) => n.node);
    const wasRunning = (await s.cmd('query-status')).status === 'running';
    const undo = `before-restore-${Date.now()}`;
    const note = (more) => writeWhole(goingBack(p), JSON.stringify({ ...readJsonFile(goingBack(p)), undo, ...more }));
    note();
    const dropUndo = () => runJob(s, 'snapshot-delete', { tag: undo, devices })
      .catch((e) => console.error(`snapshots: ${id}: couldn't delete ${undo}: ${e.message}`));
    await s.cmd('transaction', { actions: devices.map((device) => ({ type: 'blockdev-snapshot-internal-sync', data: { device, name: undo } })) });
    try {
      // it goes on by itself after loading, connected if it was when the snapshot was taken: not before the cable is right
      if (wasRunning && fs.existsSync(p.linkDown)) await s.cmd('stop');
      liveUsb = await unplugLiveUsb(s);
      sound = await unplugSound(s, p);
      try { note({ loading: true }); } catch { /* its drive is full: it only matters if StackMini stops right now */ }
      await runJob(s, 'snapshot-load', { tag: name, vmstate: devices[0], devices });
    } catch (e) {
      if (!NOTHING_LOADED.test(e.message)) throw Object.assign(e, { undo });
      if (sound) await plugSound(s);
      await plugLiveUsb(s, liveUsb);
      if (wasRunning) await s.cmd('cont');
      await dropUndo();
      throw e;
    }
    await dropUndo();
    await restoreCable(s, p);
    if ((await s.cmd('query-status')).status !== 'running') await s.cmd('cont');
    if (sound) await plugSound(s);
    await plugLiveUsb(s, liveUsb);
  } finally {
    s.close();
  }
}

/** After a failed loadLive(): turn the VM off and put its disks back. Returns { back, said }: whether they are, and what to say about them. */
async function turnOffAndPutBack(id, { undo }) {
  await stop(id, { force: true }).catch(() => {});
  if (!undo) return { back: true, said: 'The disks are unchanged.' };
  try {
    for (let i = 0; i < 50 && status(id).running; i++) await sleep(100); // it holds the disks until it has ended
    await crypt.withKey(id, async (k) => {
      const snap = (what, d) => run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), what, undo, ...crypt.imgArgs(k, d.file)]);
      const kept = [];
      for (const d of allDisks(id)) if ((await diskSnapshots(d.file)).includes(undo)) kept.push(d);
      for (const d of kept) await snap('-a', d);
      for (const d of kept) await snap('-d', d);
    });
    return { back: true, said: 'The disks are as they were before.' };
  } catch (e) {
    console.error(`snapshots: ${id}: putting the disks back: ${e.message}`);
    return { back: false, said: `The disks as they were before are in the snapshot ${undo}: restore that one.` };
  }
}

/** There while a VM goes back to a live snapshot: { off: it was off, undo: as in loadLive, loading: the load has begun }. */
const goingBack = (p) => path.join(p.dir, 'going-back.json');

/** The runner starts, and an earlier one was in the middle of loading a live snapshot: without this the VM stays frozen. Returns what was done, or null. */
export async function settleRestore(id) {
  const p = paths(id);
  const was = readJsonFile(goingBack(p));
  if (!was) return null;
  let did = null;
  if (status(id).running) {
    const s = await QmpSession.open(p.qmp);
    try {
      const load = async () => (await s.cmd('query-jobs')).find((j) => j.type === 'snapshot-load');
      let job = await load();
      while (job && !['concluded', 'null'].includes(job.status)) { await sleep(200); job = await load(); }
      if (job) await s.cmd('job-dismiss', { id: job.id }).catch(() => {});
      // paused by hand after it: it had gone on, and its disks must never be put back then
      const pausedSince = pausedAt(id) > fs.statSync(goingBack(p)).mtimeMs;
      const running = pausedSince || (await s.cmd('query-status')).status === 'running';
      const nodes = [];
      for (const n of was.undo ? await diskNodes(s, id) : []) if ((await diskSnapshots(n.file)).includes(was.undo)) nodes.push(n.node);
      // loaded, or nothing was done to it yet
      if (running || (was.loading ? (job ? !job.error : !nodes.length) : !was.off)) {
        if (nodes.length) await runJob(s, 'snapshot-delete', { tag: was.undo, devices: nodes });
        if (!running && (was.loading || !fs.existsSync(p.paused))) {
          await restoreCable(s, p);
          await s.cmd('cont');
        }
        if (was.loading && !pausedSince) fs.rmSync(p.paused, { force: true });
        did = 'went on with its snapshot';
      }
    } finally { s.close(); }
    if (!did) did = `turned off in the middle of going back to a snapshot (${(await turnOffAndPutBack(id, was)).said})`;
  }
  fs.rmSync(goingBack(p), { force: true });
  return did;
}

export async function deleteSnapshot(id, name) {
  if (!SNAP_RE.test(name || '')) throw new Error('bad snapshot name');
  const p = paths(id);
  // deleted already, on another page for one
  if (!(await listSnapshots(id)).some((x) => x.name === name)) throw err(404, 'No such snapshot');
  if (status(id).running) {
    const s = await QmpSession.open(p.qmp);
    try {
      const nodes = await diskNodes(s, id);
      await runJob(s, 'snapshot-delete', { tag: name, devices: nodes.map((n) => n.node) });
    } finally {
      s.close();
    }
  } else {
    requireStopped(id, 'delete a snapshot', { allowSuspended: true });
    await crypt.withKey(id, async (k) => {
      for (const d of allDisks(id)) {
        if (d.diskId && !(await diskSnapshots(d.file)).includes(name)) continue;
        await run(which('qemu-img'), ['snapshot', ...(k ? k.objects : []), '-d', name, ...crypt.imgArgs(k, d.file)]);
      }
    });
  }
  fs.rmSync(path.join(p.snapDir, `${name}.vars.fd`), { force: true });
  fs.rmSync(varsFor(p, name), { force: true });
  fs.rmSync(hadFile(p, name), { force: true });
  return { ok: true };
}
