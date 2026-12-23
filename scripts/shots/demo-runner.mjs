// Stands in for the runner on the Mac: answers the web app about the made-up machines, and sends
// their screens to the console. It starts no VMs, reads no folders and only listens on this computer.
import http from 'node:http';
import { createRequire } from 'node:module';
import { HOST, DATA, snapshots, backups, trash, images, sandboxRuns, sandboxLog, commandOutput } from './demo-machines.mjs';

const { WebSocketServer } = createRequire(new URL('../../web/package.json', import.meta.url))('ws');
const GB = 1024 ** 3;

/** machines: from demo-machines.mjs. screens: name -> { png, width, height, rgb }. Returns { port, setScreen, close }. */
export async function startDemoRunner({ machines, screens, token }) {
  const known = new Map(machines.map((m) => [m.vm.id, { ...m, now: { ...m.now } }]));
  // one that is made during a recording (Quick create)
  const machine = (id) => {
    if (!known.has(id)) known.set(id, { vm: { id }, now: { running: false }, use: { cpu: 22, ramMB: 410, diskGB: 1.4, net: 45_000 }, screen: 'login' });
    return known.get(id);
  };
  const viewers = new Set();
  let tick = 0;
  const commands = new Map();

  function stats(ids) {
    tick++;
    const wave = (n) => 1 + 0.22 * Math.sin(tick / 2.3 + n) + 0.13 * Math.sin(tick / 1.1 + 2 * n);
    const vms = {};
    ids.forEach((id, n) => {
      const { vm, now, use } = machine(id);
      vms[id] = { running: !!now.running, diskBytes: (use.diskGB || 1) * GB,
        ...(now.running ? { cpuPct: use.cpu * (vm.cpus || 2) * wave(n), rssMB: use.ramMB + 300, guestMemoryMB: use.ramMB, net: { rxBps: (use.net || 0) * 0.8, txBps: (use.net || 0) * 0.2 } } : {}) };
    });
    return { host: { cpuPct: Math.round(21 * wave(9)), memoryMB: 65536, usedMemoryMB: 30_400, freeMemoryMB: 35_136, cachedMemoryMB: 11_200, memoryPressure: 'normal', load: [2.4, 2.1, 1.9] }, vms };
  }

  const info = { hostname: HOST, hostArch: 'aarch64', platform: 'darwin', cpus: 12, memoryMB: 65536, freeMemoryMB: 35_136, cachedMemoryMB: 11_200, memoryPressure: 'normal', dataDir: DATA, apps: true,
    engines: { qemu: { available: true, swtpm: true, binaries: { aarch64: '/opt/homebrew/bin/qemu-system-aarch64', x86_64: '/opt/homebrew/bin/qemu-system-x86_64' } }, tart: { available: true, rosetta: true } },
    accel: { aarch64: 'hvf', x86_64: 'tcg' }, network: { interfaces: [] }, awake: { supported: true, on: true, active: true } };
  const inUse = { vmsDir: `${DATA}/vms`, isoDir: `${DATA}/isos` };
  const folders = { dataDir: DATA, ...inUse, defaults: inUse, custom: { vmsDir: false, isoDir: false }, available: { vmsDir: true, isoDir: true }, freeBytes: { vmsDir: 612 * GB, isoDir: 612 * GB } };

  function answer(method, url, body) {
    const p = url.pathname;
    const [, id, what = '', more] = p.match(/^\/api\/vms\/(\w+)(?:\/([\w-]+))?(?:\/(.+))?$/) || [];
    if (id) {
      const m = machine(id);
      const act = { start: { running: true, suspended: false, paused: false, pid: 4200 }, stop: { running: false }, suspend: { running: false, suspended: true }, pause: { paused: true }, resume: { paused: false } }[what];
      if (act && method === 'POST') { Object.assign(m.now, act); return { ok: true }; }
      if (what === 'status') return { ...m.now, consoleReady: !!m.now.running, cableConnected: true };
      if (what === 'snapshots') {
        const list = (snapshots[id] ||= []);
        if (method === 'POST' && !more) list.unshift({ name: body.name, created: new Date().toISOString(), live: !!m.now.running, memoryBytes: m.now.running ? 1.2 * GB : 0 });
        return method === 'GET' ? list : { ok: true };
      }
      if (what === 'log') return { serial: '[  OK  ] Started OpenSSH server.\n[  OK  ] Started QEMU Guest Agent.\n[  OK  ] Reached target Multi-User System.\n\nUbuntu 26.04 LTS demo ttyAMA0\n\ndemo login: ' };
      if (what === 'exec' && method === 'POST') { commands.set(id, commandOutput(body.command, m.vm)); return { pid: 1 }; }
      if (what === 'exec') return { done: true, code: 0, output: commands.get(id), truncated: false };
      if (what === 'usb' && method === 'GET') return [];
      if (what === 'health') return { ok: true };
      if (what === 'gpu-driver') return { active: false, installed: false, testSigning: false };
      return { ok: true };
    }
    if (p === '/api/info') return info;
    if (p === '/api/stats') return stats((url.searchParams.get('ids') || '').split(',').filter(Boolean).map((x) => x.split(':')[1]));
    if (p === '/api/storage') return folders;
    if (p === '/api/isos') return { dir: folders.isoDir, available: true, downloads: [], isos: images };
    if (p === '/api/backups') return backups;
    if (p === '/api/backups/check' || p === '/api/storage/check') return { ok: true, freeBytes: 612 * GB };
    if (p === '/api/trash') return { days: 7, items: trash, totalBytes: trash.reduce((n, t) => n + t.bytes, 0) };
    if (p === '/api/sandbox/runs') return sandboxRuns;
    if (/^\/api\/sandbox\/runs\/\w+\/log$/.test(p)) return Number(url.searchParams.get('from')) ? { text: '', next: sandboxLog.length, size: sandboxLog.length } : { text: sandboxLog, next: sandboxLog.length, size: sandboxLog.length };
    if (p === '/api/filechecks' || p === '/api/restarts') return [];
    if (p === '/api/ports/busy') return { busy: [] };
    if (p === '/api/power') return { supported: true, source: 'mains', present: false };
    if (p === '/api/usb/devices') return { available: true, devices: [] };
    if (p === '/api/fs/list') return { path: DATA, parent: null, dirs: ['backups', 'isos', 'vms'], files: [], truncated: false, writable: true, missing: false, sep: '/', roots: [{ label: 'Home', path: DATA }] };
    return { ok: true };
  }

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end('{}'); return; }
    const url = new URL(req.url, 'http://runner');
    const shot = url.pathname.match(/^\/api\/vms\/(\w+)\/screenshot$/);
    if (shot) {
      const m = machine(shot[1]);
      if (!m.now.running) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'image/png' }).end(screens[m.screen].png);
      return;
    }
    let sent = '';
    req.on('data', (c) => { sent += c; }).on('end', () => {
      let body = {};
      try { body = JSON.parse(sent); } catch { /* no body, or a file */ }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer(req.method, url, body)));
    });
  });

  // ---------- the console: a small VNC server that only knows how to show a picture ----------
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const id = req.url.match(/^\/api\/vms\/(\w+)\/vnc/)?.[1];
    if (!id || req.headers.authorization !== `Bearer ${token}`) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => showScreen(ws, id));
  });

  /** Tells the console that this display can follow the window, as the VirtIO GPU's can. */
  function canResize({ width, height }) {
    const b = Buffer.alloc(32); // a rectangle of the kind "ExtendedDesktopSize", with one screen
    b.writeUInt16BE(width, 4);
    b.writeUInt16BE(height, 6);
    b.writeInt32BE(-308, 8);
    b[12] = 1;
    b.writeUInt16BE(width, 24);
    b.writeUInt16BE(height, 26);
    return b;
  }

  function showScreen(ws, id) {
    let held = Buffer.alloc(0), step = 'version', wanted = false, shown = null, shownBefore = false;
    const send = () => {
      const s = screens[machine(id).screen];
      if (!wanted || shown === s) return;
      const start = Buffer.alloc(4); // one update: the whole screen as one raw rectangle
      start.writeUInt16BE(shownBefore ? 1 : 2, 2);
      const h = Buffer.alloc(12);
      h.writeUInt16BE(s.width, 4);
      h.writeUInt16BE(s.height, 6);
      const px = Buffer.alloc(s.width * s.height * 4, 255);
      for (let i = 0, o = 0; i < s.rgb.length; i += 3, o += 4) { px[o] = s.rgb[i]; px[o + 1] = s.rgb[i + 1]; px[o + 2] = s.rgb[i + 2]; }
      ws.send(Buffer.concat([start, ...(shownBefore ? [] : [canResize(s)]), h, px]));
      shownBefore = true;
      wanted = false;
      shown = s;
    };
    /** How long the message at the front of `held` is, or null when that isn't known yet. */
    const length = () => {
      if (step === 'version') return 12;
      if (step === 'security' || step === 'init') return 1;
      const type = held[0];
      if (type === 2) return held.length < 4 ? null : 4 + 4 * held.readUInt16BE(2);
      if (type === 6) return held.length < 8 ? null : 8 + Math.abs(held.readInt32BE(4));
      if (type === 251) return held.length < 8 ? null : 8 + 16 * held[6];
      return { 0: 20, 3: 10, 4: 8, 5: 6 }[type] || held.length; // unknown: skipped
    };
    const take = (msg) => {
      if (step === 'version') { step = 'security'; ws.send(Buffer.from([1, 1])); return; } // one way to sign in: none
      if (step === 'security') { step = 'init'; ws.send(Buffer.alloc(4)); return; }
      if (step === 'init') {
        step = 'ready';
        const s = screens[machine(id).screen], name = Buffer.from('demo');
        const init = Buffer.alloc(24);
        init.writeUInt16BE(s.width, 0);
        init.writeUInt16BE(s.height, 2);
        init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16], 4);
        init.writeUInt32BE(name.length, 20);
        ws.send(Buffer.concat([init, name]));
        return;
      }
      if (msg[0] !== 3) return;
      wanted = true;
      if (!msg[1]) shown = null; // not incremental: the whole screen again
      send();
    };
    ws.on('message', (d) => {
      held = Buffer.concat([held, d]);
      for (let n = held.length ? length() : null; n && held.length >= n; n = held.length ? length() : null) {
        const msg = held.subarray(0, n);
        held = held.subarray(n);
        take(msg);
      }
    });
    ws.on('error', () => {}); // the page went away
    const viewer = { id, send };
    viewers.add(viewer);
    ws.on('close', () => viewers.delete(viewer));
    ws.send(Buffer.from('RFB 003.008\n'));
  }

  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    port: server.address().port,
    setScreen(id, name) {
      if (!screens[name]) throw new Error(`There is no screen called "${name}". There are: ${Object.keys(screens).join(', ')}`);
      machine(id).screen = name;
      for (const v of viewers) if (v.id === id) v.send();
    },
    close() { for (const c of wss.clients) c.terminate(); server.closeAllConnections(); server.close(); },
  };
}
