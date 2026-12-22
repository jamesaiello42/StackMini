// Numbers for other programs: Prometheus text (for Grafana), or JSON (for Home Assistant).
import express from 'express';
import { db, runner, wrap, bad } from './core.js';

const MB = 1024 ** 2;
const label = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (o) => (Object.keys(o).length ? `{${Object.entries(o).map(([k, v]) => `${k}="${label(v)}"`).join(',')}}` : '');

/** The runner's numbers in one shape, with sizes in bytes. */
export function collect(vms, stats, info) {
  const h = stats.host || {};
  return {
    host: {
      cpu_percent: h.cpuPct ?? null, memory_used_bytes: (h.usedMemoryMB ?? 0) * MB, memory_total_bytes: (h.memoryMB ?? 0) * MB,
      disk_free_bytes: info.storage?.freeBytes?.vmsDir ?? null,
    },
    vms: vms.map((vm) => {
      const s = stats.vms?.[vm.id] || {};
      return {
        id: vm.id, name: vm.name, running: !!s.running,
        cpu_percent: s.running && s.cpuPct != null ? Math.round((s.cpuPct / (vm.cpus || 1)) * 10) / 10 : null,
        memory_used_bytes: s.running && s.guestMemoryMB != null ? s.guestMemoryMB * MB : null,
        memory_total_bytes: vm.memoryMB * MB,
        disk_bytes: s.diskBytes ?? null,
        receive_bytes_per_second: s.net?.rxBps ?? null, transmit_bytes_per_second: s.net?.txBps ?? null,
        drives: (s.space || []).map((d) => ({ mount: d.mount, free_bytes: d.freeBytes, total_bytes: d.totalBytes })),
      };
    }),
  };
}

const HELP = {
  up: 'The runner on the Mac answers', host_cpu_percent: "The Mac's CPU use", host_memory_used_bytes: "The Mac's used memory",
  host_memory_total_bytes: "The Mac's memory", host_disk_free_bytes: 'Free space on the drive with the machines',
  vm_running: 'The VM is on', vm_cpu_percent: "CPU use, as a share of the VM's own CPUs", vm_memory_used_bytes: 'Memory used, as the VM itself reports it',
  vm_memory_total_bytes: "The VM's memory", vm_disk_bytes: "What the VM's disks take on the Mac",
  vm_receive_bytes_per_second: 'Network traffic to the VM', vm_transmit_bytes_per_second: 'Network traffic from the VM',
  vm_drive_free_bytes: 'Free space on a drive inside the VM', vm_drive_total_bytes: 'Size of a drive inside the VM',
};

export function prometheus(m) {
  const rows = {};
  const put = (name, value, l = {}) => { if (value != null) (rows[name] ||= []).push(`stackmini_${name}${labels(l)} ${Number(value)}`); };
  put('up', m ? 1 : 0);
  for (const [k, v] of Object.entries(m?.host || {})) put(`host_${k}`, v);
  for (const { id, name, running, drives, ...rest } of m?.vms || []) {
    const who = { id, name };
    put('vm_running', running ? 1 : 0, who);
    for (const [k, v] of Object.entries(rest)) put(`vm_${k}`, v, who);
    for (const d of drives) {
      put('vm_drive_free_bytes', d.free_bytes, { ...who, mount: d.mount });
      put('vm_drive_total_bytes', d.total_bytes, { ...who, mount: d.mount });
    }
  }
  return Object.entries(rows).map(([name, list]) => `# HELP stackmini_${name} ${HELP[name]}\n# TYPE stackmini_${name} gauge\n${list.join('\n')}\n`).join('');
}

export const metricsRoutes = express.Router();
metricsRoutes.get('/api/metrics', wrap(async (req, res) => {
  const format = req.query.format ?? 'prometheus';
  if (!['prometheus', 'json'].includes(format)) throw bad('format must be prometheus or json');
  const vms = db.vms.filter((v) => !v.pending && !v.template);
  let m = null;
  try {
    const [stats, info] = await Promise.all([
      runner('GET', `/api/stats?ids=${vms.map((v) => `${v.engine}:${v.id}`).join(',')}`), runner('GET', '/api/info')]);
    m = collect(vms, stats, info);
  } catch (e) {
    if (format === 'json') throw e;
  }
  if (format === 'json') return res.json(m);
  res.type('text/plain; version=0.0.4; charset=utf-8').send(prometheus(m));
}));
