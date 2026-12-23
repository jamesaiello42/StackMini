// For tests that need a night to pass: loaded into the web app with node --import. The file named in
// FAKE_CLOCK holds "real-time pretend-time" (ms); the pretend clock runs on from there. What the web
// app does every half minute, it does ten times a second.
import fs from 'node:fs';

const RealDate = Date;
const every = setInterval;
const now = () => {
  const [from, at] = fs.readFileSync(process.env.FAKE_CLOCK, 'utf8').split(' ').map(Number);
  return at + RealDate.now() - from;
};
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [now()])); }
  static now() { return now(); }
};
globalThis.setInterval = (fn, ms, ...a) => every(fn, ms === 30_000 ? 100 : ms, ...a);
