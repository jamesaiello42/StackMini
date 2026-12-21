// Remote Desktop in the browser: the runner's side of the Guacamole protocol (see RDP-PLAN.md).
//
// The page runs guacamole-common-js. Its WebSocket reaches the runner (through the web app);
// the runner opens a TCP connection to guacd (127.0.0.1:4822, a Docker container), does the
// Guacamole handshake itself with fixed parameters (only this VM's own RDP forward, never an
// address from the page), then relays instructions both ways.
//
// Credentials never travel in a URL: the page first asks for a one-time ticket (POST, the
// password in the body), then opens the WebSocket with ?ticket=. Tickets live in memory only,
// for 60 seconds, and work once.
import crypto from 'node:crypto';

/** One Guacamole instruction: "4.size,4.1024,3.768;" (lengths count Unicode code points). */
export function encode(opcode, ...args) {
  return [opcode, ...args].map((a) => {
    const s = String(a ?? '');
    return `${[...s].length}.${s}`;
  }).join(',') + ';';
}

/** Splits a stream of text into instructions ([opcode, ...args]), however it arrives in pieces. */
export class Parser {
  constructor() { this.buf = ''; }
  push(text) {
    this.buf += text;
    const out = [];
    for (;;) {
      const parts = [];
      let i = 0;
      let done = false;
      while (i < this.buf.length) {
        const dot = this.buf.indexOf('.', i);
        if (dot < 0) break;
        const len = Number(this.buf.slice(i, dot));
        if (!Number.isInteger(len) || len < 0 || dot - i > 9) throw new Error('bad Guacamole instruction');
        // length is in code points: walk that many
        let j = dot + 1;
        for (let n = 0; n < len && j < this.buf.length; n++) j += this.buf.codePointAt(j) > 0xffff ? 2 : 1;
        if (j >= this.buf.length) break;
        parts.push(this.buf.slice(dot + 1, j));
        const sep = this.buf[j];
        i = j + 1;
        if (sep === ';') { done = true; break; }
        if (sep !== ',') throw new Error('bad Guacamole instruction');
      }
      if (!done) return out;
      out.push(parts);
      this.buf = this.buf.slice(i);
    }
  }
}

/**
 * Passes guacd's output on in whole instructions only. TCP hands over arbitrary pieces; sent on
 * as they come, a piece can end mid-instruction, and anything else put on the same WebSocket
 * (the answer to the page's keep-alive ping) then lands inside an instruction. The page reads
 * that as "Element terminator of instruction was not ";" nor ","" and drops the session.
 * Lengths count code points, as in Parser.
 */
export class Framer {
  constructor() {
    this.held = ''; // received, not yet a whole instruction
    this.at = 0; // how far into held the scan got
    this.left = -1; // code points still to read in the current element; -1 while reading a length
  }

  /** Returns the whole instructions completed by text (may be ''); keeps the rest. */
  push(text) {
    const s = this.held + text;
    let i = this.at;
    let end = 0;
    while (i < s.length) {
      if (this.left < 0) {
        const dot = s.indexOf('.', i);
        if (dot < 0) {
          if (s.length - i > 9) throw new Error('bad Guacamole instruction');
          break;
        }
        const len = Number(s.slice(i, dot));
        if (!Number.isInteger(len) || len < 0 || dot - i > 9 || dot === i) throw new Error('bad Guacamole instruction');
        this.left = len;
        i = dot + 1;
      }
      while (this.left > 0 && i < s.length) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          if (i + 1 >= s.length) break; // the other half of the pair is still to come
          i += 2;
        } else i += 1;
        this.left--;
      }
      if (this.left > 0 || i >= s.length) break;
      const sep = s[i];
      if (sep === ';') end = i + 1;
      else if (sep !== ',') throw new Error('bad Guacamole instruction');
      i += 1;
      this.left = -1;
    }
    this.held = s.slice(end);
    this.at = i - end;
    return s.slice(0, end);
  }
}

/**
 * The sound formats the browser page plays (guacamole-common-js's raw PCM player). guacd only
 * sends a session's sound when the handshake's "audio" lists a format it can use: an empty
 * list meant browser Remote Desktop had no sound (found 2026-12-20, Windows 11 ARM64).
 */
export const AUDIO_TYPES = ['audio/L8', 'audio/L16'];

/**
 * Picture formats the page draws. Every browser decodes PNG and JPEG quickly; WebP is left out
 * while browser sessions freezing ("User is not responding" in guacd's log: the page stopped
 * confirming frames) is looked into (2026-12-20).
 */
export const IMAGE_TYPES = ['image/png', 'image/jpeg'];

/**
 * The values for guacd's "connect", in the order its "args" asked for them. Only the
 * parameters below are ever set; everything else stays empty (guacd's defaults).
 */
export function connectArgs(argNames, { host, port, username, password, domain, width, height, dpi, fingerprints }) {
  const values = {
    hostname: host,
    port: String(port),
    username: username || '',
    password: password || '',
    domain: domain || '',
    security: 'nla',
    // the guest's own certificate, pinned (never ignore-cert)
    'cert-fingerprints': fingerprints || '',
    width: String(width || 1280),
    height: String(height || 800),
    dpi: String(dpi || 96),
    // on a resize, guacd reconnects at the new size (Windows keeps the session). The live
    // "display-update" method didn't resize Windows 11 ARM through guacd 1.6.0 (2026-12-20).
    'resize-method': 'reconnect',
    // show the user's Windows wallpaper (guacd leaves it off by default to save bandwidth)
    'enable-wallpaper': 'true',
    'enable-drive': '',
    'enable-printing': '',
    'disable-audio': '',
  };
  return argNames.map((name, i) => (i === 0 && /^VERSION_/.test(name) ? name : values[name] ?? ''));
}

export class Tickets {
  constructor({ now = () => Date.now(), ttlMs = 60_000 } = {}) { Object.assign(this, { now, ttlMs, map: new Map() }); }
  create(vmId, conn) {
    for (const [k, t] of this.map) if (t.exp <= this.now()) this.map.delete(k);
    const id = crypto.randomBytes(24).toString('base64url');
    this.map.set(id, { vmId, conn, exp: this.now() + this.ttlMs });
    return id;
  }
  /** The connection details for this VM's ticket, once; null when unknown, used, expired or for another VM. */
  take(id, vmId) {
    const t = this.map.get(String(id || ''));
    this.map.delete(String(id || ''));
    return t && t.vmId === vmId && t.exp > this.now() ? t.conn : null;
  }
}
