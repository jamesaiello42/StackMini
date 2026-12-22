// Usage history: how much CPU, RAM and disk each VM and the Mac used, for the last 7 days.
// Measured every minute and kept as averages in <data>/history.json (history-log.js).
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, db, findVm, runner, wrap, bad } from './core.js';
import { History, RANGES, samplesFrom } from './history-log.js';

const FILE = path.join(DATA_DIR, 'history.json');
const SAMPLE_MS = 60_000;

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}
const history = new History(load());

async function sample() {
  const vms = db.vms.filter((v) => !v.pending && !v.template);
  const stats = await runner('GET', `/api/stats?ids=${vms.map((v) => `${v.engine}:${v.id}`).join(',')}`);
  if (!history.add(samplesFrom(stats, vms))) return;
  await fs.promises.writeFile(`${FILE}.tmp`, JSON.stringify(history.rows));
  await fs.promises.rename(`${FILE}.tmp`, FILE);
}

/** Called once the web app is up. */
export function startHistory() {
  let busy = false;
  const run = () => {
    if (busy) return;
    busy = true;
    // the runner being away is shown on every page already; the chart has a gap then
    sample().catch((e) => { if (e.status !== 502) console.error(`history: ${e.message}`); }).finally(() => { busy = false; });
  };
  run();
  setInterval(run, SAMPLE_MS).unref();
}

/** The last day of one VM, in steps of 5 minutes. */
export const historyOf = (id) => history.read(id, 'day');

export const historyRoutes = express.Router();
historyRoutes.get('/api/history/:id', wrap(async (req, res) => {
  const { id } = req.params;
  const range = req.query.range === undefined ? 'day' : String(req.query.range);
  if (!Object.hasOwn(RANGES, range)) throw bad('range must be day or week');
  if (id !== 'host' && !findVm(id)) throw bad('not found', 404);
  const [length, step] = RANGES[range];
  const now = Date.now();
  res.json({ from: now - length, to: now, step, columns: ['time', 'cpuPct', 'memoryMB', 'diskGB', 'networkMbps'], rows: history.read(id, range, now) });
}));
