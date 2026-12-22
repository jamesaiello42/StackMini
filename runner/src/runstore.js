// The records of sandbox runs and file checks: one folder per run, <data>/<folder>/<run id>/,
// with run.json (everything about it) next to its log and whatever else the run keeps there.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, err } from './util.js';

/** idRe: what a run id looks like; final: the states a run ends in; keep: how many ended runs stay. */
export function runStore({ folder, idRe, final, keep }) {
  const root = () => path.join(DATA_DIR, folder);

  function dir(id) {
    if (!idRe.test(id || '')) throw err(400, 'bad run id');
    return path.join(root(), id);
  }
  function save(r) {
    fs.mkdirSync(dir(r.id), { recursive: true, mode: 0o700 });
    const tmp = path.join(dir(r.id), 'run.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(r, null, 2));
    fs.renameSync(tmp, path.join(dir(r.id), 'run.json'));
  }
  /** The run, or null when there is none (or its record can't be read). */
  function load(id) {
    try { return JSON.parse(fs.readFileSync(path.join(dir(id), 'run.json'), 'utf8')); } catch { return null; }
  }
  function get(id) {
    const r = load(id);
    if (!r) throw err(404, 'run not found');
    return r;
  }
  const isFinal = (r) => final.includes(r.state);
  function setState(r, state, extra = {}) {
    Object.assign(r, { state, ...extra });
    if (isFinal(r)) r.finishedAt = new Date().toISOString();
    save(r);
  }
  /** Every run, newest first. */
  function all() {
    let ids = [];
    try { ids = fs.readdirSync(root()).filter((x) => idRe.test(x)); } catch {}
    return ids.map(load).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  function remove(id) {
    if (!isFinal(get(id))) throw err(409, 'Cancel the run first');
    fs.rmSync(dir(id), { recursive: true, force: true });
    return { ok: true };
  }
  /** Deletes the oldest ended runs over the number to keep. */
  function prune() {
    for (const r of all().filter(isFinal).slice(keep)) fs.rmSync(dir(r.id), { recursive: true, force: true });
  }
  return { dir, save, load, get, isFinal, setState, all, remove, prune };
}
