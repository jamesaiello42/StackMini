// How much memory a running VM uses, as its own OS counts it (asked through the guest agent).
//
// The size `ps` gives for the QEMU process can't tell: on macOS the VM's memory is mapped both
// for the guest and for QEMU, and a page both have touched is counted twice, so a 16 GB VM can
// read 25 GB. Activity Monitor and `footprint` count the same way.
//
// Asking costs a command in the guest, so it happens in the background, now and then, and never
// while the agent is busy (a file copy, for example).
import { withAgent, agentBusy, isWindows, powershell } from './guestagent.js';

const EVERY_MS = { linux: 15_000, windows: 60_000 }; // Windows has to start PowerShell for it
const RETRY_MS = 60_000; // no agent (yet)
const KEEP_MS = 180_000; // an older answer isn't shown

export const WIN_MEMORY_SCRIPT = '$o = Get-CimInstance Win32_OperatingSystem; "$($o.TotalVisibleMemorySize) $($o.FreePhysicalMemory)"';

/** Total and available kB -> used MB, or null when they make no sense */
function usedMB(totalKB, availableKB) {
  if (!(totalKB > 0) || !(availableKB >= 0) || availableKB > totalKB) return null;
  return Math.round((totalKB - availableKB) / 1024);
}

/** /proc/meminfo -> used MB (file cache the guest can give back doesn't count) */
export function parseGuestMeminfo(text) {
  const kb = (k) => Number(String(text).match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? NaN);
  return usedMB(kb('MemTotal'), kb('MemAvailable'));
}

/** WIN_MEMORY_SCRIPT's output -> used MB */
export function parseWindowsMemory(text) {
  const m = String(text).trim().match(/^(\d+) (\d+)$/);
  return m ? usedMB(Number(m[1]), Number(m[2])) : null;
}

/** Ask the guest: { os, usedMB } */
export async function readGuestMemory(a) {
  if (isWindows(await a.cmd('guest-get-osinfo'))) {
    return { os: 'windows', usedMB: parseWindowsMemory((await powershell(a, WIN_MEMORY_SCRIPT)).out) };
  }
  const handle = await a.cmd('guest-file-open', { path: '/proc/meminfo', mode: 'r' });
  try {
    const r = await a.cmd('guest-file-read', { handle, count: 8192 });
    return { os: 'linux', usedMB: parseGuestMeminfo(Buffer.from(r['buf-b64'] || '', 'base64').toString('utf8')) };
  } finally {
    await a.cmd('guest-file-close', { handle }).catch(() => {});
  }
}

const samples = new Map(); // agent socket -> { pid, usedMB, at, nextAt, asking }

/** The last answer (MB), or null. Starts a new question in the background when one is due. */
export function guestMemory(sock, pid) {
  const now = Date.now();
  let s = samples.get(sock);
  if (!s || s.pid !== pid) samples.set(sock, s = { pid, usedMB: null, at: 0, nextAt: 0, asking: null }); // (re)started
  if (!s.asking && now >= s.nextAt && !agentBusy(sock)) {
    s.asking = withAgent(sock, readGuestMemory)
      .then((r) => {
        if (r.usedMB != null) Object.assign(s, { usedMB: r.usedMB, at: Date.now() });
        s.nextAt = Date.now() + (r.usedMB == null ? RETRY_MS : EVERY_MS[r.os]);
      }, () => { s.nextAt = Date.now() + RETRY_MS; })
      .finally(() => { s.asking = null; });
  }
  return s.usedMB != null && now - s.at < KEEP_MS ? s.usedMB : null;
}
