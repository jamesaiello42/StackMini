// A tiny VNC (RFB 3.8) client that takes one screenshot and returns it as a PNG.
// Used for macOS (Tart) VMs: their screen is only reachable through the VNC server that
// Apple's Virtualization.framework runs. That server shuts the whole VM down when a client
// doesn't announce the DesktopSize / ExtendedDesktopSize pseudo-encodings, so they are
// always sent. Node's OpenSSL no longer offers DES, which VNC's password check needs, so
// the DES block cipher is written out below (it is only used for that challenge).
import net from 'node:net';
import zlib from 'node:zlib';

// ---------- DES (FIPS 46-3), encryption of one 8-byte block ----------
const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const FP = [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25];
const E = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1];
const P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4];
const PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const S = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

const toBits = (buf) => { const b = []; for (const byte of buf) for (let i = 7; i >= 0; i--) b.push((byte >> i) & 1); return b; };
const fromBits = (bits) => { const out = Buffer.alloc(bits.length / 8); bits.forEach((v, i) => { out[i >> 3] |= v << (7 - (i & 7)); }); return out; };
const perm = (bits, table) => table.map((i) => bits[i - 1]);

/** DES-encrypt one 8-byte block with an 8-byte key (bytes as given, no bit reversal). */
export function desEncryptBlock(key, block) {
  let k = perm(toBits(key), PC1);
  let c = k.slice(0, 28); let d = k.slice(28);
  const subkeys = [];
  for (const s of SHIFTS) {
    c = c.slice(s).concat(c.slice(0, s)); d = d.slice(s).concat(d.slice(0, s));
    subkeys.push(perm(c.concat(d), PC2));
  }
  const bits = perm(toBits(block), IP);
  let l = bits.slice(0, 32); let r = bits.slice(32);
  for (let round = 0; round < 16; round++) {
    const x = perm(r, E).map((v, i) => v ^ subkeys[round][i]);
    const f = [];
    for (let j = 0; j < 8; j++) {
      const six = x.slice(j * 6, j * 6 + 6);
      const v = S[j][(six[0] << 5) | (six[5] << 4) | (six[1] << 3) | (six[2] << 2) | (six[3] << 1) | six[4]];
      f.push((v >> 3) & 1, (v >> 2) & 1, (v >> 1) & 1, v & 1);
    }
    const pf = perm(f, P);
    [l, r] = [r, l.map((v, i) => v ^ pf[i])];
  }
  return fromBits(perm(r.concat(l), FP));
}

/** VNC's answer to the server's 16-byte challenge: DES with the password's bits reversed per byte. */
export function vncAuthResponse(password, challenge) {
  const key = Buffer.alloc(8);
  Buffer.from(String(password || ''), 'latin1').copy(key, 0, 0, 8);
  for (let i = 0; i < 8; i++) {
    let b = key[i]; let r = 0;
    for (let j = 0; j < 8; j++) { r = (r << 1) | (b & 1); b >>= 1; }
    key[i] = r;
  }
  return Buffer.concat([desEncryptBlock(key, challenge.subarray(0, 8)), desEncryptBlock(key, challenge.subarray(8, 16))]);
}

