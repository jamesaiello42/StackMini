// Time-limited share links: let someone use one VM's console without logging in.
// A link carries a random token; only its SHA-256 hash is stored (shares.json), so a copy of
// the data folder can't be turned back into working links. Every request and every open
// console checks the share again: expired, used-up or revoked links stop working at once.
// A link also has a short code to type in a browser (/s/k7mp-4xqd). It only opens the link: each
// browser that types it gets a long token of its own, and nothing else accepts the code.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { writeWhole } from './whole-file.js';

const PERMS = ['view', 'use', 'power']; // look only · use the console · also start/stop/restart
const MAX_MINUTES = 30 * 24 * 60;

const MAX_VISITS = 1000; // the most opens a link can be limited to

const CODE_LETTERS = '23456789abcdefghjkmnpqrstuvwxyz'; // none that look alike: no 0/o, 1/i/l
const CODE_LENGTH = 8; // 31^8 = 850 billion codes, and share-links.js limits how many can be tried
const MAX_TYPED = 1000; // the most tokens kept for browsers that typed the code

const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
// a code is short enough to be guessed from a plain hash in a copy of the data folder, so its hash is a slow one
const CODE_SALT = 'stackmini share code';
const slowHash = promisify(crypto.scrypt);

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

export class ShareStore {
  constructor(file, { now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    try { this.list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { this.list = []; }
  }

  save() { writeWhole(this.file, JSON.stringify(this.list, null, 2), { mode: 0o600 }); }

  /** New link for a VM. Returns the token once; it is never stored. */
  create(vmId, { minutes, maxOpens = null, perm = 'use', label = '', files = false } = {}) {
    minutes = Number(minutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_MINUTES) throw new Error(`Duration must be 1 minute to ${MAX_MINUTES / 1440} days`);
    if (!PERMS.includes(perm)) throw new Error('Unknown permission');
    if (maxOpens != null && maxOpens !== '') {
      maxOpens = Number(maxOpens);
      if (!Number.isInteger(maxOpens) || maxOpens < 1 || maxOpens > 1000) throw new Error('Max opens must be 1 to 1000');
    } else maxOpens = null;
    label = String(label || '').trim().slice(0, 60);
    files = files === true;
    if (files && perm === 'view') throw new Error('A view-only link can\'t copy files');
    const token = crypto.randomBytes(32).toString('base64url');
    const code = newCode();
    const share = {
      id: crypto.randomBytes(6).toString('hex'),
      hash: hash(token), codeHash: crypto.scryptSync(code, CODE_SALT, 32).toString('hex'), vmId, perm, label, maxOpens, files, opens: 0,
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + Math.round(minutes * 60_000)).toISOString(),
      revokedAt: null,
    };
    this.list.push(share);
    this.save();
    return { token, code: `${code.slice(0, 4)}-${code.slice(4)}`, share: this.public(share) };
  }

  /** Why a share can't be used now, or null if it can. */
  problem(s) {
    if (!s) return 'This link is not valid.';
    if (s.revokedAt) return 'This link was turned off.';
    if (Date.parse(s.expiresAt) <= this.now()) return 'This link has expired.';
    return null;
  }

  find(token) {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
    const h = hash(token);
    const same = (x) => x.length === h.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(h));
    return this.list.find((s) => same(s.hash) || (s.typed || []).some(same)) || null;
  }

  /** The share with this short code, typed with or without the dash and in any case. */
  async findCode(typed) {
    const code = String(typed).toLowerCase().replace(/[\s-]/g, '');
    if (code.length !== CODE_LENGTH || [...code].some((c) => !CODE_LETTERS.includes(c))) return null;
    const h = await slowHash(code, CODE_SALT, 32);
    return this.list.find((s) => s.codeHash && crypto.timingSafeEqual(Buffer.from(s.codeHash, 'hex'), h)) || null;
  }

  /** A new token for a browser that typed the code, because the link's first token isn't kept. */
  addToken(s) {
    const token = crypto.randomBytes(32).toString('base64url');
    s.typed = [...(s.typed || []), hash(token)].slice(-MAX_TYPED);
    this.save();
    return token;
  }

  /** A share that may be used right now, or { error }. `open` counts one more open against maxOpens. */
  check(token, { open = false } = {}) {
    const s = this.find(token);
    const why = this.problem(s);
    if (why) return { error: why, share: s };
    if (open) {
      if (s.maxOpens != null && s.opens >= s.maxOpens) return { error: 'This link has been used as many times as allowed.', share: s };
      s.opens += 1;
      this.save();
    }
    return { share: s };
  }

  /** Remembers a browser that opened the link, so that it still can use it after StackMini restarted. */
  addVisit(s, visit) {
    s.visits = [...(s.visits || []), hash(visit)].slice(-MAX_VISITS);
    this.save();
  }

  hasVisit(s, visit) { return !!visit && (s.visits || []).includes(hash(visit)); }

  revoke(id) {
    const s = this.list.find((x) => x.id === id);
    if (!s || s.revokedAt) return null;
    s.revokedAt = new Date(this.now()).toISOString();
    this.save();
    return s;
  }

  /** Shares that just stopped working by time, not yet reported (each reported once). */
  newlyExpired() {
    const out = this.list.filter((s) => !s.revokedAt && !s.expiredLogged && Date.parse(s.expiresAt) <= this.now());
    if (out.length) { out.forEach((s) => { s.expiredLogged = true; }); this.save(); }
    return out;
  }

  /** Drop links that ended more than a day ago. */
  prune() {
    const cut = this.now() - 24 * 3600_000;
    const keep = this.list.filter((s) => Math.min(Date.parse(s.expiresAt), s.revokedAt ? Date.parse(s.revokedAt) : Infinity) > cut);
    if (keep.length !== this.list.length) { this.list = keep; this.save(); }
  }

