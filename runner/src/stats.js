// Lightweight CPU/memory sampling with `ps` (works on macOS and Linux).
import os from 'node:os';
import fs from 'node:fs';
import { run } from './util.js';

const last = new Map(); // pid -> { cpuSec, at }
let lastHost = null;

/** "1-02:03:04", "02:03:04", "03:04.56" -> seconds */
export function parseCpuTime(s) {
  let days = 0;
  let t = String(s).trim();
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
  const now = Date.now();
  for (const { pid, cpuSec, rssKB } of rows) {
    const prev = last.get(pid);
    const cpuPct = prev && now > prev.at ? Math.max(0, ((cpuSec - prev.cpuSec) / ((now - prev.at) / 1000)) * 100) : null;
    last.set(pid, { cpuSec, at: now });
    out[pid] = { cpuPct: cpuPct == null ? null : Math.round(cpuPct * 10) / 10, rssMB: Math.round(rssKB / 1024) };
  }
  return out;
}

export function hostStats() {
  const cpus = os.cpus();
  const tot = cpus.reduce((a, c) => {
    const t = c.times;
    a.idle += t.idle;
    a.all += t.user + t.nice + t.sys + t.idle + t.irq;
    return a;
  }, { idle: 0, all: 0 });
  let cpuPct = null;
  if (lastHost && tot.all > lastHost.all) cpuPct = Math.round((1 - (tot.idle - lastHost.idle) / (tot.all - lastHost.all)) * 1000) / 10;
  lastHost = tot;
  return {
    cpuPct,
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    memoryMB: Math.round(os.totalmem() / 1048576),
    freeMemoryMB: Math.round(os.freemem() / 1048576),
    uptimeSec: Math.round(os.uptime()),
  };
}
