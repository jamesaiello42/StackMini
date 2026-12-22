// The Activity page: what happened, read from the end of the audit log.
import express from 'express';
import fs from 'node:fs';
import { AUDIT_FILE, wrap, bad } from './core.js';

const READ_BYTES = 2 * 1024 * 1024; // of the end: thousands of entries, however big the log gets
const MAX = 200;

/** The last entries, newest first. */
export async function readActivity(file, { vm = null, limit = 100 } = {}) {
  let fd;
  try { fd = await fs.promises.open(file, 'r'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  let text;
  try {
    const { size } = await fd.stat();
    const from = Math.max(0, size - READ_BYTES);
    const buf = Buffer.alloc(size - from);
    const { bytesRead } = await fd.read(buf, 0, buf.length, from);
    text = buf.toString('utf8', 0, bytesRead);
    if (from) text = text.slice(text.indexOf('\n') + 1); // the first line is cut
  } finally { await fd.close(); }
  const out = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; } // empty, or cut off by a power cut
    if (e?.at && e.action && (!vm || e.vmId === vm)) out.push(e);
  }
  return out;
}

export const activityRoutes = express.Router();
activityRoutes.get('/api/activity', wrap(async (req, res) => {
  const { vm = null } = req.query;
  const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
  if (vm !== null && !/^[a-z0-9]{1,32}$/.test(String(vm))) throw bad('bad vm');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX) throw bad(`limit must be 1 to ${MAX}`);
  res.json(await readActivity(AUDIT_FILE, { vm, limit }));
}));
