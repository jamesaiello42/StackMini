// "Sign in with a code": a new device shows a short code; a signed-in admin types it on their
// own device and approves it; the new device then gets an ordinary session.
//
// Codes: 8 characters from an alphabet without look-alikes (0/O, 1/I/L), shown as ABCD-EFGH.
// They last 5 minutes and work once. Only their SHA-256 is kept, never the code itself, and
// the waiting device polls with a separate random token (also kept only as a hash), so knowing
// a code lets you approve or deny it, nothing else.
import crypto from 'node:crypto';

export const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_TTL_MS = 5 * 60 * 1000;
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** "abcd efgh", "ABCD-EFGH" -> "ABCDEFGH", or null when it can't be a code. */
export function normalizeCode(input) {
  const c = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  return c.length === 8 && [...c].every((ch) => ALPHABET.includes(ch)) ? c : null;
}

export function newCode() {
  const bytes = crypto.randomBytes(8);
  // 256 isn't a multiple of 31: draw again for the top values so every character is equally likely
  let s = '';
  for (let i = 0; s.length < 8; i++) {
    const b = i < 8 ? bytes[i] : crypto.randomBytes(1)[0];
    if (b < 248) s += ALPHABET[b % ALPHABET.length];
  }
  return s;
}

/** A short "Safari on an iPhone" from a user agent (shown to the person approving). */
export function describeDevice(ua = '') {
  ua = String(ua);
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /iPhone/.test(ua) ? 'an iPhone' : /iPad/.test(ua) ? 'an iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'a Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'an unknown system';
  return `${browser} on ${os}`;
}

export class DeviceCodes {
  constructor({ now = () => Date.now(), onExpire = () => {} } = {}) {
    Object.assign(this, { now, onExpire, byCode: new Map(), byPoll: new Map() });
  }

  /** A new code for a waiting device. Returns { code: 'ABCD-EFGH', poll, expiresAt }. */
  create({ ip, ua }) {
    this.sweep();
    if (this.byCode.size > 200) throw Object.assign(new Error('Too many sign-in codes are waiting. Try again in a few minutes.'), { status: 429 });
    let code;
    do code = newCode(); while (this.byCode.has(hash(code)));
    const poll = crypto.randomBytes(24).toString('base64url');
    const e = { codeHash: hash(code), pollHash: hash(poll), ip, device: describeDevice(ua), createdAt: this.now(), expiresAt: this.now() + CODE_TTL_MS, state: 'waiting' };
    this.byCode.set(e.codeHash, e);
    this.byPoll.set(e.pollHash, e);
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, poll, expiresAt: e.expiresAt };
  }

  /** The waiting request behind a code (for the approving device), or null. */
  find(code) {
    this.sweep();
    const c = normalizeCode(code);
    const e = c && this.byCode.get(hash(c));
    return e && e.state === 'waiting' ? e : null;
  }

  decide(code, approve) {
    const e = this.find(code);
    if (!e) return null;
    e.state = approve ? 'approved' : 'denied';
    return e;
  }

  /** The waiting device asks how it went. An approval is handed out once, then the code is gone. */
  status(poll) {
    this.sweep();
    const e = this.byPoll.get(hash(poll || ''));
    if (!e) return 'expired';
    if (e.state === 'approved' || e.state === 'denied') this.drop(e);
    return e.state;
  }

  drop(e) {
    this.byCode.delete(e.codeHash);
    this.byPoll.delete(e.pollHash);
  }

  sweep() {
    const t = this.now();
    for (const e of this.byCode.values()) {
      if (e.expiresAt > t) continue;
      this.drop(e);
      if (e.state === 'waiting') this.onExpire(e);
    }
  }
}
