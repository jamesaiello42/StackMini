// The tool that takes screenshots and demo GIFs (scripts/shots.mjs): its pictures show only the
// made-up machines, it refuses one that shows something private, and it leaves nothing behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { findChrome } from './chrome.js';
import { readArgs } from '../../scripts/shots.mjs';
import { openStudio, repeats } from '../../scripts/shots/studio.mjs';
import { PICTURES, RECORDINGS } from '../../scripts/shots/scenes.mjs';
import { privateIn } from '../../scripts/shots/private.mjs';
import { readPng } from '../../scripts/shots/png.mjs';
import { makeGif } from '../../scripts/shots/gif.mjs';

const MINE = [["this computer's name", "Ann’s Mac mini"], ['your user name', 'ann']];

test('screenshots: what is private is found, and examples are not', () => {
  assert.deepEqual(privateIn("Runner: ann's mac mini", MINE), ["this computer's name", 'your user name'], "a straight ' counts as well");
  assert.deepEqual(privateIn('ssh ANN@127.0.0.1', MINE), ['your user name']);
  assert.deepEqual(privateIn('a channel, a banner', MINE), [], 'only whole words');
  assert.deepEqual(privateIn('at 192.168.1.20', []), ['a network address']);
  assert.deepEqual(privateIn('write to someone@mail.test.org', []), ['an e-mail address']);
  assert.deepEqual(privateIn('/Users/someone/VMs', []), ['a home folder']);
  assert.deepEqual(privateIn(`token vmm_${'a'.repeat(32)}`, []), ['an API token']);
  assert.deepEqual(privateIn('ssh -p 2222 demo@127.0.0.1, 192.0.2.7, /Users/demo/VMManager, me@example.com, vmm_demo00…, version 26.04.1', []), []);
});

test('screenshots: the command line', () => {
  assert.equal(readArgs([]).jobs.length, 0);
  assert.deepEqual(readArgs(['phone', 'demo', 'phone']).jobs.map((j) => [j.name, j.film]), [['phone', false], ['demo', true]]);
  assert.equal(readArgs(['all']).jobs.length, Object.keys(PICTURES).length + Object.keys(RECORDINGS).length);
  const own = readArgs(['gif', 'mine', '--phone', '--open', '#/', '--fill', '#vm-search', 'web', '--out', '/tmp/x']);
  assert.deepEqual(own, { out: path.resolve('/tmp/x'), jobs: [{ name: 'mine', film: true, steps: [['phone'], ['open', '#/'], ['fill', '#vm-search', 'web']] }] });
  for (const wrong of [['nothing-like-it'], ['picture'], ['picture', '../up', '--open', '#/'], ['picture', 'a', '--jump', 'x'], ['picture', 'a', '--fill', 'x'], ['picture', 'a', '--phone'], ['phone', '--out']]) {
    assert.throws(() => readArgs(wrong), Error, wrong.join(' '));
  }
});

/** A PNG of one colour per pixel, as Chrome makes them. */
function png(width, height, colourAt) {
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'latin1'); data.copy(b, 8); return b; };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  const raw = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.from([0, ...Array.from({ length: width }, (_x, x) => colourAt(x, y)).flat()])));
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('screenshots: a picture that Chrome drew several times over is noticed', () => {
  const letter = (x, y) => (x > 2 && x < 9 && y > 3 && y < 7 ? [215, 221, 230] : [12, 15, 20]);
  const of = (colourAt) => repeats(readPng(png(40, 24, colourAt)));
  assert.equal(of((x, y) => letter(x % 20, y % 12)), true, 'four times');
  assert.equal(of((x, y) => letter(x % 20, y)), true, 'side by side');
  assert.equal(of((x, y) => letter(x, y % 12)), true, 'one above the other');
  assert.equal(of(letter), false);
  assert.equal(of(() => [12, 15, 20]), false, 'an empty screen');
});