  active(vmId) {
    return this.list.filter((s) => (!vmId || s.vmId === vmId) && !this.problem(s)).map((s) => this.public(s));
  }

  public(s) {
    const { hash: _h, codeHash: _c, typed: _t, expiredLogged: _e, visits: _v, ...rest } = s;
    return rest;
  }
}

const MAX_CLIPBOARD = 4 * 1024 ** 2;

/**
 * Filters what a share guest's browser sends to the VM's VNC server. With `viewOnly`, key presses,
 * mouse and clipboard never reach the VM, whatever the page does. Messages it can't parse end the
 * connection, so nothing slips through.
 */
export class RfbInputFilter {
  constructor({ viewOnly, dropResize = () => false }) {
    this.viewOnly = viewOnly;
    this.dropResize = dropResize; // another console sets the VM's size
    this.store = Buffer.alloc(0); // room for the message that is coming in
    this.used = 0;
    this.want = 0; // its length, once that's known
    this.stage = 'version';
  }

  /** Feed bytes from the client; returns { pass: Buffer[] , error? }. */
  push(data) {
    const d = Buffer.from(data);
    if (this.used + d.length > this.store.length) {
      const bigger = Buffer.alloc(Math.max(this.used + d.length, this.want));
      this.store.copy(bigger, 0, 0, this.used);
      this.store = bigger;
    }
    d.copy(this.store, this.used);
    this.used += d.length;
    if (this.used < this.want) return { pass: [] };
    this.buf = this.store.subarray(0, this.used);
    const out = this.read();
    this.store = Buffer.from(this.buf);
    this.used = this.store.length;
    return out;
  }

  /** Takes the complete messages off the front of buf. */
  read() {
    const pass = [];
    for (;;) {
      const n = this.next();
      if (n === 'error') return { pass, error: this.error };
      if (n == null) return { pass };
      const msg = this.buf.subarray(0, n.len);
      this.buf = this.buf.subarray(n.len);
      if (!n.drop) pass.push(n.rewrite ? n.rewrite(msg) : Buffer.from(msg));
    }
  }

  fail(why) { this.error = why; return 'error'; }

  /** Length of the next complete message (and whether to drop it), or null if more bytes are needed. */
  next() {
    const b = this.buf;
    this.want = 0;
    const need = (len, drop = false) => { if (b.length >= len) return { len, drop }; this.want = len; return null; };
    switch (this.stage) {
      case 'version': { const r = need(12); if (r) this.stage = 'security'; return r; }
      case 'security': {
        if (b.length < 1) return null;
        if (b[0] === 1) this.stage = 'init';
        else if (b[0] === 2) this.stage = 'auth';
        else return this.fail(`unsupported VNC security type ${b[0]}`);
        return { len: 1, drop: false };
      }
      case 'auth': { const r = need(16); if (r) this.stage = 'init'; return r; }
      case 'init': { const r = need(1); if (r) this.stage = 'msg'; return r; }
      default: break;
    }
    if (!b.length) return null;
    const input = this.viewOnly;
    switch (b[0]) {
      case 0: return need(20); // SetPixelFormat
      case 2: { // SetEncodings; a view-only console doesn't ask for the VM's clipboard
        const r = b.length < 4 ? null : need(4 + b.readUInt16BE(2) * 4);
        if (r && input) r.rewrite = withoutClipboard;
        return r;
      }
      case 3: return need(10); // FramebufferUpdateRequest
      case 4: return need(8, input); // KeyEvent
      case 5: return need(6, input); // PointerEvent
      case 6: { // ClientCutText (negative = extended)
        if (b.length < 8) return null;
        const size = Math.abs(b.readInt32BE(4));
        return size > MAX_CLIPBOARD ? this.fail('clipboard text too long') : need(8 + size, input);
      }
      case 150: return need(10); // EnableContinuousUpdates
      case 248: return b.length < 9 ? null : need(9 + b[8]); // ClientFence
      case 250: return need(4, true); // XVP (shutdown/reboot): the page's power buttons ask StackMini, which checks the link
      case 251: return b.length < 8 ? null : need(8 + b[6] * 16, input || this.dropResize()); // SetDesktopSize
      case 255: { // QEMU extensions
        if (b.length < 2) return null;
        if (b[1] === 0) return need(12, input); // extended key event
        if (b[1] === 1) { // audio
          if (b.length < 4) return null;
          const op = b.readUInt16BE(2);
          if (op === 0 || op === 1) return need(4);
          if (op === 2) return need(10);
        }
        return this.fail(`unknown QEMU VNC message ${b[1]}`);
      }
      default: return this.fail(`unknown VNC message ${b[0]}`);
    }
  }
}

// The extended-clipboard pseudo-encoding: QEMU only sends the VM's clipboard to clients that ask for it.
const CLIPBOARD_EXT = 0xc0a1e5ce | 0;
function withoutClipboard(msg) {
  const keep = [];
  for (let i = 4; i < msg.length; i += 4) if (msg.readInt32BE(i) !== CLIPBOARD_EXT) keep.push(msg.subarray(i, i + 4));
  const head = Buffer.from(msg.subarray(0, 4));
  head.writeUInt16BE(keep.length, 2);
  return Buffer.concat([head, ...keep]);
}

/** Fixed-window request limiter per key (IP). */
export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) { Object.assign(this, { limit, windowMs, now, hits: new Map() }); }
  allow(key) {
    const t = this.now();
    const h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) { this.hits.set(key, { start: t, n: 1 }); return true; }
    h.n += 1;
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (t - v.start >= this.windowMs) this.hits.delete(k);
    return h.n <= this.limit;
  }
}
