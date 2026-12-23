// Reads the PNG pictures that Chrome takes (8 bits per colour, not interlaced): { width, height, rgb }.
import zlib from 'node:zlib';

export function readPng(buf) {
  if (buf.toString('latin1', 1, 4) !== 'PNG') throw new Error('Not a PNG picture');
  let width = 0, height = 0, channels = 0;
  const parts = [];
  for (let at = 8; at < buf.length;) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + size);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = { 2: 3, 6: 4 }[data[9]];
      if (data[8] !== 8 || !channels || data[12]) throw new Error('This kind of PNG is not supported');
    } else if (type === 'IDAT') parts.push(data);
    at += size + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const line = width * channels;
  const px = Buffer.alloc(line * height);
  for (let y = 0; y < height; y++) {
    const from = y * (line + 1) + 1, to = y * line, filter = raw[from - 1];
    for (let x = 0; x < line; x++) {
      const a = x >= channels ? px[to + x - channels] : 0;
      const b = y ? px[to + x - line] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const c = y && x >= channels ? px[to + x - line - channels] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[to + x] = raw[from + x] + add;
    }
  }
  if (channels === 3) return { width, height, rgb: px };
  const rgb = Buffer.alloc(width * height * 3); // the page is never see-through, so alpha has nothing to say
  for (let i = 0, o = 0; i < px.length; i += 4) { rgb[o++] = px[i]; rgb[o++] = px[i + 1]; rgb[o++] = px[i + 2]; }
  return { width, height, rgb };
}