/** Plays a GIF: what is on the screen after each frame, and for how long. */
function playGif(gif) {
  const width = gif.readUInt16LE(6), height = gif.readUInt16LE(8), palette = gif.subarray(13, 13 + 768);
  const canvas = Buffer.alloc(width * height * 3), frames = [];
  let at = 13 + 768, ms = 0, clear = -1;
  const blocks = () => { const out = []; for (; gif[at]; at += gif[at] + 1) out.push(gif.subarray(at + 1, at + 1 + gif[at])); at++; return Buffer.concat(out); };
  while (gif[at] !== 0x3b) {
    if (gif[at] === 0x21) { const kind = gif[at + 1]; at += 2; const b = blocks(); if (kind === 0xf9) { ms = b.readUInt16LE(1) * 10; clear = b[3]; } continue; }
    assert.equal(gif[at], 0x2c);
    const [x0, y0, w, h] = [1, 3, 5, 7].map((o) => gif.readUInt16LE(at + o));
    at += 11; // the frame's place and size, and LZW's first size, which is always 8 here
    const data = blocks(), px = [];
    let table, size, last = null, bit = 0;
    const reset = () => { table = Array.from({ length: 258 }, (_, i) => [i]); size = 9; last = null; };
    reset();
    for (;;) {
      let code = 0;
      for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;
      if (code === 257) break;
      if (code === 256) { reset(); continue; }
      const now = table[code] || [...last, last[0]];
      px.push(...now);
      if (last && table.length < 4096) table.push([...last, now[0]]);
      if (table.length === 1 << size && size < 12) size++;
      last = now;
    }
    assert.equal(px.length, w * h);
    px.forEach((p, i) => { if (p !== clear) palette.copy(canvas, ((y0 + Math.floor(i / w)) * width + x0 + (i % w)) * 3, p * 3, p * 3 + 3); });
    frames.push({ rgb: Buffer.from(canvas), ms });
  }
  return { width, height, frames };
}

test('GIFs: play back as the pictures they were made of', () => {
  // noise fills LZW's table several times over; the 64 colours fit in the palette
  const noise = (seed) => (x, y) => { const n = Math.imul(x * 7919 + y * 104729 + seed, 2654435761) >>> 16; return [(n & 3) * 80, ((n >> 2) & 3) * 80, ((n >> 4) & 3) * 80]; };
  const a = png(160, 120, noise(1));
  const b = png(160, 120, (x, y) => (x > 20 && x < 60 && y > 30 && y < 50 ? [240, 0, 80] : noise(1)(x, y)));
  const small = png(40, 60, () => [80, 160, 240]);
  const played = playGif(makeGif([{ png: a, ms: 100 }, { png: a, ms: 200 }, { png: b, ms: 50 }, { png: small, ms: 400 }], { width: 160, height: 120 }));
  assert.deepEqual([played.width, played.height, played.frames.map((f) => f.ms)], [160, 120, [300, 50, 400]], 'the same picture twice is one frame that stays longer');
  assert.ok(played.frames[0].rgb.equals(readPng(a).rgb));
  assert.ok(played.frames[1].rgb.equals(readPng(b).rgb));
  assert.deepEqual([...played.frames[2].rgb.subarray((60 * 160 + 80) * 3, (60 * 160 + 80) * 3 + 3)], [80, 160, 240], 'a smaller picture is in the middle');
  assert.throws(() => makeGif([{ png: a, ms: 1 }], { width: 100, height: 100 }), /doesn't fit/);
});

test('screenshots: a picture and a recording of the real page, a refusal, and nothing left behind', async (t) => {
  if (!findChrome()) return t.skip('no Chrome, Chromium or Edge installed');
  const left = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('stackmini-shots-'));
  const before = left();
  const studio = await openStudio();
  try {
    const scratch = left().filter((f) => !before.includes(f));
    assert.equal(scratch.length, 1);
    const phone = readPng(await studio.picture(PICTURES.phone[1]));
    assert.deepEqual([phone.width, phone.height], [780, 1688]);
    const card = readPng(await studio.picture([['open', 'vm:web-server'], ['only', '#updates-card']]));
    assert.ok(card.width < 1400 && card.height < 800, 'only that card');
    const gif = await studio.recording([['open', 'console:web-server'], ['screen', 'web-server', 'login'], ['hold', 500]]);
    assert.deepEqual([gif.toString('latin1', 0, 6), gif.readUInt16LE(6), gif.readUInt16LE(8)], ['GIF89a', 1200, 750]);
    await assert.rejects(studio.picture([['open', '#/'], ['fill', '#vm-search', '192.168.1.20']]), /No picture was taken, because the page shows a network address/);
    await assert.rejects(studio.picture([['open', 'vm:not-there']]), /no demo machine called "not-there"/);
    await studio.close();
    assert.ok(!fs.existsSync(path.join(os.tmpdir(), scratch[0])), 'the scratch folder is gone');
  } finally { await studio.close(); }
});
