// StackMini runner: a small native service that actually starts VMs.
// The web app (usually in Docker) calls it over HTTP with a shared token.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { streamVncAudio, AUDIO_FORMAT } from './audio.js';
import * as fsbrowse from './fsbrowse.js';
import * as qemu from './qemu.js';
import * as qemuSnapshots from './qemu-snapshots.js';
import * as tart from './tart.js';
import { DATA_DIR, hostArch } from './util.js';
import { Win9xMouse } from './win9x-mouse.js';
import { processStats, hostStats, refreshMemory, memory } from './stats.js';
import { bridgedInfo, busyPorts } from './network.js';
import { Awake } from './awake.js';
import { withVm, busyWith } from './vmlock.js';
import * as backup from './backup.js';
import * as ga from './guestagent.js';
import { startCommand, commandResult } from './guestrun.js';
import * as checkready from './checkready.js';
import * as windrivers from './windrivers.js';
import * as filecheck from './filecheck.js';
import { guestMemory } from './guestmem.js';
import { guestWatch } from './guestwatch.js';
import { checkVm, resetIfFree } from './health.js';
import { wantsStart } from './freshrestart.js';
import * as slowstart from './slowstart.js';
import { wentOn, watchSleep } from './guestclock.js';
import { powerSource } from './powersource.js';
import { forwardsLive } from './liveforwards.js';
import * as usb from './usb.js';
import * as isolation from './isolation.js';
import * as rdp from './rdp.js';
import { makeKeychain } from './keychain.js';
import { timed, watchStalls } from './slow.js';
import * as guac from './guac.js';

const rdpTickets = new guac.Tickets();
const rdpFailed = new Set(); // VMs whose last Remote Desktop connection ended in an error
const keychain = makeKeychain();
import * as sandbox from './sandbox.js';
import * as storage from './storage.js';
import * as isos from './isos.js';
import * as appliance from './appliance.js';
import * as trash from './trash.js';
import * as liveShares from './liveshares.js';

const PORT = parseInt(process.env.RUNNER_PORT || '7070', 10);
const BIND = process.env.RUNNER_BIND || '127.0.0.1';
const TOKEN = process.env.RUNNER_TOKEN || '';
if (!TOKEN || TOKEN.length < 16) {
  console.error('RUNNER_TOKEN must be set (16+ characters). It must match the web app.');
  process.exit(1);
}

fs.mkdirSync(`${DATA_DIR}/vms`, { recursive: true });
fs.mkdirSync(`${DATA_DIR}/isos`, { recursive: true });

const engines = { qemu: { ...qemu, ...qemuSnapshots }, tart };
const engineOf = (name) => {
  const e = engines[name || 'qemu'];
  if (!e) throw httpError(400, 'unknown engine');
  return e;
};

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function authorized(req) {
  const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > 1e6) throw httpError(413, 'body too large');
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')); // all at once: a letter can be split over two chunks
  } catch {
    throw httpError(400, 'the body is not JSON');
  }
}

const awake = new Awake();

function info() {
  return {
    hostname: os.hostname(),
    bootedAt: Math.round(Date.now() - os.uptime() * 1000), // so that the web app starts VMs once after the Mac did
    platform: process.platform,
    hostArch: hostArch(),
    cpus: os.cpus().length,
    ...memory(),
    dataDir: DATA_DIR,
    accel: { aarch64: qemu.accelFor('aarch64'), x86_64: qemu.accelFor('x86_64') },
    engines: { qemu: qemu.qemuInfo(), tart: tart.tartInfo() },
    network: { bridged: bridgedInfo() },
    storage: storage.storageInfo(),
    awake: awake.info(),
    apps: true, // it can set up a server with apps
    oldUsbCapture: usb.oldUsbCapture(),
  };
}

/** A route that changes VM m[1]: refused while another job has it (vmlock.js). */
const locked = (what, handler, opts) => (m, req, url) => withVm(m[1], what, () => handler(m, req, url), opts);
/** The same, and also refused while QEMU copies the running VM's disks for a backup. */
const lockedAndStill = (what, handler) => locked(what, (m, req, url) => {
  backup.refuseWhileCopying(m[1]);
  return handler(m, req, url);
});

