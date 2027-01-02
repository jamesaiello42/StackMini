// QEMU guest agent (qemu-ga) client: copy files into and out of a running VM, list its
// folders, and run small helper commands (mount a shared folder, find the user's home).
//
// The agent listens on a virtio-serial port that QEMU exposes as a unix socket (qga.sock).
// That socket takes one client at a time, so every use goes through withAgent(), which
// queues callers per VM.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { err } from './util.js';

const CHUNK = 1 << 20; // 1 MiB per guest-file-read/write

// What a guest sends is held until it's a whole line. A command's output comes in one line of up to
// 2 x 16 MB as base64; a guest that sends far more than that, or never ends its line, is cut off.
const MAX_HELD = 64 * 1024 ** 2;
const MAX_LINES = 10_000;

const NO_AGENT = 'The guest agent is not answering. Install it in the VM: Windows: virtio-win guest tools; Linux: the qemu-guest-agent package';

const locks = new Map();

/** Is something using this VM's agent (or waiting for it)? */
export const agentBusy = (sock) => locks.has(sock);

/** Run fn(agent) with exclusive access to the VM's guest agent. */
export async function withAgent(sock, fn, { syncTimeout = 3000 } = {}) {
  const prev = locks.get(sock) || Promise.resolve();
  let release;
  const mine = new Promise((r) => (release = r));
  const chain = prev.then(() => mine);
  locks.set(sock, chain);
  await prev;
  try {
    if (!fs.existsSync(sock)) throw err(409, 'The VM is not running');
    const agent = await Agent.connect(sock, syncTimeout);
    try {
      return await fn(agent);
    } finally {
      agent.close();
    }
  } finally {
    release();
    if (locks.get(sock) === chain) locks.delete(sock);
  }
}

class Agent {
  static connect(sock, syncTimeout) {
    return new Promise((resolve, reject) => {
      const s = net.connect(sock);
      s.once('error', (e) => reject(err(503, `${NO_AGENT} (${e.code || 'no connection'})`)));
      s.once('connect', async () => {
        const a = new Agent(s);
        try {
          await a.sync(syncTimeout);
          resolve(a);
        } catch (e) {
          a.close();
          reject(e);
        }
      });
    });
  }

  constructor(sock) {
    this.sock = sock;
    this.buf = '';
    this.lines = [];
    this.held = 0; // characters in lines
    this.waiter = null;
    this.closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      if (this.closed) return;
      this.buf += d;
      if (d.includes('\n')) {
        const parts = this.buf.split('\n');
        this.buf = parts.pop();
        for (const part of parts) {
          const line = part.replace(/^[\xff\s]+/, '').trim();
          if (!line) continue;
          this.lines.push(line);
          this.held += line.length;
        }
      }
      if (this.buf.length + this.held > MAX_HELD || this.lines.length > MAX_LINES) {
        this.closed = true;
        this.buf = '';
        this.lines = [];
        sock.destroy();
      }
      this.wake();
    });
    sock.on('close', () => { this.closed = true; this.wake(); });
    sock.on('error', () => {});
  }

  wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async nextLine(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!this.lines.length) {
      if (this.closed) throw err(503, 'guest agent disconnected');
      const left = deadline - Date.now();
      if (left <= 0) throw err(504, 'guest agent timed out');
      await new Promise((r) => {
        const t = setTimeout(r, left);
        this.waiter = () => { clearTimeout(t); r(); };
      });
    }
    const line = this.lines.shift();
    this.held -= line.length;
    return line;
  }

  /** Discard anything left over from an earlier client, then confirm the agent answers. */
  async sync(timeoutMs) {
    const id = Math.floor(Math.random() * 2 ** 31);
    this.sock.write(JSON.stringify({ execute: 'guest-sync', arguments: { id } }) + '\n');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (Date.now() >= deadline) throw err(503, NO_AGENT); // it keeps talking, but never answers
      let line;
      try {
        line = await this.nextLine(Math.max(1, deadline - Date.now()));
      } catch {
        throw err(503, NO_AGENT);
      }
      try {
        if (JSON.parse(line).return === id) return;
      } catch {}
    }
  }

  async cmd(execute, args, timeoutMs = 15000) {
    this.sock.write(JSON.stringify(args ? { execute, arguments: args } : { execute }) + '\n');
    let line;
    try {
      line = await this.nextLine(timeoutMs);
    } catch (e) {
      this.closed = true; // its answer may still come, and the next command would take it for its own
      throw e;
    }
    const res = JSON.parse(line);
    if (res.error) {
      const d = res.error.desc || res.error.class || 'error';
      throw err(/disabled|not found|unsupported/i.test(d) ? 501 : 500, `guest agent: ${d}`);
    }
    return res.return;
  }

  close() {
    this.sock.destroy();
  }
}

