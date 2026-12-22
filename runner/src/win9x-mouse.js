// The console's mouse for Windows 95, 98 and Me.
//
// Newer systems get a USB tablet, which tells them where the pointer is. Windows 9x only has a driver
// for a PS/2 mouse, which tells it how far the mouse moved, and QEMU turns the console's positions
// into such moves. Measured with Windows 98 SE and its default pointer speed, two things go wrong:
//   - a move of 3 or more in one packet counts double (Windows' acceleration, per axis);
//   - of packets that arrive together, all but one can get lost.
// So its pointer drifts away from the one in the console, and clicks land somewhere else.
//
// This sits between the console and QEMU's VNC server. It sends one packet per TICK_MS, works out
// moves that end on the exact spot with the doubling counted in, and presses buttons only once the
// pointer is there. To know where the pointer is, it first pushes it into a corner of the screen:
// when the console connects, when the screen changes size, and after a pause.

const TICK_MS = 16;
const REHOME_MS = 10_000;
const MAX_MOVE = 127; // the most QEMU puts in one packet
const MAX_QUEUE = 500;
const RAW_MIN = 12_000, RAW_MAX = 53_000; // VNC positions are 16 bits; stay well inside

/** How far to move the mouse to get `left` pixels closer to the spot, and how far the pointer goes. */
export function mouseStep(left) {
  const n = Math.abs(left);
  const sign = Math.sign(left);
  if (n <= 2) return { move: left, pointer: left };
  if (n < 6) return { move: 2 * sign, pointer: 2 * sign }; // 3 would already go 6
  const move = Math.min(MAX_MOVE, Math.floor(n / 2)) * sign;
  return { move, pointer: move * 2 };
}

/** Length of the complete VNC message at the start of b; null: more bytes needed; -1: not known. */
function messageLength(b) {
  const upTo = (len) => (b.length >= len ? len : null);
  switch (b[0]) {
    case 0: return upTo(20); // SetPixelFormat
    case 2: return b.length < 4 ? null : upTo(4 + b.readUInt16BE(2) * 4); // SetEncodings
    case 3: return upTo(10); // FramebufferUpdateRequest
    case 4: return upTo(8); // KeyEvent
    case 5: return b.length < 2 ? null : upTo(b[1] & 0x80 ? 7 : 6); // PointerEvent (7: extended buttons)
    case 6: return b.length < 8 ? null : upTo(8 + Math.abs(b.readInt32BE(4))); // ClientCutText
    case 150: return upTo(10); // EnableContinuousUpdates
    case 248: return b.length < 9 ? null : upTo(9 + b[8]); // ClientFence
    case 250: return upTo(4); // XVP
    case 251: return b.length < 8 ? null : upTo(8 + b[6] * 16); // SetDesktopSize
    case 255: // QEMU: extended key event, audio
      if (b.length < 4) return null;
      if (b[1] === 0) return upTo(12);
      return b[1] === 1 ? upTo(b.readUInt16BE(2) === 2 ? 10 : 4) : -1;
    default: return -1;
  }
}

/**
 * Takes what the console sends to VNC and writes it on with the mouse made exact.
 * write(Buffer) sends to QEMU. Call push(data) for each piece and close() at the end.
 */
export class Win9xMouse {
  constructor(write, { now = Date.now, schedule = (fn) => setTimeout(fn, TICK_MS), cancel = clearTimeout } = {}) {
    Object.assign(this, { write, now, schedule, cancel });
    this.buf = Buffer.alloc(0);
    this.stage = 'version';
    this.queue = []; // { x, y, mask } to do, or { keep } a key press that waits for its turn
    this.size = null;
    this.at = null; // where Windows' pointer is, once known
    this.homing = null;
    this.raw = null; // the position QEMU last got from us; only the difference to the next one counts
    this.mask = 0; // buttons down now
    this.lastMove = 0;
    this.timer = null;
  }

  push(data) {
    if (this.stage === 'plain') return this.write(data);
    this.buf = Buffer.concat([this.buf, data]);
    for (;;) {
      const len = this.next();
      if (len === null) return;
      if (len === -1) { // not something we know: from here on, pass everything as it is
        this.stage = 'plain';
        this.write(this.buf);
        this.buf = Buffer.alloc(0);
        return;
      }
      const msg = Buffer.from(this.buf.subarray(0, len));
      this.buf = this.buf.subarray(len);
      this.take(msg);
    }
  }

  close() {
    this.cancel(this.timer);
    this.timer = null;
    this.queue = [];
  }