const routes = [
  ['GET', /^\/api\/info$/, () => info()],
  ['GET', /^\/api\/power$/, () => powerSource()],
  ['POST', /^\/api\/ports\/busy$/, async (m, req) => {
    const { ports } = await readJson(req);
    if (!Array.isArray(ports) || ports.length > 40 || !ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536)) throw httpError(400, 'bad ports');
    return { busy: await busyPorts(ports) };
  }],
  ['PUT', /^\/api\/awake$/, async (m, req) => awake.set((await readJson(req)).on === true)],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/prepare$/, locked('being set up', async (m, req) => {
    const spec = await readJson(req);
    spec.id = m[1];
    const engine = engineOf(spec.engine);
    const r = await engine.prepare(spec);
    // an image can be bigger than the size that was asked for
    return engine === engines.qemu ? { ...r, sizes: await qemu.diskSizes(m[1]).catch(() => null) } : r;
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/start$/, locked('starting', async (m, req) => {
    const spec = await readJson(req);
    spec.id = m[1];
    const saved = qemu.suspendedAt(m[1]);
    const r = await engineOf(spec.engine).start(spec);
    if (r.resumed) wentOn(m[1], saved);
    return r;
  }, { join: true })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/stop$/, async (m, req, url) => {
    const body = await readJson(req);
    const copying = backup.isCopying(m[1]);
    const r = await engineOf(url.searchParams.get('engine')).stop(m[1], { force: !!body.force });
    return copying ? { ...r, note: 'It was being backed up. That backup fails if the VM is off before its disks are copied.' } : r;
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/reset$/, (m, req, url) => engineOf(url.searchParams.get('engine')).reset(m[1])],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/reset-if-free$/, (m, req, url) => resetIfFree(m[1], () => engineOf(url.searchParams.get('engine')).reset(m[1]))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/resize$/, locked('getting a bigger disk', async (m, req) => {
    const body = await readJson(req);
    await qemu.resizeDisk(m[1], body.diskGB, body.diskId || null);
    return { ok: true };
  })],
  // ---- extra disks, discs, pause/suspend (QEMU VMs) ----
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/disks$/, locked('getting another disk', async (m, req) => qemu.addDisk(m[1], await readJson(req)))],
  ['DELETE', /^\/api\/vms\/([a-z0-9]+)\/disks\/(d[1-8])$/, locked('having a disk removed', (m) => qemu.removeDisk(m[1], m[2]))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/media$/, async (m, req) => {
    const body = await readJson(req);
    return qemu.changeMedia(m[1], body.slot === 1 ? 1 : 0, body.iso || null);
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/pause$/, locked('being paused', (m) => qemu.pause(m[1]))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/resume$/, locked('being resumed', async (m) => {
    const paused = qemu.pausedAt(m[1]);
    const r = await qemu.resume(m[1]);
    wentOn(m[1], paused);
    return r;
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/suspend$/, lockedAndStill('being suspended', (m) => qemu.suspend(m[1]))],
  ['DELETE', /^\/api\/vms\/([a-z0-9]+)\/suspend$/, locked('having its saved state discarded', (m) => qemu.discardSuspend(m[1]))],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/status$/, (m, req, url) => {
    const st = engineOf(url.searchParams.get('engine')).status(m[1]);
    // a QEMU VM with no folder at all (deleted, or not made yet) isn't just "off": say so. A VM on
    // an unplugged drive still has its link, so it isn't "missing".
    if ('location' in st && st.location === null && !st.running) st.missing = true;
    if (st.running && !st.paused && url.searchParams.get('engine') !== 'tart') st.space = guestWatch(qemu.paths(m[1]).qga, st.pid).space;
    return { ...st, backup: backup.activeJob(m[1]) };
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/health$/, async (m, req, url) => {
    const b = await readJson(req);
    const port = (n) => Number.isInteger(n) && n > 0 && n < 65536;
    if (b.kind !== 'agent' && !(b.kind === 'web' && port(b.port) && (b.forward == null || port(b.forward)) && /^\/[\x21-\x7e]{0,199}$/.test(b.path))) throw httpError(400, 'bad health check');
    const engine = url.searchParams.get('engine');
    if (engine === 'tart' && b.kind === 'agent') throw httpError(400, 'this VM has no guest agent');
    return checkVm(m[1], () => engineOf(engine).status(m[1]), engine === 'tart' ? null : qemu.paths(m[1]).qga, b);
  }],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/log$/, (m, req, url) => engineOf(url.searchParams.get('engine')).log(m[1])],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/snapshots$/, (m, req, url) => engineOf(url.searchParams.get('engine')).listSnapshots(m[1])],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/snapshots$/, lockedAndStill('taking a snapshot', async (m, req, url) => {
    const body = await readJson(req);
    return engineOf(url.searchParams.get('engine')).createSnapshot(m[1], body.name);
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/snapshots\/([\w.\-]+)\/restore$/, lockedAndStill('going back to a snapshot', async (m, req, url) => {
    const body = await readJson(req);
    if (body.spec && body.spec.id !== m[1]) throw httpError(400, 'spec.id must match');
    const engine = engineOf(url.searchParams.get('engine'));
    const r = await engine.restoreSnapshot(m[1], m[2], { spec: body.spec || null });
    if (r.live) wentOn(m[1], Date.parse((await engine.listSnapshots(m[1]).catch(() => [])).find((x) => x.name === m[2])?.created));
    // a disk also gets back the size it had then
    return engine === engines.qemu ? { ...r, sizes: await qemu.diskSizes(m[1]).catch(() => null) } : r;
  })],
  ['DELETE', /^\/api\/vms\/([a-z0-9]+)\/snapshots\/([\w.\-]+)$/, lockedAndStill('deleting a snapshot', (m, req, url) => engineOf(url.searchParams.get('engine')).deleteSnapshot(m[1], m[2]))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/clone$/, async (m, req, url) => {
    const spec = await readJson(req);
    if (!/^[a-z0-9]{4,32}$/.test(spec.id || '') || spec.id === m[1]) throw httpError(400, 'bad clone id');
    return withVm(spec.id, 'being cloned', () => engineOf(spec.engine).clone(m[1], spec, { linked: url.searchParams.get('linked') === '1' }));
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/template$/, locked('changing to or from a template', async (m, req, url) => {
    const body = await readJson(req);
    await filecheck.dropReady(m[1]); // made from the template as it was
    return engineOf(url.searchParams.get('engine')).setTemplate(m[1], !!body.on);
  })],
  // ---- storage locations, moving VMs ----
  ['GET', /^\/api\/storage$/, () => storage.storageInfo()],
  ['PUT', /^\/api\/storage$/, async (m, req) => storage.setStorage(await readJson(req), { busy: isos.busy })],
  ['POST', /^\/api\/storage\/check$/, async (m, req) => storage.checkFolder((await readJson(req)).path)],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/move$/, locked('being moved', async (m, req, url) => {
    const body = await readJson(req);
    if ((url.searchParams.get('engine') || 'qemu') !== 'qemu') throw httpError(400, 'macOS VMs are stored by Tart and can\'t be moved');
    const st = qemu.status(m[1]);
    if (st.running) throw httpError(409, 'Shut the VM down before you move it');
    if (backup.activeJob(m[1]) || appliance.exportActive(m[1])) throw httpError(409, 'Wait for the backup or export of this VM to finish');
    return storage.moveVm(m[1], body.location || null, { name: body.name });
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/compact$/, locked('being compacted', (m) => qemu.compact(m[1]))],
  // ---- folder browser (📁 Browse buttons) ----
  ['GET', /^\/api\/fs\/list$/, (m, req, url) => fsbrowse.list(url.searchParams.get('path'), { files: url.searchParams.get('files') === '1', hidden: url.searchParams.get('hidden') === '1', ext: url.searchParams.get('ext') })],
  ['POST', /^\/api\/fs\/mkdir$/, async (m, req) => { const b = await readJson(req); return fsbrowse.mkdir(b.parent, b.name); }],
  // ---- encryption ----
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/unlock$/, async (m, req) => qemu.unlock(m[1], (await readJson(req)).password)],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/lock$/, (m) => qemu.lock(m[1])],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/encrypt$/, locked('being encrypted', async (m, req) => qemu.encrypt(m[1], (await readJson(req)).password))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/decrypt$/, locked('being decrypted', async (m, req) => qemu.decrypt(m[1], (await readJson(req)).password || null))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/password$/, locked('changing its password', async (m, req) => {
    const b = await readJson(req);
    return qemu.changePassword(m[1], b.oldPassword, b.newPassword);
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/cpu-limit$/, async (m, req) => qemu.setCpuLimit(m[1], await readJson(req))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/link$/, async (m, req) => qemu.setLink(m[1], !!(await readJson(req)).up)],
  // open or close forwarded ports while the VM runs
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/forwards\/live$/, locked('changing its ports', async (m, req) => {
    isolation.refuseIfIsolated(qemu.paths(m[1]).dir, 'port forwards');
    return forwardsLive(m[1], await readJson(req));
  }, { shared: true })],
  // ---- image library ----
  ['GET', /^\/api\/isos$/, () => isos.listLibrary()],
  ['POST', /^\/api\/isos\/download$/, async (m, req) => {
    const body = await readJson(req);
    return isos.startDownload(body.url, body.name);
  }],
  ['DELETE', /^\/api\/isos\/downloads\/([a-f0-9]+)$/, (m) => isos.cancelDownload(m[1])],
  ['PUT', /^\/api\/isos\/upload$/, (m, req, url) => isos.upload(url.searchParams.get('name'), req)],
  ['DELETE', /^\/api\/isos\/([\w.\-]+)$/, (m) => isos.removeImage(m[1])],
  // ---- appliances (.ova) ----
  ['GET', /^\/api\/appliances\/inspect$/, (m, req, url) => appliance.inspect(url.searchParams.get('name'))],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/import-appliance$/, locked('being imported', async (m, req) => {
    const body = await readJson(req);
    return appliance.importDisks(m[1], body.name, { location: body.location || null, vmName: body.vmName || null });
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/export$/, async (m, req) => {
    const body = await readJson(req);
    if (!body.spec || body.spec.id !== m[1]) throw httpError(400, 'spec.id must match');
    if (body.spec.engine === 'tart') throw httpError(400, 'macOS VMs can\'t be exported as appliances');
    return appliance.exportOva(m[1], body.spec, body.fileName);
  }],
  // ---- sandbox runs ----
  ['POST', /^\/api\/sandbox\/runs$/, async (m, req) => sandbox.createRun(await readJson(req))],
  ['GET', /^\/api\/sandbox\/runs$/, (m, req, url) => sandbox.listRuns({ templateId: url.searchParams.get('template') || undefined })],
  ['GET', /^\/api\/sandbox\/runs\/(sbx[a-f0-9]{8})$/, (m) => sandbox.getRun(m[1])],
  ['GET', /^\/api\/sandbox\/runs\/(sbx[a-f0-9]{8})\/log$/, (m, req, url) => sandbox.readLog(m[1], parseInt(url.searchParams.get('from') || '0', 10) || 0)],
  ['POST', /^\/api\/sandbox\/runs\/(sbx[a-f0-9]{8})\/cancel$/, (m) => sandbox.cancelRun(m[1])],
  ['DELETE', /^\/api\/sandbox\/runs\/(sbx[a-f0-9]{8})$/, (m) => sandbox.deleteRun(m[1])],
  // ---- file checks: a file you don't trust, run in a throwaway isolated VM (filecheck.js) ----
  ['POST', /^\/api\/filechecks$/, async (m, req) => filecheck.createRun(await readJson(req))],
  ['PUT', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/file$/, (m, req) => filecheck.receiveFile(m[1], req)],
  ['GET', /^\/api\/filechecks$/, () => filecheck.listRuns()],
  ['GET', /^\/api\/filechecks\/(fck[a-f0-9]{8})$/, (m) => filecheck.getRun(m[1])],
  ['GET', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/log$/, (m) => filecheck.readLog(m[1])],
  ['POST', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/cancel$/, (m) => filecheck.cancelRun(m[1])],
  ['POST', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/time$/, async (m, req) => filecheck.changeTime(m[1], await readJson(req))],
  ['GET', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/live$/, (m) => filecheck.liveView(m[1])],
  ['POST', /^\/api\/filechecks\/(fck[a-f0-9]{8})\/takeover$/, (m) => filecheck.tookOver(m[1])],
  ['DELETE', /^\/api\/filechecks\/(fck[a-f0-9]{8})$/, (m) => filecheck.deleteRun(m[1])],
  // ---- backups ----
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/backup$/, async (m, req) => {
    const body = await readJson(req);
    if (!body.spec || body.spec.id !== m[1]) throw httpError(400, 'spec.id must match');
    return backup.startBackup(body.spec, { dest: body.dest, keep: body.keep, compress: body.compress !== false });
  }],
  ['GET', /^\/api\/jobs\/([a-z0-9]+)$/, (m) => backup.getJob(m[1]) || Promise.reject(httpError(404, 'job not found'))],
  ['POST', /^\/api\/backups\/check$/, async (m, req) => backup.checkDest((await readJson(req)).dest)],
  ['GET', /^\/api\/backups$/, (m, req, url) => backup.listBackups(url.searchParams.get('dest'))],
  ['GET', /^\/api\/backups\/manifest$/, (m, req, url) => backup.readManifest(url.searchParams.get('dest'), url.searchParams.get('path'))],
  ['DELETE', /^\/api\/backups$/, (m, req, url) => backup.deleteBackup(url.searchParams.get('dest'), url.searchParams.get('path'))],
  ['POST', /^\/api\/backups\/restore$/, async (m, req) => {
    const body = await readJson(req);
    if (!/^[a-z0-9]{4,32}$/.test(body.spec?.id || '')) throw httpError(400, 'bad id');
    return withVm(body.spec.id, 'being restored', () => backup.restoreBackup(body.dest, body.path, body.spec));
  }],
  // which of these VMs ended because they wanted to restart (freshrestart.js); the web app starts them again
  ['GET', /^\/api\/restarts$/, (m, req, url) => ({ ids: (url.searchParams.get('ids') || '').split(',').filter((id) => /^[a-z0-9]{4,32}$/.test(id) && wantsStart(id)) })],
  ['GET', /^\/api\/stats$/, async (m, req, url) => {
    // ids=qemu:abc,tart:def
    const items = (url.searchParams.get('ids') || '').split(',').filter(Boolean).map((x) => {
      const [engine, id] = x.split(':');
      return { engine, id };
    }).filter((x) => engines[x.engine] && /^[a-z0-9]{4,32}$/.test(x.id));
    const st = items.map((x) => ({ ...x, s: engines[x.engine].status(x.id) }));
    const ps = await processStats(st.filter((x) => x.s.running && x.engine === 'qemu').map((x) => x.s.pid));
    const vms = {};
    for (const x of st) {
      vms[x.id] = { running: x.s.running, diskBytes: engines[x.engine].diskUsage(x.id), ...(x.s.pid && ps[x.s.pid] ? ps[x.s.pid] : {}) };
      // a paused guest can't answer
      if (x.engine === 'qemu' && x.s.running && !x.s.paused) {
        const { qga } = qemu.paths(x.id);
        vms[x.id].guestMemoryMB = guestMemory(qga, x.s.pid);
        Object.assign(vms[x.id], guestWatch(qga, x.s.pid));
      }
    }
    await refreshMemory();
    return { host: hostStats(), vms };
  }],
  // ---- guest integration (QEMU VMs with the guest agent installed) ----
  // is this running VM ready to become a file-check template? (checkready.js)
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/check-readiness$/, (m) => agentDo(m[1], (a, info) => checkready.readiness(a, info), { fresh: true })],
  // Windows signs in by itself from the next start (stores the account's password in the VM)
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/auto-signin$/, async (m, req) => {
    let body = await readJson(req);
    // the account StackMini made when it installed Windows, with the password it set then
    if (body?.fromSetup === true) {
      const acct = windrivers.setupAccount(qemu.paths(m[1]).dir);
      if (!acct) throw httpError(409, "StackMini didn't set up this VM's Windows account, so it doesn't know its password. Give the account and its password.");
      body = { user: acct.name, password: acct.password };
    }
    return agentDo(m[1], (a, info) => checkready.autoSignIn(a, info, body), { fresh: true });
  }],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/guest$/, async (m) => {
    try {
      return await agentDo(m[1], (a, info) => info, { fresh: true });
    } catch (e) {
      return { agent: false, reason: e.message };
    }
  }],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/files$/, (m, req, url) =>
    agentDo(m[1], (a, info) => ga.list(a, info, url.searchParams.get('path') || info.downloads))],
  ['PUT', /^\/api\/vms\/([a-z0-9]+)\/files$/, (m, req, url) =>
    agentDo(m[1], (a, info) => ga.writeFile(a, info, url.searchParams.get('dir') || info.downloads, url.searchParams.get('name'), req))],
  // add or remove shared folders while the VM runs (see liveshares.js)
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/shares\/live$/, lockedAndStill('changing its shared folders', async (m, req) => {
    const body = await readJson(req);
    const spec = { ...(body.spec || {}), id: m[1] };
    isolation.refuseIfIsolated(qemu.paths(m[1]).dir, 'shared folders');
    const began = Date.now();
    const r = await liveShares.sharesLive(spec, body.oldShares || [], agentDo);
    if (r.changed) wentOn(m[1], began);
    return r;
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/shares\/mount$/, async (m, req) => {
    const body = await readJson(req);
    return agentDo(m[1], (a, info) => ga.mountShare(a, info, body));
  }],
  // ---- a command the owner runs in one or more VMs (guestrun.js) ----
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/exec$/, async (m, req) => {
    const { command } = await readJson(req);
    return agentDo(m[1], (a, info) => startCommand(a, info, command));
  }],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/exec\/(\d{1,10})$/, (m) => agentDo(m[1], (a) => commandResult(a, Number(m[2])))],
  // ---- Remote Desktop for Windows VMs (forward on the Mac's loopback; see RDP-PLAN.md) ----
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/rdp$/, async (m) => {
    const running = qemu.status(m[1]).running;
    const target = running ? rdp.rdpTarget(qemu.paths(m[1]).net) : null;
    const out = { running, forward: target ? target.port : null, reachable: target ? await rdp.probe(target) : false, windows: null, lanAddress: running ? rdp.rdpLanNow(qemu.paths(m[1]).net) : null };
    if (running) {
      out.windows = await agentDo(m[1], async (a, info) => {
        if (info.os !== 'windows') return null;
        return rdp.parseRdpOutput((await ga.powershell(a, rdp.STATUS_SCRIPT, { timeoutMs: 20000 })).out);
      }).catch(() => null); // no agent: the forward check above still says whether RDP answers
    }
    return out;
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/rdp\/enable$/, (m) => agentDo(m[1], async (a, info) => {
    if (info.os !== 'windows') throw Object.assign(new Error('Remote Desktop is for Windows VMs'), { status: 400 });
    const r = await ga.powershell(a, rdp.ENABLE_SCRIPT, { timeoutMs: 60000 });
    const st = rdp.parseRdpOutput(r.out);
    if (st.home) throw Object.assign(new Error(`This VM runs Windows ${/^Core/.test(st.edition || '') ? 'Home' : st.edition}, which can't be a Remote Desktop host. Windows Pro, Enterprise and Education can.`), { status: 409 });
    if (r.code !== 0 || !st.on) throw Object.assign(new Error(`Turning on Remote Desktop failed: ${(r.err || r.out).trim().slice(-600)}`), { status: 500 });
    return { ok: true, ...st };
  })],
  // "Allow Remote Desktop from my network": open or close the LAN forward of a running VM
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/rdp\/lan$/, async (m, req) => {
    const b = await readJson(req);
    return qemu.setRdpLan(m[1], b.on === true);
  }],
  // only text for the user's own RDP client; nothing is connected here
  // a one-time ticket for the browser's RDP tunnel; the password stays in memory for 60 s at most
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/rdp\/ticket$/, async (m, req) => {
    const b = await readJson(req);
    if (!rdp.rdpTarget(qemu.paths(m[1]).net) || !qemu.status(m[1]).running) throw Object.assign(new Error('Remote Desktop is off for this VM, or the VM is not running'), { status: 409 });
    // the guest's Remote Desktop certificate, read inside Windows by the guest agent and pinned
    const pin = await rdp.currentPin(qemu.paths(m[1]).dir,
      () => agentDo(m[1], async (a) => rdp.parseCertOutput((await ga.powershell(a, rdp.CERT_SCRIPT, { timeoutMs: 20000 })).out)),
      { doubt: rdpFailed.delete(m[1]) });
    if (!pin) {
      throw Object.assign(new Error("StackMini couldn't read Windows' Remote Desktop certificate through the guest agent (install the virtio-win guest tools in Windows), so it can't check who it's talking to. Use the Windows App on the Mac instead."), { status: 409 });
    }
    const str = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
    const num = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
    let cred = { username: str(b.username, 256), password: str(b.password, 512), domain: str(b.domain, 256) };
    // "Remember password": the owner's sign-in from the Mac's Keychain (the web app never asks for it from a share link)
    if (b.useSaved === true) {
      cred = await keychain.load(m[1]);
      if (!cred) throw Object.assign(new Error('There is no saved password for this VM any more. Type it in.'), { status: 409 });
    } else if (b.remember === true) {
      await keychain.save(m[1], cred);
    }
    return { ticket: rdpTickets.create(m[1], { ...cred, width: num(b.width, 320, 7680, 1280), height: num(b.height, 240, 4320, 800), dpi: num(b.dpi, 48, 300, 96) }), remembered: b.remember === true && b.useSaved !== true };
  }],
  // the saved Remote Desktop sign-in: whether there is one, and its user name (never the password)
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/rdp\/saved$/, async (m) => {
    const c = await keychain.load(m[1]).catch(() => null);
    return { available: keychain.available, username: c ? c.username : null };
  }],
  ['DELETE', /^\/api\/vms\/([a-z0-9]+)\/rdp\/saved$/, async (m) => {
    await keychain.forget(m[1]);
    return { ok: true };
  }],
  ['GET', /^\/api\/rdp-file$/, (m, req, url) => {
    try {
      return { file: rdp.rdpFile({ port: parseInt(url.searchParams.get('port'), 10), user: url.searchParams.get('user') || '' }) };
    } catch (e) {
      throw Object.assign(e, { status: 400 });
    }
  }],
  // ---- USB passthrough (QEMU) ----
  ['GET', /^\/api\/usb\/devices$/, () => usb.listHostUsb()],
  ['GET', /^\/api\/vms\/([a-z0-9]+)\/usb$/, async (m) => (qemu.status(m[1]).running ? usb.vmUsb(qemu.paths(m[1]).qmp) : [])],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/usb\/attach$/, async (m, req) => {
    isolation.refuseIfIsolated(qemu.paths(m[1]).dir, 'USB devices');
    return usb.attachUsb(qemu.paths(m[1]).qmp, await readJson(req));
  }],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/usb\/detach$/, async (m, req) => usb.detachUsb(qemu.paths(m[1]).qmp, (await readJson(req)).id)],
  ['POST', /^\/api\/shares\/check$/, async (m, req) => ({ ok: true, path: qemu.checkSharePath((await readJson(req)).path) })],
  ['DELETE', /^\/api\/vms\/([a-z0-9]+)$/, locked('being deleted', async (m, req, url) => {
    await filecheck.dropReady(m[1]);
    const r = await engineOf(url.searchParams.get('engine')).remove(m[1]);
    await keychain.forget(m[1]).catch(() => {}); // a deleted VM's saved Remote Desktop password goes too
    return r;
  })],
  ['POST', /^\/api\/vms\/([a-z0-9]+)\/trash$/, locked('being deleted', async (m, req) => {
    const b = await readJson(req);
    if (b.engine === 'tart') throw Object.assign(new Error('macOS VMs live in Tart\'s own storage and can\'t go to Recently deleted; delete them permanently'), { status: 400 });
    await filecheck.dropReady(m[1]);
    return qemu.remove(m[1], { trash: { entry: b.entry || null } });
  })],
  ['GET', /^\/api\/trash$/, () => trash.listTrash()],
  ['POST', /^\/api\/trash\/([a-z0-9]+-\d{13})\/restore$/, (m) => trash.restoreFromTrash(m[1])],
  ['DELETE', /^\/api\/trash\/([a-z0-9]+-\d{13})$/, (m) => trash.purge(m[1])],
];

