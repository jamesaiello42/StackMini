import net from 'node:net';

/** Send one QMP command over a unix socket and resolve with its "return" value. */
export function qmp(socketPath, execute, args, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buf = '';
    let stage = 0; // 0 = greeting, 1 = capabilities sent, 2 = command sent
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`QMP ${execute} timed out`));
    }, timeoutMs);
    const done = (fn, v) => {
      clearTimeout(timer);
      sock.end();
      fn(v);
    };
    sock.on('error', (e) => {
      if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') return done(reject, e);
      if (execute === 'quit') done(resolve, {});
      else done(reject, new Error('The VM turned off before it could answer'));
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.event) continue;
        if (stage === 0 && msg.QMP) {
          sock.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n');
          stage = 1;
        } else if (stage === 1 && 'return' in msg) {
          sock.write(JSON.stringify(args ? { execute, arguments: args } : { execute }) + '\n');
          stage = 2;
        } else if (msg.error) {
          return done(reject, new Error(msg.error.desc || 'QMP error'));
        } else if (stage === 2 && 'return' in msg) {
          return done(resolve, msg.return);
        }
      }
    });
    // "quit" closes the socket without a reply sometimes; anything else gets no answer any more
    sock.on('close', () => {
      if (stage === 2 && execute === 'quit') done(resolve, {});
      else done(reject, new Error('The VM turned off before it could answer'));
    });
  });
}

/** A long-lived QMP connection for multi-step operations (e.g. live backups). */
export class QmpSession {
  static open(socketPath, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const s = new QmpSession();
      s.sock = net.connect(socketPath);
      s.buf = '';
      s.pending = [];
      s.events = [];
      s.ready = false;
      const t = setTimeout(() => { s.sock.destroy(); reject(new Error('QMP connect timed out')); }, timeoutMs);
      s.sock.on('error', (e) => { clearTimeout(t); if (!s.ready) reject(e); s.fail(e); });
      s.sock.on('close', () => { s.closed = true; clearTimeout(t); if (!s.ready) reject(new Error('QMP connection closed')); s.fail(new Error('QMP connection closed (QEMU exited)')); });
      s.sock.on('data', (chunk) => {
        s.buf += chunk.toString('utf8');
        let i;
        while ((i = s.buf.indexOf('\n')) >= 0) {
          const line = s.buf.slice(0, i).trim();
          s.buf = s.buf.slice(i + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.QMP) {
            s.sock.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n');
            s.pending.push({ resolve: () => { clearTimeout(t); s.ready = true; resolve(s); }, reject });
          } else if (msg.event) {
            s.events.push(msg);
          } else {
            const p = s.pending.shift();
            if (!p) continue;
            if (msg.error) p.reject(new Error(msg.error.desc || 'QMP error'));
            else p.resolve(msg.return);
          }
        }
      });
    });
  }

  cmd(execute, args) {
    return new Promise((resolve, reject) => {
      // QEMU gone (crashed or quit): fail now rather than wait for a reply that never comes
      if (this.closed) return reject(new Error('QMP connection closed (QEMU exited)'));
      this.pending.push({ resolve, reject });
      this.sock.write(JSON.stringify(args ? { execute, arguments: args } : { execute }) + '\n');
    });
  }

  fail(e) {
    for (const p of this.pending.splice(0)) p.reject(e);
  }

  close() {
    this.sock.end();
  }
}
