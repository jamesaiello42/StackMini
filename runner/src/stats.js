// Lightweight CPU/memory sampling with `ps` (works on macOS and Linux).
import os from 'node:os';
import fs from 'node:fs';
import { run } from './util.js';

// The page and the usage history both ask. So close to the last measurement that one is given again:
// over a few milliseconds a CPU seems to do nothing at all, or far more than it can.
const MEASURE_MS = 1000;
const last = new Map(); // pid -> { cpuSec, at, cpuPct }
let lastHost = null; // { idle, all, at, cpuPct }

/** "1-02:03:04", "02:03:04", "03:04.56" -> seconds */
export function parseCpuTime(s) {
  let days = 0;
  let t = String(s).trim().replace(',', '.'); // ps writes 03,04 in some languages
  if (t.includes('-')) {
    const [d, rest] = t.split('-');
    days = parseInt(d, 10) || 0;
    t = rest;
  }
  const parts = t.split(':').map(Number);
  let sec = 0;
  for (const part of parts) sec = sec * 60 + (part || 0);
  return days * 86400 + sec;
}

export async function processStats(pids) {
  const list = pids.filter(Boolean);
  const out = {};
  if (!list.length) return out;
  const rows = [];
  if (fs.existsSync('/proc/self/stat')) {
    // Linux: /proc has tick resolution (ps only reports whole seconds there)
    for (const pid of list) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        rows.push({ pid, cpuSec: (Number(f[11]) + Number(f[12])) / 100, rssKB: (Number(f[21]) * 4096) / 1024 });
      } catch {}
    }
  } else {
    let stdout = '';
    try {
      ({ stdout } = await run('ps', ['-o', 'pid=,time=,rss=', '-p', list.join(',')]));
    } catch (e) {
      stdout = e.stdout || '';
    }
    for (const line of stdout.trim().split('\n')) {
      const [pidS, time, rss] = line.trim().split(/\s+/);
      const pid = parseInt(pidS, 10);
      if (pid) rows.push({ pid, cpuSec: parseCpuTime(time), rssKB: parseInt(rss, 10) || 0 });
    }
  }
  const now = performance.now(); // not the time of day: that can be set back
  for (const { pid, cpuSec, rssKB } of rows) {
    const prev = last.get(pid);
    let cpuPct = prev ? prev.cpuPct : null;
    if (!prev || now - prev.at >= MEASURE_MS) {
      if (prev) cpuPct = Math.round(Math.max(0, ((cpuSec - prev.cpuSec) / ((now - prev.at) / 1000)) * 100) * 10) / 10;
      last.set(pid, { cpuSec, at: now, cpuPct });
    }
    out[pid] = { cpuPct, rssMB: Math.round(rssKB / 1024) };
  }
  return out;
}

// ---------- memory, counted like Activity Monitor ----------
// os.freemem() on macOS is only the "free" pages, so a Mac whose memory is mostly file cache
// looks full. Activity Monitor's "Memory Used" is app memory (anonymous pages that can't be
// purged) + wired + compressed; cached files can be given back at any time.
const MB = 1048576;

/** `vm_stat` output -> { usedMB, cachedMB, appMB, wiredMB, compressedMB } */
export function parseVmStat(text) {
  const pageSize = Number(String(text).match(/page size of (\d+) bytes/)?.[1] || 4096);
  const n = (label) => Number(String(text).match(new RegExp(`^${label}:\\s+(\\d+)`, 'm'))?.[1] || 0);
  const mb = (pages) => Math.round((pages * pageSize) / MB);
  const app = Math.max(0, n('Anonymous pages') - n('Pages purgeable'));
  const wired = n('Pages wired down');
  const compressed = n('Pages occupied by compressor');
  return {
    appMB: mb(app), wiredMB: mb(wired), compressedMB: mb(compressed),
    usedMB: mb(app + wired + compressed),
    cachedMB: mb(n('File-backed pages') + n('Pages purgeable')),
  };
}

/** /proc/meminfo -> the same shape (Linux hosts) */
export function parseMeminfo(text) {
  const kb = (k) => Number(String(text).match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] || 0);
  const total = kb('MemTotal');
  const avail = kb('MemAvailable') || kb('MemFree') + kb('Cached') + kb('Buffers');
  return { usedMB: Math.round((total - avail) / 1024), cachedMB: Math.round((kb('Cached') + kb('Buffers')) / 1024) };
}

const PRESSURE = { 1: 'normal', 2: 'warning', 4: 'critical' };
let mem = null;

/** Sample memory now (vm_stat + the kernel's pressure level on macOS, /proc/meminfo on Linux). */
export async function refreshMemory() {
  try {
    if (process.platform === 'darwin') {
      const [{ stdout }, lvl] = await Promise.all([
        run('vm_stat', []),
        run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']).then((r) => r.stdout.trim(), () => ''),
      ]);
      mem = { ...parseVmStat(stdout), pressure: PRESSURE[lvl] || null };
    } else if (fs.existsSync('/proc/meminfo')) {
      mem = { ...parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8')), pressure: null };
    }
  } catch { /* keep the last sample */ }
  return memory();
}

/** The last memory sample: total, used, available (= total - used), cached, pressure. */
export function memory() {
  const total = Math.round(os.totalmem() / MB);
  const used = mem ? Math.min(total, mem.usedMB) : total - Math.round(os.freemem() / MB);
  return { memoryMB: total, usedMemoryMB: used, freeMemoryMB: total - used, cachedMemoryMB: mem?.cachedMB ?? null, memoryPressure: mem?.pressure ?? null };
}

export function hostStats() {
  const cpus = os.cpus();
  const tot = cpus.reduce((a, c) => {
    const t = c.times;
    a.idle += t.idle;
    a.all += t.user + t.nice + t.sys + t.idle + t.irq;
    return a;
  }, { idle: 0, all: 0 });
  const now = performance.now(); // not the time of day: that can be set back
  let cpuPct = lastHost ? lastHost.cpuPct : null;
  if (!lastHost || now - lastHost.at >= MEASURE_MS) {
    if (lastHost && tot.all > lastHost.all) cpuPct = Math.round((1 - (tot.idle - lastHost.idle) / (tot.all - lastHost.all)) * 1000) / 10;
    lastHost = { ...tot, at: now, cpuPct };
  }
  return {
    cpuPct,
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    ...memory(),
    uptimeSec: Math.round(os.uptime()),
  };
}