// Guest info is cached briefly: it costs a command in the guest
const guestCache = new Map(); // id -> { info, at }
async function agentDo(id, fn, { fresh = false } = {}) {
  return ga.withAgent(qemu.paths(id).qga, async (a) => {
    let c = guestCache.get(id);
    if (fresh || !c || Date.now() - c.at > 60_000) {
      c = { info: await ga.guestInfo(a), at: Date.now() };
      guestCache.set(id, c);
    }
    return fn(a, c.info);
  });
}

/** The request's address, or null when it isn't one ("//" makes new URL throw, which would end the runner). */
const urlOf = (req) => { try { return new URL(req.url, 'http://runner'); } catch { return null; } };

// an upload of a big ISO or file takes longer than Node's 5 minutes for a whole request
const server = http.createServer({ requestTimeout: 0 }, async (req, res) => {
  const url = urlOf(req);
  if (!url) { res.writeHead(400); return res.end(); }
  const send = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === '/healthz') return send(200, { ok: true });
  if (!authorized(req)) return send(401, { error: 'unauthorized' });
  const shot = url.pathname.match(/^\/api\/vms\/([a-z0-9]+)\/screenshot$/);
  if (shot && req.method === 'GET') {
    try {
      const png = await engineOf(url.searchParams.get('engine')).screenshot(shot[1]);
      if (!png) return send(404, { error: 'no screen' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return res.end(png);
    } catch (e) {
      return send(500, { error: e.message });
    }
  }
  // a file check's screenshots
  const fshot = url.pathname.match(/^\/api\/filechecks\/(fck[a-f0-9]{8})\/shots\/(\d{1,3})$/);
  if (fshot && req.method === 'GET') {
    try {
      const png = filecheck.shot(fshot[1], fshot[2]);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return res.end(png);
    } catch (e) {
      return send(e.status || 500, { error: e.message });
    }
  }
  // download a file from the image library (e.g. an exported .ova)
  const libDl = url.pathname.match(/^\/api\/isos\/([\w.\-]+)\/download$/);
  if (libDl && req.method === 'GET') {
    try {
      const { file, size } = isos.openImage(libDl[1]);
      res.writeHead(200, {
        'content-type': 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(libDl[1])}`,
      });
      const rs = fs.createReadStream(file);
      rs.on('error', () => res.destroy()); // its drive was unplugged
      rs.pipe(res);
      res.on('close', () => rs.destroy());
    } catch (e) {
      send(e.status || 500, { error: e.message });
    }
    return;
  }
  // file download from the guest: streamed, so it can't go through the JSON routes
  const dl = url.pathname.match(/^\/api\/vms\/([a-z0-9]+)\/files\/download$/);
  if (dl && req.method === 'GET') {
    try {
      // a file out of an isolated VM could be the malware it was isolated for
      isolation.refuseIfIsolated(qemu.paths(dl[1]).dir, 'files downloaded from it (copying files in still works)');
      await agentDo(dl[1], async (a, info) => {
        const file = url.searchParams.get('path') || '';
        const chunks = ga.readFile(a, info, file);
        const first = await chunks.next(); // opens the file, so "not found" becomes a clean error
        const name = file.split(/[\\/]/).pop() || 'download';
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          'cache-control': 'no-store',
        });
        if (!first.done) res.write(first.value);
        for await (const c of chunks) {
          if (res.destroyed) break; // the download was cancelled: let the guest agent go
          if (!res.write(c)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
        }
        res.end();
      });
    } catch (e) {
      if (res.headersSent) return res.destroy();
      return send(e.status || 500, { error: e.message });
    }
    return;
  }
  for (const [method, re, handler] of routes) {
    const m = url.pathname.match(re);
    if (m && req.method === method) {
      try {
        return send(200, (await timed(`${method} ${url.pathname}`, () => handler(m, req, url))) ?? { ok: true });
      } catch (e) {
        console.error(`${req.method} ${url.pathname}:`, e.message);
        return send(e.status || 500, { error: e.message });
      }
    }
  }
  send(404, { error: 'not found' });
});

// Remote Desktop in the browser: WebSocket <-> guacd, which speaks RDP to this VM's own forward.
// The runner does guacd's handshake itself, so the page never chooses where it connects.
const GUACD = { host: process.env.GUACD_HOST || '127.0.0.1', port: parseInt(process.env.GUACD_PORT || '4822', 10) };
// guacd runs in Docker: from there, the Mac's loopback (where the forward listens) is host.docker.internal
const RDP_HOST_FOR_GUACD = process.env.RDP_HOST_FOR_GUACD || 'host.docker.internal';
function rdpTunnel(req, socket, head, id, url) {
  const conn = rdpTickets.take(url.searchParams.get('ticket'), id);
  const target = conn && rdp.rdpTarget(qemu.paths(id).net);
  if (!target) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the runner
    const tcp = net.connect(GUACD.port, GUACD.host);
    const parser = new guac.Parser();
    const framer = new guac.Framer();
    let ready = false;
    // whole instructions only, so the ping answers below never land inside one
    const forward = (text) => {
      let whole;
      try { whole = framer.push(text); } catch { return fail('Remote Desktop gateway sent something unexpected'); }
      if (whole.includes('5.error,')) rdpFailed.add(id);
      if (whole && ws.readyState === 1) ws.send(whole);
    };
    const fail = (msg) => {
      if (ws.readyState === 1) ws.send(guac.encode('error', msg, '519'));
      ws.close();
      tcp.destroy();
    };
    tcp.setEncoding('utf8');
    tcp.on('connect', () => tcp.write(guac.encode('select', 'rdp')));
    tcp.on('data', (text) => {
      if (ready) return forward(text);
      let ins;
      try { ins = parser.push(text); } catch { return fail('Remote Desktop gateway sent something unexpected'); }
      for (const [k, [op, ...args]] of ins.entries()) {
        if (op === 'args') {
          tcp.write(guac.encode('size', conn.width || 1280, conn.height || 800, conn.dpi || 96)
            + guac.encode('audio', ...guac.AUDIO_TYPES) + guac.encode('video') + guac.encode('image', ...guac.IMAGE_TYPES)
            + guac.encode('connect', ...guac.connectArgs(args, { ...conn, host: RDP_HOST_FOR_GUACD, port: target.port, fingerprints: rdp.pinnedFingerprints(qemu.paths(id).dir) })));
        } else if (op === 'ready') {
          ready = true;
          // guacamole-common-js's WebSocketTunnel expects the tunnel's id first
          ws.send(guac.encode('', crypto.randomUUID()));
          // what guacd sent after "ready" in the same piece is the session's start: pass it on
          const rest = ins.slice(k + 1).map((i) => guac.encode(...i)).join('') + parser.buf;
          parser.buf = '';
          if (rest) forward(rest);
          return;
        } else if (op === 'error') {
          rdpFailed.add(id);
          return fail(args[0] || 'Remote Desktop failed');
        }
      }
    });
    tcp.on('error', () => fail("Can't reach the Remote Desktop gateway (guacd). Start it with: docker-compose up -d guacd"));
    tcp.on('close', () => ws.close());
    ws.on('message', (d) => {
      const s = d.toString();
      // the client's keep-alive ping on the internal channel is answered here, not sent on
      if (s.startsWith('0.,4.ping,')) return ws.send(s);
      if (ready) tcp.write(s);
    });
    ws.on('close', () => tcp.destroy());
  });
}

// VNC console: WebSocket <-> the VM's VNC server (unix socket for QEMU, TCP for Tart)
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = urlOf(req);
  const m = url?.pathname.match(/^\/api\/vms\/([a-z0-9]+)\/(vnc|audio|rdp)$/);
  if (!m || !authorized(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  if (m[2] === 'rdp') return rdpTunnel(req, socket, head, m[1], url);
  let target;
  try {
    target = engineOf(url.searchParams.get('engine')).consoleTarget(m[1], { head: m[2] === 'vnc' ? url.searchParams.get('head') : 0 });
  } catch (e) {
    socket.write('HTTP/1.1 409 Conflict\r\n\r\n');
    return socket.destroy();
  }
  if (m[2] === 'audio') {
    if (!target.path) {
      socket.write('HTTP/1.1 409 Conflict\r\n\r\n');
      return socket.destroy();
    }
    return wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the runner
      // text frames: {type: format|begin|end|error}; binary frames: s16le PCM
      ws.send(JSON.stringify({ type: 'format', ...AUDIO_FORMAT }));
      const stream = streamVncAudio(target.path, {
        onData: (d) => ws.readyState === 1 && ws.bufferedAmount < 1 << 20 && ws.send(d),
        onEvent: (e) => {
          if (ws.readyState === 1 && e.type !== 'close') ws.send(JSON.stringify(e));
          if (e.type === 'close' || e.type === 'error') ws.close();
        },
      });
      ws.on('close', () => stream.close());
    });
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => {}); // a broken frame only closes this connection; unheard, it would end the runner
    const tcp = target.path ? net.connect(target.path) : net.connect(target.port, target.host);
    tcp.on('data', (d) => ws.readyState === 1 && ws.send(d));
    tcp.on('close', () => ws.close());
    tcp.on('error', () => ws.close());
    const mouse = url.searchParams.get('mouse') === '9x' ? new Win9xMouse((d) => tcp.write(d)) : null;
    ws.on('message', (d) => (mouse ? mouse.push(d) : tcp.write(d)));
    ws.on('close', () => { mouse?.close(); tcp.destroy(); });
  });
});

refreshMemory();
setInterval(refreshMemory, 30_000).unref();
server.keepAliveTimeout = 65_000; // the web app keeps a few connections open, and asks something at least once a minute
server.listen(PORT, BIND, () => {
  watchStalls();
  const i = info();
  console.log(`StackMini runner listening on http://${BIND}:${PORT}`);
  console.log(`  data dir: ${DATA_DIR}`);
  console.log(`  host: ${i.platform}/${i.hostArch}, accel: aarch64=${i.accel.aarch64} x86_64=${i.accel.x86_64}`);
  console.log(`  qemu: ${i.engines.qemu.available ? Object.keys(i.engines.qemu.binaries).join(', ') : 'NOT FOUND'}; tart: ${i.engines.tart.available ? 'yes' : 'no'}; swtpm: ${i.engines.qemu.swtpm ? 'yes' : 'no'}`);
  try { qemu.restoreCpuLimits(); } catch (e) { console.error('cpu limits:', e.message); }
  try { for (const [id, did] of storage.settleMoves()) console.log(`VM ${id}: a move that was cut off was ${did}`); } catch (e) { console.error('unfinished moves:', e.message); }
  const vmIds = () => { try { return fs.readdirSync(`${DATA_DIR}/vms`).filter((x) => /^[a-z0-9]{4,32}$/.test(x)); } catch { return []; } };
  for (const id of vmIds()) {
    withVm(id, 'being checked after a restart', async () => {
      const back = await qemuSnapshots.settleRestore(id);
      return (await qemu.settle(id)) || back;
    })
      .then((r) => r && console.log(`VM ${id}: ${r} after a runner restart`))
      .catch((e) => console.error(`VM ${id} after a runner restart:`, e.message))
      .then(() => slowstart.watch(id)); // a Windows 95 that was still starting
  }
  try { for (const n of isos.cleanParts()) console.log(`image library: deleted the unfinished ${n}`); } catch (e) { console.error('image library:', e.message); }
  sandbox.recover().catch((e) => console.error('sandbox recovery:', e.message));
  filecheck.recover().catch((e) => console.error('file check recovery:', e.message));
  awake.start();
  watchSleep((since) => { for (const id of vmIds()) if (qemu.status(id).running && !qemu.status(id).paused) wentOn(id, since); });
  // a VM that froze because its drive is full
  let looking = false;
  setInterval(async () => {
    if (looking) return;
    looking = true;
    for (const id of vmIds()) {
      qemu.trimSerial(id);
      if (!busyWith(id) && !backup.activeJob(id)) await qemu.checkDiskError(id).catch(() => {});
    }
    looking = false;
  }, 15_000).unref();
  // Recently deleted: erase what's older than its 7 days, now and once a day
  const purge = () => trash.purgeExpired().catch((e) => console.error('trash purge:', e.message));
  purge();
  setInterval(purge, 24 * 3600 * 1000).unref();
});
