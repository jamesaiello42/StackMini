// VM sound for the browser console.
//
// QEMU's VNC server can stream the guest's audio to VNC clients that ask for it (QEMU
// audio pseudo-encoding -259). noVNC doesn't speak that extension, so the runner opens
// its own second, audio-only VNC connection to the VM and forwards plain PCM frames
// over a WebSocket. It never requests screen updates, so it costs almost nothing.
import net from 'node:net';

export const AUDIO_FORMAT = { rate: 44100, channels: 2, sampleFormat: 's16le' };
const ENC_QEMU_AUDIO = -259;

/**
 * Connect to a QEMU VNC unix socket and stream its audio.
 * Calls onEvent({type:'begin'|'end'|'error'|'close'}) and onData(Buffer of s16le PCM).
 * Returns { close() }.
 */
export function streamVncAudio(sockPath, { onData, onEvent = () => {}, flushMs = 40 } = {}) {
  const sock = net.connect(sockPath);
  let buf = Buffer.alloc(0);
  let stage = 'version';
  let closed = false;
  let pending = [];
  let pendingBytes = 0;
  const flush = () => {
    if (!pendingBytes) return;
    const out = Buffer.concat(pending, pendingBytes);
    pending = [];
    pendingBytes = 0;
    onData(out);
  };
  const timer = setInterval(flush, flushMs);
  const fail = (msg) => {
    if (closed) return;
    onEvent({ type: 'error', error: msg });
    close();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    sock.destroy();
    onEvent({ type: 'close' });
  };

  const need = (n) => buf.length >= n;
  const take = (n) => {
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };

  function enableAudio() {
    const enc = Buffer.alloc(8);
    enc.writeUInt8(2, 0); // SetEncodings
    enc.writeUInt16BE(1, 2);
    enc.writeInt32BE(ENC_QEMU_AUDIO, 4);
    const fmt = Buffer.alloc(10);
    fmt.writeUInt8(255, 0); // QEMU client message
    fmt.writeUInt8(1, 1); // audio
    fmt.writeUInt16BE(2, 2); // set format
    fmt.writeUInt8(3, 4); // signed 16-bit
    fmt.writeUInt8(AUDIO_FORMAT.channels, 5);
    fmt.writeUInt32BE(AUDIO_FORMAT.rate, 6);
    const on = Buffer.from([255, 1, 0, 0]); // audio: enable
    sock.write(Buffer.concat([enc, fmt, on]));
  }

  // Parse as much of the buffered server data as possible. Returns false when more bytes are needed.
  function step() {
    switch (stage) {
      case 'version':
        if (!need(12)) return false;
        if (!take(12).toString().startsWith('RFB ')) return fail('not a VNC server'), false;
        sock.write('RFB 003.008\n');
        stage = 'sectypes';
        return true;
      case 'sectypes': {
        if (!need(1)) return false;
        const n = buf[0];
        if (n === 0) return fail('VNC server refused the connection'), false;
        if (!need(1 + n)) return false;
        const types = [...take(1 + n).subarray(1)];
        if (!types.includes(1)) return fail('VNC password is set; sound needs the default local socket'), false;
        sock.write(Buffer.from([1])); // security: none
        stage = 'secresult';
        return true;
      }
      case 'secresult':
        if (!need(4)) return false;
        if (take(4).readUInt32BE(0) !== 0) return fail('VNC security handshake failed'), false;
        sock.write(Buffer.from([1])); // ClientInit: shared, so the screen console stays connected
        stage = 'serverinit';
        return true;
      case 'serverinit': {
        if (!need(24)) return false;
        const nameLen = buf.readUInt32BE(20);
        if (!need(24 + nameLen)) return false;
        take(24 + nameLen);
        enableAudio();
        stage = 'messages';
        return true;
      }
      case 'messages':
        return message();
    }
    return false;
  }

  function message() {
    if (!need(1)) return false;
    const type = buf[0];
    if (type === 0) {
      // FramebufferUpdate: we never request pixels, so these only carry pseudo-encoding acks (no payload)
      if (!need(4)) return false;
      const rects = buf.readUInt16BE(2);
      if (!need(4 + rects * 12)) return false;
      for (let i = 0; i < rects; i++) {
        const enc = buf.readInt32BE(4 + i * 12 + 8);
        if (enc >= 0) return fail(`unexpected screen data (encoding ${enc})`), false;
      }
      take(4 + rects * 12);
      return true;
    }
    if (type === 2) { take(1); return true; } // Bell
    if (type === 3) { // ServerCutText
      if (!need(8)) return false;
      const len = buf.readUInt32BE(4);
      if (!need(8 + len)) return false;
      take(8 + len);
      return true;
    }
    if (type === 255) { // QEMU server message
      if (!need(4)) return false;
      const sub = buf[1];
      const op = buf.readUInt16BE(2);
      if (sub !== 1) return fail(`unknown QEMU message ${sub}`), false;
      if (op === 0 || op === 1) {
        take(4);
        flush();
        onEvent({ type: op === 1 ? 'begin' : 'end' });
        return true;
      }
      if (op === 2) {
        if (!need(8)) return false;
        const len = buf.readUInt32BE(4);
        if (!need(8 + len)) return false;
        const data = Buffer.from(take(8 + len).subarray(8));
        pending.push(data);
        pendingBytes += data.length;
        if (pendingBytes >= (AUDIO_FORMAT.rate * 4 * flushMs) / 1000) flush();
        return true;
      }
      return fail(`unknown audio operation ${op}`), false;
    }
    return fail(`unexpected VNC message ${type}`), false;
  }

  sock.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (!closed && step());
  });
  sock.on('error', (e) => fail(e.message));
  sock.on('close', close);
  return { close };
}
