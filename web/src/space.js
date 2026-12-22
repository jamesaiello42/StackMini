// What takes up space on the Mac's drives: machines, images, backups and Recently deleted.
import express from 'express';
import { db, runner, wrap, ensureBackupDir } from './core.js';

const SLOW = 60_000; // big folders, or a drive that has to wake up
const AT_ONCE = 4;
const sum = (list) => list.reduce((n, x) => n + (x.bytes || 0), 0);

/** Snapshots per VM. A VM whose snapshots can't be read has none here; the rest of the page still shows. */
async function snapshotsOf(vms) {
  const out = {};
  const queue = [...vms];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let vm = queue.shift(); vm; vm = queue.shift()) {
      const list = await runner('GET', `/api/vms/${vm.id}/snapshots?engine=${vm.engine}`, undefined, SLOW).catch(() => []);
      out[vm.id] = { count: list.length, memoryBytes: list.reduce((n, s) => n + (s.memoryBytes || 0), 0) };
    }
  }));
  return out;
}

/** Runs one part; when it fails, the part says so and the others still answer. */
const part = async (fn) => { try { return await fn(); } catch (e) { return { error: e.message, items: [], bytes: 0 }; } };

export const spaceRoutes = express.Router();
spaceRoutes.get('/api/space', wrap(async (req, res) => {
  const vms = db.vms.filter((v) => !v.pending);
  const storage = await runner('GET', '/api/storage');
  const [machines, images, backups, trash] = await Promise.all([
    part(async () => {
      const [stats, snaps] = await Promise.all([
        runner('GET', `/api/stats?ids=${vms.map((v) => `${v.engine}:${v.id}`).join(',')}`, undefined, SLOW), snapshotsOf(vms)]);
      const items = vms.map((v) => ({
        id: v.id, name: v.name, template: !!v.template, diskGB: v.diskGB + (v.disks || []).reduce((n, d) => n + d.sizeGB, 0),
        bytes: v.engine === 'tart' ? null : stats.vms?.[v.id]?.diskBytes ?? null, // Tart keeps its disks in its own place
        snapshots: snaps[v.id].count, snapshotMemoryBytes: snaps[v.id].memoryBytes,
      })).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
      return { items, bytes: sum(items) };
    }),
    part(async () => {
      const items = (await runner('GET', '/api/isos', undefined, SLOW)).isos.map((i) => ({ name: i.name, bytes: i.size, usedBy: db.vms.filter((v) => [v.iso, v.extraIso].includes(i.name)).map((v) => v.name) })).sort((a, b) => b.bytes - a.bytes);
      return { items, bytes: sum(items) };
    }),
    part(async () => {
      const dest = await ensureBackupDir();
      const by = new Map();
      for (const b of await runner('GET', `/api/backups?dest=${encodeURIComponent(dest)}`, undefined, SLOW)) {
        const x = by.get(b.vmId) || { id: b.vmId, name: b.vmName, count: 0, bytes: 0, exists: db.vms.some((v) => v.id === b.vmId) };
        x.count++;
        x.bytes += b.sizeBytes || 0;
        by.set(b.vmId, x);
      }
      const items = [...by.values()].sort((a, b) => b.bytes - a.bytes);
      return { items, bytes: sum(items), folder: dest };
    }),
    part(async () => {
      const items = (await runner('GET', '/api/trash', undefined, SLOW)).items.map((t) => ({ name: t.name || t.id, bytes: t.bytes, purgeAt: t.purgeAt }));
      return { items, bytes: sum(items) };
    }),
  ]);
  res.json({ freeBytes: storage.freeBytes?.vmsDir ?? null, vmsDir: storage.vmsDir, isoDir: storage.isoDir, machines, images, backups, trash });
}));
