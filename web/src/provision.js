// Makes a new VM (new, cloned, imported or restored) and shows a VM with its live status.
import crypto from 'node:crypto';
import { PROFILES, CLOUD_IMAGES, resolveCloudImage } from './catalog.js';
import { LONG, db, saveDb, runner, isBusy, specFor, bad, backupDir, rememberSizes, statusOf } from './core.js';
import { healthWatch } from './health-watch.js';
import { cleanLocation, cleanName } from './names.js';
import { library, refreshLibrary, inLibrary } from './library.js';
import { appForwards } from './apps.js';
import { cleanApps } from './app-rules.js';
import { validateVm, usedHostPorts, takenPorts, freePort } from './vm-fields.js';

function hostAddress(req) {
  return (req.headers.host || 'localhost').replace(/:\d+$/, '');
}

// ---------- background provisioning (image download -> disk conversion -> optional start) ----------
const DOWNLOAD_MISSES = 60; // answers in a row
async function waitForDownload(name, vm) {
  for (let missed = 0; ; missed = 0) {
    for (;;) {
      try {
        await refreshLibrary({ strict: true });
        break;
      } catch (e) {
        // the runner is away for a moment: the download may well go on
        if (e.status !== 502 || ++missed >= DOWNLOAD_MISSES) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (inLibrary(name)) return;
    const d = [...library.downloads].reverse().find((x) => x.name === name);
    if (!d) throw new Error(`Download of ${name} is not running`);
    if (d.state === 'error' || d.state === 'cancelled') throw new Error(`Download failed: ${d.error || d.state}`);
    vm.pending = { ...vm.pending, stage: 'downloading', received: d.received, total: d.total };
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const BUSY_WAIT_MS = 2000;
const BUSY_TRIES = 150; // 5 minutes
/** Copies a VM. One that is busy, such as with a snapshot, is waited for: a failed copy would stay in the list. */
async function cloneWhenFree(from, linked, spec) {
  for (let i = 1; ; i++) {
    try {
      return await runner('POST', `/api/vms/${from}/clone${linked ? '?linked=1' : ''}`, spec, LONG);
    } catch (e) {
      if (i >= BUSY_TRIES || !isBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, BUSY_WAIT_MS));
    }
  }
}

export async function provision(vm, { start = false, cloneFrom = null, linked = false, restoreFrom = null, appliance = null, location = null } = {}) {
  try {
    if (vm.pending?.downloadName) await waitForDownload(vm.pending.downloadName, vm);
    vm.pending = { stage: restoreFrom ? 'restoring' : cloneFrom ? 'cloning' : appliance ? 'importing' : 'preparing' };
    const spec = { ...specFor(vm), location };
    if (restoreFrom) await runner('POST', '/api/backups/restore', { dest: backupDir(), path: restoreFrom, spec }, LONG);
    else if (cloneFrom) await cloneWhenFree(cloneFrom, linked, spec);
    else if (appliance) {
      const r = await runner('POST', `/api/vms/${vm.id}/import-appliance`, { name: appliance, location, vmName: vm.name }, LONG);
      vm.diskGB = r.bootSizeGB;
      vm.disks = r.disks.map((d) => ({ ...d, addedAt: new Date().toISOString() }));
      await runner('POST', `/api/vms/${vm.id}/prepare`, specFor(vm), LONG);
    } else rememberSizes(vm, (await runner('POST', `/api/vms/${vm.id}/prepare`, spec, LONG)).sizes);
    delete vm.pending;
    saveDb();
  } catch (e) {
    console.error(`provisioning ${vm.name}:`, e.message);
    vm.pending = { stage: 'error', error: e.message };
    saveDb();
    return;
  }
  // The VM exists now: a failed first start is not a failed setup, and the VM can still be
  // started again (from its page, after fixing whatever stopped it).
  if (start) {
    try {
      await runner('POST', `/api/vms/${vm.id}/start`, specFor(vm));
      delete vm.startError;
    } catch (e) {
      console.error(`starting ${vm.name}:`, e.message);
      vm.startError = e.message;
    }
    saveDb();
  }
}

/** A VM as the API shows it: the guest password hash stays on the server. */
function publicVm(vm) {
  if (!vm.cloudInit) return vm;
  const { passwordHash, password, ...ci } = vm.cloudInit;
  return { ...vm, cloudInit: { ...ci, hasPassword: !!(passwordHash || password) } };
}
export async function withStatus(vm) {
  vm = publicVm(vm);
  if (vm.pending) return { ...vm, status: { running: false, pending: vm.pending } };
  try {
    const st = await statusOf(vm);
    if (vm.startError && !st.running) st.startError = vm.startError;
    if (vm.health && st.running && healthWatch.isDown(vm.id)) st.notAnswering = true;
    return { ...vm, status: st };
  } catch (e) {
    return { ...vm, status: { running: false, error: e.message } };
  }
}

let lastQuick = Promise.resolve();
/**
 * One after another: the free ports are looked up some time before the VM is in the list, so two at the
 * same moment would get the same ones. extra: fields only StackMini itself sets (never from a request
 * body), e.g. the fake internet helper's
 */
export function quickCreate(b, req, extra = null) {
  const made = lastQuick.then(() => makeQuick(b, req, extra));
  lastQuick = made.catch(() => {});
  return made;
}
async function makeQuick(b, req, extra) {
  const entry = CLOUD_IMAGES.find((c) => c.id === b.image);
  if (!entry) throw bad('Pick a cloud image');
  const location = cleanLocation(b.location);
  await refreshLibrary({ strict: true });
  const host = await runner('GET', '/api/info');
  const arch = b.arch || host.hostArch;
  if (!['aarch64', 'x86_64'].includes(arch)) throw bad('invalid arch');
  const rosetta = !!b.rosetta;
  if (rosetta) {
    if (arch !== 'aarch64') throw bad('Rosetta runs x86 programs inside an ARM64 Linux VM; pick ARM64');
    if (!host.engines?.tart?.available) throw bad('x86 apps (Rosetta) need Tart on an Apple Silicon Mac: brew install openai/tools/tart');
    if (!host.engines.tart.rosetta) throw bad('Rosetta is not installed on this Mac. Install it in Terminal: softwareupdate --install-rosetta');
  }
  const apps = cleanApps(b.apps, { image: entry.id, rosetta, network: b.network?.mode || 'nat', customUserData: b.cloudInit?.customUserData });
  if (apps.length && !host.apps) throw bad('Restart the runner on the Mac first: the one that runs now is older and can\'t set up apps');
  // no port forwards outside NAT, nor for Rosetta VMs (Virtualization.framework's NAT has none)
  const bridged = (b.network?.mode || 'nat') !== 'nat';
  const noForward = bridged || rosetta;
  const used = noForward || b.sshPort ? usedHostPorts() : await takenPorts([2222]);
  const sshPort = noForward ? null : b.sshPort ? parseInt(b.sshPort, 10) : freePort(2222, used);
  if (!noForward && !(sshPort > 1023 && sshPort < 65536)) throw bad('SSH port must be 1024-65535');
  if (!noForward && b.sshPort && used.has(`tcp:${sshPort}`)) throw bad(`Port ${sshPort} is already forwarded by another VM`);
  const ci = { ...(b.cloudInit || {}) };
  {
    // the guest agent lets StackMini copy files in and out, mount shared folders and read a bridged VM's IP
    const pk = Array.isArray(ci.packages) ? ci.packages : String(ci.packages || '').split(/[\s,]+/).filter(Boolean);
    ci.packages = [...new Set([...pk, 'qemu-guest-agent'])];
  }
  if (b.portForwards && !Array.isArray(b.portForwards)) throw bad('invalid portForwards');
  const forwards = noForward ? [] : [{ proto: 'tcp', host: sshPort, guest: 22 }, ...(b.portForwards || [])];
  if (apps.length && !noForward) forwards.push(...await appForwards(apps, new Set([...used, ...forwards.map((f) => `tcp:${f.host}`)])));
  const base = { ...PROFILES.linux, os: 'linux', arch, cpus: 2, memoryMB: 2048, diskGB: 20, bootFromCd: false };
  const vm = validateVm({
    name: b.name || entry.name, cpus: b.cpus, memoryMB: b.memoryMB, diskGB: b.diskGB, autostart: b.autostart,
    cloudInit: ci, network: b.network || { mode: 'nat' }, shares: b.shares, rosetta,
    portForwards: forwards,
  }, base);
  const target = await resolveCloudImage(entry, arch);
  const name = cleanName(target.filename);
  vm.id = crypto.randomBytes(4).toString('hex');
  vm.createdAt = new Date().toISOString();
  vm.sourceImage = name;
  vm.cloudImage = entry.id;
  if (apps.length) vm.apps = apps;
  vm.pending = { stage: 'downloading' };
  if (!inLibrary(name)) {
    const existing = library.downloads.find((d) => d.name === name && d.state === 'downloading');
    if (!existing) await runner('POST', '/api/isos/download', { url: target.url, name });
    vm.pending.downloadName = name;
  }
  if (extra) Object.assign(vm, extra);
  db.vms.push(vm);
  saveDb();
  provision(vm, { start: b.start !== false, location });
  return { ...(await withStatus(vm)), ssh: noForward ? `ssh ${vm.cloudInit.username}@<vm-ip>` : `ssh -p ${sshPort} ${vm.cloudInit.username}@${hostAddress(req)}` };
}
