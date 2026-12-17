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
    sock.on('error', (e) => done(reject, e));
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
    // "quit" closes the socket without a reply sometimes
    sock.on('close', () => {
      if (stage === 2 && execute === 'quit') done(resolve, {});
    });
  });
}