  next() {
    const b = this.buf;
    if (!b.length) return null;
    const step = (len, stage) => {
      if (b.length < len) return null;
      this.stage = stage;
      return len;
    };
    if (this.stage === 'version') return step(12, 'security');
    if (this.stage === 'security') return b[0] === 1 ? step(1, 'init') : b[0] === 2 ? step(1, 'auth') : -1;
    if (this.stage === 'auth') return step(16, 'init');
    if (this.stage === 'init') return step(1, 'shared');
    this.stage = 'messages';
    return messageLength(b);
  }

  take(msg) {
    if (this.stage !== 'messages') return this.write(msg);
    if (msg[0] === 5) return this.pointer(msg.readUInt16BE(2), msg.readUInt16BE(4), msg[1] & 0x7f);
    if (msg[0] === 3) { // the console asks for the whole screen, so this is its size
      const size = { w: msg.readUInt16BE(2) + msg.readUInt16BE(6), h: msg.readUInt16BE(4) + msg.readUInt16BE(8) };
      if (size.w !== this.size?.w || size.h !== this.size?.h) {
        if (this.size) this.at = null;
        this.size = size;
      }
    }
    // Ctrl+click and the like: a key waits until the clicks before it are done
    const key = msg[0] === 4 || (msg[0] === 255 && msg[1] === 0);
    if (key && this.queue.length && this.queue.length < MAX_QUEUE) this.queue.push({ keep: msg });
    else this.write(msg);
  }

  pointer(x, y, mask) {
    const last = this.queue.at(-1);
    const before = this.queue.length > 1 ? this.queue.at(-2).mask : this.mask;
    // only the newest position counts, unless a button changed there
    if (last && !last.keep && last.mask === mask && before === mask) Object.assign(last, { x, y });
    else if (this.queue.length < MAX_QUEUE || mask !== (last?.mask ?? this.mask)) this.queue.push({ x, y, mask });
    if (!this.timer) this.run();
  }

  run() {
    this.timer = null;
    if (this.step()) this.timer = this.schedule(() => this.run());
  }

  /** Sends at most one mouse packet. False when there's nothing left to do. */
  step() {
    while (this.queue[0]?.keep) this.write(this.queue.shift().keep);
    const job = this.queue[0];
    if (!job) return false;
    if (!this.raw) { // QEMU takes the first position as the start, not as a move
      this.raw = { x: 32_000, y: 32_000 };
      this.send(0, 0);
      return true;
    }
    if (!this.homing && !this.mask && (!this.at || this.now() - this.lastMove > REHOME_MS)) this.startHoming(job);
    this.lastMove = this.now();
    if (this.homing) {
      this.send(this.homing.dx * MAX_MOVE, this.homing.dy * MAX_MOVE);
      if (--this.homing.left === 0) {
        this.at = this.homing.end;
        this.homing = null;
      }
      return true;
    }
    this.at ||= { x: job.x, y: job.y }; // a button was held while the screen changed size: go on from here
    const x = mouseStep(job.x - this.at.x);
    const y = mouseStep(job.y - this.at.y);
    if (x.move || y.move) {
      this.at = { x: this.at.x + x.pointer, y: this.at.y + y.pointer };
      this.send(x.move, y.move);
      return true;
    }
    this.queue.shift();
    if (job.mask !== this.mask) {
      this.mask = job.mask;
      this.send(0, 0);
      return true;
    }
    return this.queue.length ? this.step() : false;
  }

  /** Push the pointer into the corner nearest to where it has to go. */
  startHoming(job) {
    const size = this.size || { w: 1024, h: 768 };
    // the raw position moves along with every push; turn around before it leaves its 16 bits
    const side = (raw, near) => (raw < RAW_MIN ? 1 : raw > RAW_MAX ? -1 : near);
    const dx = side(this.raw.x, job.x < size.w / 2 ? -1 : 1);
    const dy = side(this.raw.y, job.y < size.h / 2 ? -1 : 1);
    this.homing = {
      dx, dy, left: Math.ceil(Math.max(size.w, size.h) / (2 * MAX_MOVE)) + 1,
      end: { x: dx < 0 ? 0 : size.w - 1, y: dy < 0 ? 0 : size.h - 1 },
    };
  }

  send(dx, dy) {
    this.raw = { x: this.raw.x + dx, y: this.raw.y + dy };
    const b = Buffer.alloc(6);
    b[0] = 5;
    b[1] = this.mask;
    b.writeUInt16BE(this.raw.x, 2);
    b.writeUInt16BE(this.raw.y, 4);
    this.write(b);
  }
}