// ---------- helpers built on the agent ----------

/** A start for shell scripts: on some systems (NixOS) the agent's own PATH lacks most programs, mount and awk among them. */
export const FULL_PATH = 'export PATH="$PATH:/run/wrappers/bin:/run/current-system/sw/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; ';

/** Run a program in the guest and wait for it (as the agent's user: root / SYSTEM). */
export async function exec(a, file, args = [], { timeoutMs = 20000 } = {}) {
  if (file === '/bin/sh' && args[0] === '-c') args = ['-c', FULL_PATH + args[1], ...args.slice(2)];
  const { pid } = await a.cmd('guest-exec', { path: file, arg: args, 'capture-output': true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await a.cmd('guest-exec-status', { pid });
    if (st.exited) {
      const dec = (b) => (b ? Buffer.from(b, 'base64').toString('utf8') : '');
      return { code: st.exitcode ?? (st.signal ? 128 + st.signal : -1), out: dec(st['out-data']), err: dec(st['err-data']) };
    }
    if (Date.now() > deadline) throw err(504, `${file} took too long in the guest`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

/**
 * PowerShell with the given script. Values are passed base64-encoded inside the script
 * (never spliced in as text), so paths with quotes or spaces can't break out.
 */
export async function powershell(a, script, opts) {
  const full = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`;
  const encoded = Buffer.from(full, 'utf16le').toString('base64');
  const r = await exec(a, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], opts);
  return { ...r, err: plainErrors(r.err) };
}
/** With -EncodedCommand, PowerShell writes its errors as XML ("#< CLIXML"): the text in it, for people to read. */
export function plainErrors(err) {
  const s = String(err || '');
  if (!/^\s*#< CLIXML/.test(s)) return s;
  const chars = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return [...s.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1]).join('')
    .replace(/&(lt|gt|quot|apos|amp);/g, (_, n) => chars[n])
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\u001b\[[\d;]*m/g, '');
}
export const psString = (value) => `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(value)}')))`;

/** Linux: sh -c script, with values as positional arguments ($1, $2, …) */
const sh = (a, script, values = [], opts) => exec(a, '/bin/sh', ['-c', script, 'sh', ...values.map(String)], opts);

/**
 * Ask a Linux guest to write its unsaved file data to disk, so a live backup has the files saved
 * just before it. Best effort: false when there's no agent, it's Windows, or it takes too long.
 */
export async function flushDisks(sock, { timeoutMs = 30000 } = {}) {
  try {
    return await withAgent(sock, async (a) => {
      if (isWindows(await a.cmd('guest-get-osinfo'))) return false;
      return (await sh(a, 'sync', [], { timeoutMs })).code === 0;
    });
  } catch {
    return false;
  }
}

export function isWindows(osinfo) {
  return osinfo?.id === 'mswindows' || /windows/i.test(osinfo?.['kernel-name'] || '');
}

/** Windows 11 still calls itself "Windows 10" in the registry the agent reads; its build number tells them apart. */
export function windowsName(osinfo) {
  const name = osinfo?.['pretty-name'] || osinfo?.name || null;
  const build = parseInt(osinfo?.['kernel-release'], 10);
  return name && build >= 22000 ? name.replace(/\bWindows 10\b/, 'Windows 11') : name;
}

/** What the guest is, who uses it, and where dropped files should go. */
export async function guestInfo(a) {
  const osinfo = await a.cmd('guest-get-osinfo').catch(() => ({}));
  const users = await a.cmd('guest-get-users').catch(() => []);
  const win = isWindows(osinfo);
  const info = {
    agent: true,
    os: win ? 'windows' : 'linux',
    osName: win ? windowsName(osinfo) : osinfo['pretty-name'] || osinfo.name || null,
    user: null,
    downloads: null,
    canExec: true,
  };
  if (win) {
    const u = users.find((x) => x.user && !/^(system|administrator)$/i.test(x.user)) || users[0];
    info.user = u?.user || null;
    info.downloads = info.user ? `C:\\Users\\${info.user}\\Downloads` : 'C:\\Users\\Public\\Downloads';
    return info;
  }
  const logged = users.find((x) => x.user && x.user !== 'root')?.user || '';
  try {
    // logged-in user, else the first regular account (e.g. the Quick Create user); then their Downloads or home
    const r = await sh(a, `u="$1"
[ -n "$u" ] || u=$(getent passwd | awk -F: '$3>=1000 && $3<65534 {print $1; exit}')
h=$(getent passwd "$u" | cut -d: -f6)
[ -n "$h" ] || h=/root
[ -d "$h/Downloads" ] && h="$h/Downloads"
printf '%s\\n%s\\n' "$u" "$h"`, [logged]);
    const [u, h] = r.out.split('\n');
    info.user = u || null;
    info.downloads = h || '/tmp';
  } catch (e) {
    // guest-exec is blocked by some distributions' agent policy (e.g. Fedora/RHEL)
    info.canExec = false;
    info.user = logged || null;
    info.downloads = logged ? `/home/${logged}` : '/tmp';
  }
  return info;
}

const joinGuest = (win, dir, name) => (win ? `${dir.replace(/[\\/]+$/, '')}\\${name}` : `${dir.replace(/\/+$/, '')}/${name}`);

const MAX_NAME = 240; // bytes: Linux allows 255, and " (1)" can still be added
/** The name cut to what fits, with its ending: a cut-off .pdf doesn't open any more. */
export function shortName(n, max = MAX_NAME) {
  if (Buffer.byteLength(n) <= max) return n;
  const ext = /\.[^. ]{1,16}$/.exec(n)?.[0] || '';
  const room = max - Buffer.byteLength(ext);
  let out = '';
  let size = 0;
  for (const ch of n.slice(0, n.length - ext.length)) { // whole characters
    size += Buffer.byteLength(ch);
    if (size > room) break;
    out += ch;
  }
  return out.replace(/[. ]+$/, '') + ext;
}

/** A file name that's valid on Windows and Linux. */
export function safeName(name) {
  let n = String(name || '').normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  n = shortName(n);
  if (!n || /^\.+$/.test(n)) n = 'file';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`;
  return n;
}

function checkGuestPath(p, win) {
  if (typeof p !== 'string' || !p || p.length > 1024 || /[\u0000-\u001f]/.test(p)) throw err(400, 'invalid path');
  if (win ? !/^[a-zA-Z]:[\\/]/.test(p) && !p.startsWith('\\\\') : !p.startsWith('/')) throw err(400, 'use an absolute path');
}

/**
 * Lists the folder $1 as "type, size, changed, name" lines; a link to a file has the type lf. The find of Alpine and other small systems
 * (BusyBox) has no -printf: there each file is asked about by itself.
 */
export const LIST_SCRIPT = `[ -d "$1" ] || { echo "No such folder: $1" >&2; exit 1; }
[ -r "$1" ] && cd "$1" || { echo "Can't open $1" >&2; exit 1; }
if find . -maxdepth 0 -printf "" 2>/dev/null; then
  find . -mindepth 1 -maxdepth 1 -printf "%y%Y\\t%s\\t%T@\\t%f\\n" | head -n 2000
else
  for f in * .[!.]* ..?*; do
    if [ -L "$f" ]; then t=l; [ ! -f "$f" ] || t=lf; elif [ -d "$f" ]; then t=d; elif [ -e "$f" ]; then t=f; else continue; fi
    s=$(stat -c '%s %Y' "./$f" 2>/dev/null)
    printf '%s\\t%s\\t%s\\t%s\\n' "$t" "\${s% *}" "\${s#* }" "$f"
  done | head -n 2000
fi`;

/** List a folder in the guest: [{ name, type: 'dir'|'file'|'link', size, mtime }] */
export async function list(a, info, dir) {
  const win = info.os === 'windows';
  checkGuestPath(dir, win);
  let r;
  if (win) {
    r = await powershell(a, `$d = ${psString(dir)}
try { Get-ChildItem -Force -LiteralPath $d -ErrorAction Stop | Select-Object -First 2000 | ForEach-Object {
  $t = if ($_.PSIsContainer) { 'd' } else { 'f' }
  $s = if ($_.PSIsContainer) { 0 } else { $_.Length }
  "$t\`t$s\`t$([int64]([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds())\`t$($_.Name)"
} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`);
  } else {
    r = await sh(a, LIST_SCRIPT, [dir]);
  }
  if (r.code !== 0) throw err(404, (r.err || r.out).trim().split('\n').pop() || `Can't open ${dir}`);
  const entries = r.out.split('\n').filter(Boolean).map((line) => {
    const [t, size, mtime, ...rest] = line.replace(/\r$/, '').split('\t');
    return { name: rest.join('\t'), type: t[0] === 'd' ? 'dir' : t[0] === 'l' ? 'link' : 'file', ...(t === 'lf' ? { toFile: true } : {}), size: Number(size) || 0, mtime: Math.round(Number(mtime) || 0) };
  });
  entries.sort((x, y) => (y.type === 'dir') - (x.type === 'dir') || x.name.localeCompare(y.name));
  return { dir, sep: win ? '\\' : '/', entries };
}

// the group by its number: in "user:", Ubuntu 26.04's own chown leaves the group as it was
export const OWN_SCRIPT = 'chmod 644 "$1"; [ -z "$2" ] || chown "$2:$(id -g "$2")" "$1"';

/** Copy a stream of bytes into a new file in the guest. Never overwrites: picks "name (1).ext" etc. */
export async function writeFile(a, info, dir, name, stream) {
  const win = info.os === 'windows';
  checkGuestPath(dir, win);
  const clean = safeName(name);
  const ext = path.extname(clean);
  const base = clean.slice(0, clean.length - ext.length) || clean;
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    const candidate = joinGuest(win, dir, i ? `${base} (${i})${ext}` : clean);
    try {
      const h = await a.cmd('guest-file-open', { path: candidate, mode: 'rb' });
      await a.cmd('guest-file-close', { handle: h });
    } catch {
      target = candidate; // doesn't exist (or can't be read): use it
    }
  }
  if (!target) throw err(409, 'too many files with that name');
  let handle;
  try {
    handle = await a.cmd('guest-file-open', { path: target, mode: 'wb' });
  } catch (e) {
    throw err(e.status === 501 ? 501 : 400, `Can't create ${target}: ${e.message.replace(/^guest agent: /, '')}`);
  }
  let bytes = 0;
  try {
    let pending = [];
    let size = 0;
    const flush = async () => {
      if (!size) return;
      const buf = Buffer.concat(pending, size);
      pending = [];
      size = 0;
      const r = await a.cmd('guest-file-write', { handle, 'buf-b64': buf.toString('base64') }, 60000);
      if (r.count !== buf.length) throw err(500, 'short write in the guest (disk full?)');
      bytes += buf.length;
    };
    for await (const chunk of stream) {
      pending.push(chunk);
      size += chunk.length;
      if (size >= CHUNK) await flush();
    }
    await flush();
    const open = handle;
    handle = null;
    // the end of the file can still be in the agent's memory: a full disk is only told here
    await a.cmd('guest-file-close', { handle: open }, 60000).catch((e) => { throw err(500, `The file couldn't be written to the end in the VM (is its disk full?): ${e.message.replace(/^guest agent: /, '')}`); });
  } catch (e) {
    // cancelled, or the disk is full: half a file under this name would look like the whole one
    if (handle !== null) await a.cmd('guest-file-close', { handle }).catch(() => {});
    if (info.canExec && ![503, 504].includes(e.status)) { // else the agent doesn't answer
      await (win ? powershell(a, `Remove-Item -Force -LiteralPath ${psString(target)}`) : sh(a, 'rm -f -- "$1"', [target])).catch(() => {});
    }
    throw e;
  }
  // Linux: the agent runs as root and lets everyone write to a file it makes; hand it to the user alone
  if (!win && info.canExec) await sh(a, OWN_SCRIPT, [target, info.user || '']).catch(() => {});
  return { path: target, bytes };
}

/** Read a guest file, yielding Buffers. */
export async function* readFile(a, info, file) {
  checkGuestPath(file, info.os === 'windows');
  let handle;
  try {
    handle = await a.cmd('guest-file-open', { path: file, mode: 'rb' });
  } catch (e) {
    throw err(e.status === 501 ? 501 : 404, `Can't open ${file}: ${e.message.replace(/^guest agent: /, '')}`);
  }
  try {
    for (;;) {
      const r = await a.cmd('guest-file-read', { handle, count: CHUNK }, 60000);
      if (r.count) yield Buffer.from(r['buf-b64'], 'base64');
      if (r.eof || !r.count) break;
    }
  } finally {
    await a.cmd('guest-file-close', { handle }).catch(() => {});
  }
}

/**
 * Mounts share $1 at $2 with options $3, for user $4; $5: ro or rw. One that is mounted already stays
 * where it is, unless "Read-only" was switched since: then it's mounted again, and at every boot, that way.
 */
export const MOUNT_SCRIPT = `set -e
mode='{ print ($4 ~ /(^|,)ro(,|$)/) ? "ro" : "rw"; exit }'
target=$(awk -v t="$1" '$1==t && $3=="9p" {print $2; exit}' /proc/mounts | sed 's/\\\\040/ /g')
if [ -n "$target" ] && [ "$(awk -v t="$1" '$1==t && $3=="9p" '"$mode" /proc/mounts)" != "$5" ]; then
  umount "$target" 2>/dev/null || { echo "A program in the VM is using $target. Close it (or leave that folder in the terminal), then try again." >&2; exit 1; }
  set -- "$1" "$target" "$3" "$4" "$5"
  target=
fi
if [ -z "$target" ]; then
  target="$2"
  mkdir -p "$target"
  mount -t 9p -o "$3" "$1" "$target"
  # remember it for every boot (nofail: boot normally even if the share is removed later)
  boot=$(awk -v t="$1" '$1==t '"$mode" /etc/fstab 2>/dev/null || true)
  # some systems keep this file to themselves (NixOS): then it's mounted for now only
  if [ -n "$boot" ] && [ "$boot" != "$5" ]; then sed -i "/^$1[[:space:]]/d" /etc/fstab 2>/dev/null || true; boot=; fi
  [ -n "$boot" ] || (printf '%s %s 9p %s,nofail 0 0\\n' "$1" "$(printf '%s' "$target" | sed 's/ /\\\\040/g')" "$3" >> /etc/fstab) 2>/dev/null || echo 'this time only' >&2
fi
# with mapped-xattr, ownership lives in the guest: let the user write to the share's top folder
if [ -n "$4" ] && [ "$5" != ro ]; then chown "$4:$(id -g "$4")" "$target" 2>/dev/null || true; fi
printf '%s' "$target"`;

/** Linux guests: mount a 9p shared folder now and at every boot. */
export async function mountShare(a, info, { tag, mountpoint, readonly }) {
  if (info.os === 'windows') throw err(400, 'Windows has no driver for this kind of shared folder. See the shared folders help.');
  if (!/^[\w-]{1,31}$/.test(tag || '')) throw err(400, 'invalid share tag');
  if (!/^\/[\w.\-/ ]{1,200}$/.test(mountpoint || '') || mountpoint.split('/').includes('..')) throw err(400, 'invalid mount point');
  const opts = `trans=virtio,version=9p2000.L,msize=524288${readonly ? ',ro' : ''}`;
  const r = await sh(a, MOUNT_SCRIPT, [tag, mountpoint, opts, info.user || '', readonly ? 'ro' : 'rw']);
  if (r.code !== 0) throw err(500, (r.err || r.out).trim() || 'mount failed');
  const where = r.out.trim() || mountpoint;
  return { ok: true, mountpoint: where, already: where !== mountpoint, ...(/^this time only$/m.test(r.err) ? { onlyNow: true } : {}) };
}