// ---------- PNG ----------
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Encode RGB rows (width * 3 bytes each) as a PNG. */
export function encodePng(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- the client ----------
const ENCODINGS = [0, -223, -308]; // Raw, DesktopSize, ExtendedDesktopSize

/** Connect, authenticate, read one full frame and return it as a PNG. */
export function vncScreenshot({ host, port, password }, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let parts = []; // joined only when all of what is waited for is there: a Retina screen is 60 MB
    let have = 0;
    let waiting = null;
    const fail = (e) => { sock.destroy(); reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => fail(new Error('VNC screenshot timed out')), timeoutMs);
    const pump = () => {
      if (waiting && have >= waiting.n) {
        const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
        const out = buf.subarray(0, waiting.n);
        parts = [buf.subarray(waiting.n)];
        have -= waiting.n;
        const w = waiting; waiting = null; w.resolve(out);
      }
    };
    const read = (n) => new Promise((res) => { waiting = { n, resolve: res }; pump(); });
    sock.on('data', (d) => { parts.push(d); have += d.length; pump(); });
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('VNC server closed the connection')));
    (async () => {
      const ver = (await read(12)).toString('latin1');
      if (!ver.startsWith('RFB ')) throw new Error('not a VNC server');
      sock.write('RFB 003.008\n');
      const n = (await read(1))[0];
      if (!n) throw new Error('VNC server refused the connection');
      const types = [...(await read(n))];
      if (types.includes(2)) {
        sock.write(Buffer.from([2]));
        sock.write(vncAuthResponse(password, await read(16)));
      } else if (types.includes(1)) {
        sock.write(Buffer.from([1]));
      } else throw new Error('no supported VNC security type');
      if ((await read(4)).readUInt32BE(0) !== 0) throw new Error('VNC password rejected');
      sock.write(Buffer.from([1])); // shared: don't disconnect the open console
      const init = await read(24);
      let width = init.readUInt16BE(0); let height = init.readUInt16BE(2);
      const bpp = init[4]; const bigEndian = !!init[6];
      const max = [init.readUInt16BE(8), init.readUInt16BE(10), init.readUInt16BE(12)];
      const shift = [init[14], init[15], init[16]];
      if (bpp !== 32 || !init[7]) throw new Error(`unsupported VNC pixel format (${bpp} bpp)`);
      await read(init.readUInt32BE(20)); // desktop name
      const enc = Buffer.alloc(4 + ENCODINGS.length * 4);
      enc[0] = 2; enc.writeUInt16BE(ENCODINGS.length, 2);
      ENCODINGS.forEach((e, i) => enc.writeInt32BE(e, 4 + i * 4));
      sock.write(enc);
      const req = Buffer.alloc(10); req[0] = 3; req.writeUInt16BE(width, 6); req.writeUInt16BE(height, 8);
      sock.write(req);
      let fb = Buffer.alloc(width * height * 4);
      for (;;) {
        const type = (await read(1))[0];
        if (type === 1) { const h = await read(5); await read(h.readUInt16BE(3) * 6); continue; } // colour map
        if (type === 2) continue; // bell
        if (type === 3) { const h = await read(7); await read(h.readUInt32BE(3)); continue; } // server cut text
        if (type !== 0) throw new Error(`unexpected VNC message ${type}`);
        const count = (await read(3)).readUInt16BE(1);
        let pixels = false;
        for (let i = 0; i < count; i++) {
          const r = await read(12);
          const x = r.readUInt16BE(0); const y = r.readUInt16BE(2); const w = r.readUInt16BE(4); const h = r.readUInt16BE(6);
          const e = r.readInt32BE(8);
          if (e === -223 || e === -308) {
            if (e === -308) { const s = await read(4); await read(s[0] * 16); }
            width = w; height = h; fb = Buffer.alloc(width * height * 4);
            continue;
          }
          if (e !== 0) throw new Error(`unexpected VNC encoding ${e}`);
          const data = await read(w * h * 4);
          for (let row = 0; row < h; row++) data.copy(fb, ((y + row) * width + x) * 4, row * w * 4, (row + 1) * w * 4);
          pixels = true;
        }
        if (pixels) break;
        req.writeUInt16BE(width, 6); req.writeUInt16BE(height, 8); req[1] = 0; // size changed: ask for the full frame again
        sock.write(req);
      }
      const rgb = Buffer.alloc(width * height * 3);
      for (let i = 0, o = 0; i < fb.length; i += 4, o += 3) {
        const px = bigEndian ? fb.readUInt32BE(i) : fb.readUInt32LE(i);
        rgb[o] = Math.round(((px >>> shift[0]) & max[0]) * 255 / max[0]);
        rgb[o + 1] = Math.round(((px >>> shift[1]) & max[1]) * 255 / max[1]);
        rgb[o + 2] = Math.round(((px >>> shift[2]) & max[2]) * 255 / max[2]);
      }
      return encodePng(width, height, rgb);
    })().then((png) => { clearTimeout(timer); sock.removeAllListeners('close'); sock.destroy(); resolve(png); }, (e) => { clearTimeout(timer); fail(e); });
  });
}
