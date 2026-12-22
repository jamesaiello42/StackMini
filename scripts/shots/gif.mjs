// Makes an animated GIF without any other program or package. All frames share one palette, and each
// frame holds only the part that changed, which keeps a recording of a web page small.
import { readPng } from './png.mjs';

const CLEAR = 255; // the palette's last place means "as in the frame before"
const BACKGROUND = [13, 17, 23]; // around a frame that is smaller than the GIF, such as a phone's
const key = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

/** The picture in the middle of a width × height canvas. */
function onCanvas(png, width, height) {
  const p = readPng(png);
  if (p.width === width && p.height === height) return p.rgb;
  if (p.width > width || p.height > height) throw new Error(`A frame of ${p.width}×${p.height} doesn't fit in a GIF of ${width}×${height}`);
  const out = Buffer.alloc(width * height * 3, Buffer.from(BACKGROUND));
  const left = (width - p.width) >> 1, top = (height - p.height) >> 1;
  for (let y = 0; y < p.height; y++) p.rgb.copy(out, ((y + top) * width + left) * 3, y * p.width * 3, (y + 1) * p.width * 3);
  return out;
}

/** Counts the colours of a picture in 32768 boxes: [how many, sum of red, green, blue] each. */
function count(rgb, boxes) {
  for (let i = 0; i < rgb.length; i += 3) {
    const k = key(rgb[i], rgb[i + 1], rgb[i + 2]) * 4;
    boxes[k]++; boxes[k + 1] += rgb[i]; boxes[k + 2] += rgb[i + 1]; boxes[k + 3] += rgb[i + 2];
  }
}

/** Median cut: halves the group with the widest spread until there are 255, then averages each. */
function paletteOf(boxes) {
  const colours = [];
  for (let k = 0; k < 32768; k++) {
    const n = boxes[k * 4];
    // the square root lets a small coloured button count next to a big dark background
    if (n) colours.push({ k, w: Math.sqrt(n), c: [boxes[k * 4 + 1] / n, boxes[k * 4 + 2] / n, boxes[k * 4 + 3] / n] });
  }
  const measure = (list) => {
    let axis = 0, spread = -1, weight = 0;
    for (const a of [0, 1, 2]) {
      let lo = 256, hi = -1;
      for (const x of list) { lo = Math.min(lo, x.c[a]); hi = Math.max(hi, x.c[a]); }
      if (hi - lo > spread) { spread = hi - lo; axis = a; }
    }
    for (const x of list) weight += x.w;
    return { list, axis, score: list.length > 1 ? spread * Math.sqrt(weight) : 0 };
  };
  const groups = [measure(colours)];
  while (groups.length < CLEAR) {
    const g = groups.reduce((a, b) => (b.score > a.score ? b : a));
    if (!g.score) break;
    g.list.sort((a, b) => a.c[g.axis] - b.c[g.axis]);
    const half = g.list.reduce((n, x) => n + x.w, 0) / 2;
    let cut = 0;
    for (let sum = 0; cut < g.list.length - 1 && sum < half; cut++) sum += g.list[cut].w;
    groups.splice(groups.indexOf(g), 1, measure(g.list.slice(0, Math.max(1, cut))), measure(g.list.slice(Math.max(1, cut))));
  }
  const palette = Buffer.alloc(768);
  const place = new Uint8Array(32768);
  groups.forEach(({ list }, i) => {
    const w = list.reduce((n, x) => n + x.w, 0);
    for (const a of [0, 1, 2]) palette[i * 3 + a] = Math.round(list.reduce((n, x) => n + x.c[a] * x.w, 0) / w);
    for (const x of list) place[x.k] = i;
  });
  return { palette, place };
}

/** GIF's own compression (LZW) of a list of palette places, in blocks of up to 255 bytes. */
function compress(px) {
  const out = [8];
  let block = [], bits = 0, held = 0;
  const flush = () => { if (block.length) out.push(block.length, ...block); block = []; };
  const next = new Uint16Array(4096 * 256);
  let codes = 258, size = 9;
  const write = (code) => {
    bits |= code << held;
    held += size;
    while (held >= 8) { block.push(bits & 255); bits >>>= 8; held -= 8; if (block.length === 255) flush(); }
  };
  write(256);
  let cur = px[0];
  for (let i = 1; i < px.length; i++) {
    const at = cur * 256 + px[i];
    if (next[at]) { cur = next[at]; continue; }
    write(cur);
    if (codes < 4096) {
      if (codes === 1 << size) size++;
      next[at] = codes++;
    } else {
      write(256);
      next.fill(0);
      codes = 258;
      size = 9;
    }
    cur = px[i];
  }
  write(cur);
  if (codes === 1 << size && size < 12) size++;
  write(257);
  if (held) block.push(bits & 255);
  flush();
  out.push(0);
  return Buffer.from(out);
}

const u16 = (n) => [n & 255, (n >> 8) & 255];

/** frames: [{ png, ms }]. Returns the GIF, which repeats for ever. */
export function makeGif(frames, { width, height }) {
  const boxes = new Float64Array(32768 * 4);
  for (const f of frames) count(onCanvas(f.png, width, height), boxes);
  const { palette, place } = paletteOf(boxes);
  const parts = [Buffer.from('GIF89a'), Buffer.from([...u16(width), ...u16(height), 0xf7, 0, 0]), palette,
    Buffer.from([0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0])];
  let before = null;
  let waiting = null; // the frame that is written once it is known how long it stays
  const writeWaiting = () => {
    if (!waiting) return;
    const { x, y, w, h, data, ms } = waiting;
    parts.push(Buffer.from([0x21, 0xf9, 4, 0x05, ...u16(Math.max(2, Math.round(ms / 10))), CLEAR, 0, 0x2c, ...u16(x), ...u16(y), ...u16(w), ...u16(h), 0]), data);
  };
  for (const f of frames) {
    const rgb = onCanvas(f.png, width, height);
    const px = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < px.length; i++, p += 3) px[i] = place[key(rgb[p], rgb[p + 1], rgb[p + 2])];
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let i = 0; i < px.length; i++) {
      if (before && before[i] === px[i]) continue;
      const x = i % width, y = (i - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    if (x1 < 0) { waiting.ms += f.ms; continue; } // nothing changed: the frame before stays longer
    writeWaiting();
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const cut = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y + y0) * width + x + x0;
      cut[y * w + x] = before && before[i] === px[i] ? CLEAR : px[i];
    }
    waiting = { x: x0, y: y0, w, h, data: compress(cut), ms: f.ms };
    before = px;
  }
  writeWaiting();
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
