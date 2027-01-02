// A test template's ready copy: a file check's VM that was started, signed in and prepared once,
// and then suspended. Each check wakes a throwaway copy of it, instead of starting the template.
//
// It's an ordinary linked clone of the template with a saved state, <data>/vms/fcr…, that never
// runs again itself: a check's disk is a thin layer on top of its disk, and the check gets its own
// link to the saved memory. No file from outside has ever been in it. There's one for each template
// and kind of network, because a saved memory only fits the hardware it was saved with.
//
// Which ones there are is in <data>/filecheck/ready.json. filecheck.js makes and uses them; when
// anything they were made from has changed (see keyOf), they're deleted and made again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, which } from './util.js';
import { freeBytes, lexists } from './storage.js';
import * as qemu from './qemu.js';
import { allDisks } from './qemu-paths.js';
import { stopTpm } from './qemu-firmware.js';
import { BIN } from './qemu-features.js';

const VERSION = 1; // one higher when ready copies made by an older StackMini shouldn't be used
const UNUSED_MS = 30 * 24 * 3600e3; // a ready copy that no check used for this long is deleted
const RETRY_MS = 24 * 3600e3; // one that couldn't be made, or didn't wake, is tried again after this
const SPARE_BYTES = 10 * 1024 ** 3; // free space that stays, besides the VM's memory

const FILE = path.join(DATA_DIR, 'filecheck', 'ready.json');
function load() {
  try {
    const list = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(list) ? list.filter((x) => /^fcr[a-f0-9]{8}$/.test(x?.id || '')) : [];
  } catch { return []; }
}
function save(list) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(list, null, 2));
  fs.renameSync(`${FILE}.tmp`, FILE);
}
function change(id, fields) {
  save(load().map((x) => (x.id === id ? { ...x, ...fields } : x)));
}

const stamp = (f) => { try { const s = fs.statSync(f); return [fs.realpathSync(f), s.size, s.mtimeMs]; } catch { return null; } };
/**
 * Everything a ready copy depends on, as one hash: the template's settings and files, the scripts
 * that prepared it, this Mac's system and its QEMU.
 */
export function keyOf(spec, templateId, scripts) {
  const { id, name, ...hardware } = spec;
  // Linux ones on the fake internet had no network until their disc named the right card: those are made again
  const withNetwork = spec.os === 'linux' && spec.network?.mode === 'internal' ? ['own card'] : [];
  const files = [...allDisks(templateId).map((d) => d.file), qemu.paths(templateId).vars, which(BIN[spec.arch]) || ''];
  return crypto.createHash('sha256').update(JSON.stringify([VERSION, hardware, files.map(stamp), scripts, os.release(), ...withNetwork])).digest('hex');
}

const complete = (id) => {
  const p = qemu.paths(id);
  return [p.disk, p.state, p.stateInfo].every((f) => fs.existsSync(f));
};
const same = (x, templateId, network) => x.template === templateId && x.network === network;

/** The ready copy a check can wake, or null. */
export function find(templateId, network, key) {
  return load().find((x) => same(x, templateId, network) && x.key === key && x.state === 'ready' && complete(x.id)) || null;
}

/** Is it worth making one now: there is none, it didn't just fail, and there's room for its memory? */
export function wanted(templateId, network, key, spec, now = Date.now()) {
  if (find(templateId, network, key)) return false;
  if (load().some((x) => same(x, templateId, network) && x.key === key && x.state === 'failed' && now - Date.parse(x.at) < RETRY_MS)) return false;
  let free = null;
  try { free = freeBytes(fs.realpathSync(qemu.paths(templateId).dir)); } catch {}
  return free == null || free > (Number(spec.memoryMB) || 0) * 1024 ** 2 + SPARE_BYTES;
}

async function erase(x) {
  if (lexists(qemu.paths(x.id).dir)) await qemu.remove(x.id);
  save(load().filter((y) => y.id !== x.id));
}

/** A new record, in place of any older one for this template and network. Written before its VM is made, so a VM never stays behind. */
export async function begin(templateId, network, key) {
  for (const x of load().filter((y) => same(y, templateId, network))) await erase(x);
  const rec = { id: `fcr${crypto.randomBytes(4).toString('hex')}`, template: templateId, network, key, state: 'making', at: new Date().toISOString() };
  save([...load(), rec]);
  return rec;
}

/** Suspends the prepared VM: from now on only copies of it are woken. notes: what to tell each check about it. */
export async function finish(rec, notes) {
  await qemu.suspend(rec.id);
  await stopTpm(qemu.paths(rec.id)); // its last state is on disk once it has ended
  for (const d of allDisks(rec.id)) fs.chmodSync(d.file, 0o444);
  change(rec.id, { state: 'ready', at: new Date().toISOString(), notes });
}

/** It couldn't be made, or a copy of it didn't wake: its files go, and why is kept so that it isn't tried again right away. */
export async function failed(rec, why) {
  if (lexists(qemu.paths(rec.id).dir)) await qemu.remove(rec.id);
  change(rec.id, { state: 'failed', at: new Date().toISOString(), why: String(why).slice(0, 500) });
}

export const forget = erase;

/** Makes `spec` a copy of the ready one and starts it where that one was suspended. */
export async function wake(rec, spec) {
  await qemu.clone(rec.id, spec, { linked: true });
  const from = qemu.paths(rec.id);
  const to = qemu.paths(spec.id);
  if (fs.existsSync(from.tpmDir)) fs.cpSync(from.tpmDir, to.tpmDir, { recursive: true, filter: (f) => !/\.(sock|pid|lock)$/.test(f) });
  // QEMU only reads it, and starting removes this name for it, never the ready copy's
  try { fs.linkSync(from.state, to.state); } catch { await fs.promises.copyFile(from.state, to.state, fs.constants.COPYFILE_FICLONE); }
  fs.copyFileSync(from.stateInfo, to.stateInfo);
  const res = await qemu.start({ ...spec, looksLike: rec.id });
  if (!res.resumed) throw new Error('it started from the beginning');
  change(rec.id, { usedAt: new Date().toISOString() });
}

/** The template changes or goes: so do its ready copies (their disks are layers on top of its disk). */
export async function drop(templateId) {
  for (const x of load().filter((y) => y.template === templateId)) await erase(x);
}

/** Deletes what was left half made, what no longer has its template, and what nobody uses. */
export async function tidy(now = Date.now()) {
  for (const x of load()) {
    const unused = now - Date.parse(x.usedAt || x.at) > UNUSED_MS;
    if (x.state === 'making' || unused || !lexists(qemu.paths(x.template).dir) || (x.state === 'ready' && !complete(x.id))) {
      await erase(x).catch((e) => console.error(`ready copy ${x.id}:`, e.message));
    }
  }
}
