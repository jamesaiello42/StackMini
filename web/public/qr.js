// A small QR code generator (byte mode, error correction level L, versions 1 to 10, up to 271
// bytes), so share links can be scanned with a phone. Returns an SVG string.

// [data codewords per block, number of blocks, ...] per version; EC codewords per block
const BLOCKS = [null,
  { ec: 7, groups: [[1, 19]] }, { ec: 10, groups: [[1, 34]] }, { ec: 15, groups: [[1, 55]] },
  { ec: 20, groups: [[1, 80]] }, { ec: 26, groups: [[1, 108]] }, { ec: 18, groups: [[2, 68]] },
  { ec: 20, groups: [[2, 78]] }, { ec: 24, groups: [[2, 97]] }, { ec: 30, groups: [[2, 116]] },
  { ec: 18, groups: [[2, 68], [2, 69]] }];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

// GF(256) with polynomial 0x11d
const EXP = new Array(512); const LOG = new Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsEncode(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((g, j) => { next[j] ^= g; next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const rem = new Array(n).fill(0);
  for (const d of data) {
    const f = d ^ rem.shift();
    rem.push(0);
    for (let j = 0; j < n; j++) rem[j] ^= mul(gen[j + 1], f);
  }
  return rem;
}

const dataCapacity = (v) => BLOCKS[v].groups.reduce((s, [n, k]) => s + n * k, 0);

function codewords(bytes) {
  let v = 1;
  while (v <= 10 && dataCapacity(v) < bytes.length + (v < 10 ? 2 : 3)) v++;
  if (v > 10) throw new Error('Too long for a QR code');
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  const cap = dataCapacity(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < cap / 8; pad ^= 0xec ^ 0x11) data.push(pad);
  // split into blocks, add error correction, interleave
  const blocks = []; let pos = 0;
  for (const [n, k] of BLOCKS[v].groups) for (let i = 0; i < n; i++) { blocks.push(data.slice(pos, pos + k)); pos += k; }
  const ecs = blocks.map((b) => rsEncode(b, BLOCKS[v].ec));
  const out = [];
  const maxK = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < maxK; i++) blocks.forEach((b) => i < b.length && out.push(b[i]));
  for (let i = 0; i < BLOCKS[v].ec; i++) ecs.forEach((e) => out.push(e[i]));
  return { v, out };
}

function bch(value, poly, bitsLen) {
  let x = value << bitsLen;
  const top = Math.floor(Math.log2(poly));
  while (x && Math.floor(Math.log2(x)) >= top) x ^= poly << (Math.floor(Math.log2(x)) - top);
  return (value << bitsLen) | x;
}

const MASKS = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];

function build(v, words, mask) {
  const size = 17 + 4 * v;
  const m = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (r, c, on) => { m[r][c] = on ? 1 : 0; };
  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const rr = r0 + r, cc = c0 + c;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const inR = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      set(rr, cc, inR && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  const last = ALIGN[v][ALIGN[v].length - 1];
  for (const r of ALIGN[v]) for (const c of ALIGN[v]) {
    if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue; // under a finder
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  for (let i = 8; i < size - 8; i++) { if (m[6][i] === null) set(6, i, i % 2 === 0); if (m[i][6] === null) set(i, 6, i % 2 === 0); }
  set(size - 8, 8, true); // dark module
  // format info (level L = 01)
  const fmt = bch((1 << 3) | mask, 0x537, 10) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> i) & 1;
    if (i < 6) set(i, 8, bit); else if (i < 8) set(i + 1, 8, bit); else set(size - 15 + i, 8, bit);
    if (i < 8) set(8, size - 1 - i, bit); else if (i < 9) set(8, 15 - i - 1 + 1, bit); else set(8, 15 - i - 1, bit);
  }
  if (v >= 7) {
    const ver = bch(v, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const bit = (ver >> i) & 1;
      set(Math.floor(i / 3), size - 11 + (i % 3), bit);
      set(size - 11 + (i % 3), Math.floor(i / 3), bit);
    }
  }
  // data, in two-column zigzags from the bottom right
  const bits = [];
  words.forEach((w) => { for (let i = 7; i >= 0; i--) bits.push((w >> i) & 1); });
  let k = 0;
  for (let col = size - 1, up = true; col > 0; col -= 2, up = !up) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (m[r][c] !== null) continue;
        const bit = k < bits.length ? bits[k++] : 0;
        m[r][c] = bit ^ (MASKS[mask](r, c) ? 1 : 0);
      }
    }
  }
  return m;
}

function penalty(m) {
  const n = m.length; let p = 0;
  for (let pass = 0; pass < 2; pass++) for (let i = 0; i < n; i++) {
    let run = 1;
    for (let j = 1; j < n; j++) {
      const a = pass ? m[j][i] : m[i][j], b = pass ? m[j - 1][i] : m[i][j - 1];
      if (a === b) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1;
    }
  }
  for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) {
    const s = m[i][j] + m[i + 1][j] + m[i][j + 1] + m[i + 1][j + 1];
    if (s === 0 || s === 4) p += 3;
  }
  const dark = m.flat().reduce((a, b) => a + b, 0);
  return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
}

/** The QR code as a matrix of 0/1 rows. */
export function qrMatrix(text) {
  const { v, out } = codewords([...new TextEncoder().encode(text)]);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m = build(v, out, mask);
    const p = penalty(m);
    if (!best || p < best.p) best = { m, p };
  }
  return best.m;
}

export function qrSvg(text, { scale = 4, margin = 4 } = {}) {
  const m = qrMatrix(text);
  const n = m.length + margin * 2;
  let d = '';
  m.forEach((row, r) => row.forEach((on, c) => { if (on) d += `M${c + margin} ${r + margin}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * scale}" height="${n * scale}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
