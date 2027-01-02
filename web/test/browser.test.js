// The page itself in a real, headless Chrome: real web server, fake runner, made-up VMs.
// Checks what the API tests can't see: layout at phone and desktop widths, script errors, and
// what the page says when the runner or the connection goes away.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome, launch } from './chrome.js';
import { freePort } from './free-port.js';
import { APPS } from '../src/app-catalog.js';
import { MAX_APPS } from '../src/app-rules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-runner-token-123456';
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const GB = 1024 ** 3;
const chrome = findChrome();
if (!chrome && process.env.CI) throw new Error('CI must have Chrome: without it nothing checks the page');

// Every kind of card: [id, what is saved, what the runner says, live numbers]
const VMS = [
  ['aaaa0001', { name: 'Small Linux', os: 'linux' }, { running: true, pid: 41 }, { cpuPct: 1, rssMB: 900, guestMemoryMB: 512, diskBytes: 2 * GB, net: { rxBps: 300_000, txBps: 100_000 } }],
  ['aaaa0002', { name: 'Windows with a very long name that has to fit on a phone as well', os: 'windows', cpus: 16, memoryMB: 131072, diskGB: 2000, notes: 'A long note '.repeat(12), tags: ['production', 'windows', 'long-tag-name'] },
    { running: true, pid: 42 }, { cpuPct: 1600, rssMB: 131072, guestMemoryMB: null, diskBytes: 1999.9 * GB }],
  ['aaaa0003', { name: 'Paused', os: 'linux' }, { running: true, paused: true, pid: 43 }, { cpuPct: 0, rssMB: 4096, guestMemoryMB: 3900, diskBytes: 100.5 * GB }],
  ['aaaa0004', { name: 'Suspended', os: 'linux' }, { running: false, suspended: true }, null],
  ['aaaa0005', { name: 'Stopped', os: 'other', health: { kind: 'agent', action: 'alert', minutes: 45 } }, { running: false }, null],
  ['aaaa0006', { name: 'macOS', os: 'macos', engine: 'tart' }, { running: true, pid: 44 }, { cpuPct: 50, rssMB: 4000, diskBytes: 40 * GB }],
  ['aaaa0007', { name: 'Imported Windows', os: 'windows', arch: 'x86_64', firmware: 'bios', memoryMB: 1024, sourceImage: 'old.vdi' }, { running: false }, null],
  ['aaaa0008', { name: 'On a full drive', os: 'linux' }, { running: true, paused: true, diskError: 'full', pid: 48 }, { cpuPct: 0, rssMB: 2048, guestMemoryMB: null, diskBytes: 30 * GB }],
];

// a week of made-up numbers for one VM, off for a few hours yesterday, and for the Mac
const USED = 'aaaa0001';
const madeUpHistory = () => {
  const step = 5 * 60e3, now = Math.floor(Date.now() / step) * step;
  const rows = (off) => Array.from({ length: 7 * 288 }, (_, i) => now - (7 * 288 - i) * step).map((t, i) => {
    const hours = (now - t) / 3600e3;
    return off && hours > 9 && hours < 13 ? [t, null, null, 14] : [t, 20 + 15 * Math.sin(i / 20) + (i % 7), 1800 + 600 * Math.sin(i / 50), 12 + i / 1000, 3 + 2 * Math.sin(i / 9)];
  });
  return { [USED]: rows(true), host: rows(false).map(([t, cpu, mb]) => [t, cpu, mb * 15, null]) };
};

let runner, web, dataDir, browser, page;
let runnerDown = false;
let longNames = null; // of a backup and a deleted machine
let runnerDelay = 0; // ms
const awake = { supported: true, on: true, active: true };
let health = { ok: true };
let oldUsbCapture = false;

let commandPolls = 0;
const groupCalls = [];
let drivers = false; // is virtio-win.iso in the library?
const snaps = [{ name: `before-${'x'.repeat(33)}`, created: '2026-03-01T10:00:00.000Z', live: true, memoryBytes: GB }];
let containersOut = null; // what the command that looks at the containers prints
const offSnaps = []; // of a VM that is off
const restores = []; // of that one: only its disks?
let serialLog = 'login: first line';
let lastCommand = '';
let updateScript = false; // the last command looked for updates
const checks = []; // file checks
const sandboxRuns = [];
const usbDevices = []; // plugged into the Mac
const folder = { missing: false, truncated: false }; // what the folder picker is told
const refused = new Set(); // ids of tests the runner won't delete
function runnerAnswer(url, method, body) {
  const [, execId, pid] = url.pathname.match(/^\/api\/vms\/(\w+)\/exec(?:\/(\d+))?$/) || [];
  if (execId && !pid) lastCommand = body?.command || '';
  if (execId && pid && containersOut) return { done: true, code: 0, output: /docker inspect/.test(lastCommand) ? containersOut : /cat code/.test(lastCommand) ? '0\nStarted.' : '', truncated: false };
  if (execId && !pid) { updateScript = /manager=apt/.test(body?.command); return { pid: 9 }; }
  if (execId && updateScript) return { done: true, code: 0, output: 'manager=apt\ncount=12\nsecurity=3', truncated: false };
  if (execId) return ++commandPolls < 4 ? { done: false } : { done: true, code: execId === 'aaaa0002' ? 1 : 0, output: `<b>hello</b> from ${execId} ${'long-line-'.repeat(60)}`, truncated: false };
  if (method === 'POST' && /\/(start|stop|suspend)$/.test(url.pathname)) groupCalls.push(url.pathname.split('/').slice(3).join(' '));
  if (url.pathname === '/api/awake' && method === 'PUT') return Object.assign(awake, { on: !awake.on, active: !awake.on });
  const id = url.pathname.match(/^\/api\/vms\/(\w+)\//)?.[1];
  const vm = VMS.find((v) => v[0] === id);
  if (url.pathname.endsWith('/status') && vm) return vm[2];
  if (url.pathname === '/api/vms/aaaa0001/snapshots') return snaps;
  if (url.pathname === '/api/vms/aaaa0005/snapshots' && offSnaps.length) return offSnaps;
  if (url.pathname === '/api/vms/aaaa0005/snapshots/awake/restore') {
    restores.push(body?.disksOnly === true);
    return body?.disksOnly ? { ok: true, live: false } : { status: 409, error: "The VM's memory in this snapshot can't be loaded. QEMU 10.2 made it, and this is QEMU 11.0." };
  }
  if (url.pathname.endsWith('/log') && vm) return { serial: serialLog, command: 'qemu-system-aarch64 -name x' };
  if (/\/(snapshots|usb)$/.test(url.pathname)) return [];
  if (url.pathname === '/api/info') return { hostname: 'test-mac', hostArch: 'aarch64', platform: 'darwin', cpus: 10, memoryMB: 65536, freeMemoryMB: 20000, dataDir,
    engines: { qemu: { available: true, binaries: { aarch64: '/opt/homebrew/bin/qemu-system-aarch64', x86_64: '/opt/homebrew/bin/qemu-system-x86_64' }, swtpm: true }, tart: { available: true } }, accel: { aarch64: 'hvf', x86_64: 'tcg' }, network: { interfaces: [] }, awake, oldUsbCapture };
  if (url.pathname === '/api/stats') {
    return { host: { cpuPct: 12, memoryMB: 65536, usedMemoryMB: 40000, freeMemoryMB: 25536, cachedMemoryMB: 9000, load: [1.2, 1.1, 1] },
      vms: Object.fromEntries(VMS.filter((v) => v[3]).map((v) => [v[0], { running: v[2].running, ...v[3] }])) };
  }
  if (url.pathname === '/api/isos') return { dir: dataDir, available: true, downloads: [], badNames: ['My <b>very</b> long Windows 11 installer name (1).iso'], isos: [{ name: 'a-long-installer-name-24.04.1-live-server-arm64.iso', size: 3 * GB, kind: 'iso' }, { name: 'Win11_25H2_English_Arm64.iso', size: 5 * GB, kind: 'iso' }, { name: 'from-virtualbox.ova', size: GB, kind: 'appliance' }, ...(drivers ? [{ name: 'virtio-win.iso', size: GB, kind: 'iso' }] : [])] };
  if (url.pathname === '/api/power') return { supported: true, source: 'ups', percent: 80, present: true };
  if (url.pathname.endsWith('/health')) return health;
  if (url.pathname === '/api/usb/devices') return { available: true, devices: usbDevices };
  if (url.pathname === '/api/ports/busy') return { busy: [] };
  if (url.pathname === '/api/storage') return { vmsDir: `${dataDir}/vms`, isoDir: `${dataDir}/isos`, custom: { vmsDir: false, isoDir: false }, defaults: { vmsDir: `${dataDir}/vms`, isoDir: `${dataDir}/isos` }, available: { vmsDir: true, isoDir: true }, freeBytes: {} };
  if (url.pathname === '/api/appliances/inspect') return { name: 'From VirtualBox', os: 'linux', arch: 'x86_64', firmware: 'uefi', tpm: false, cpus: 2, memoryMB: 4096, disks: [{ file: 'a.vmdk', sizeGB: 40 }], notes: '' };
  if (url.pathname === '/api/fs/list') return { path: dataDir, parent: '/tmp', dirs: ['vms', 'isos'], files: [], writable: true, ...folder, sep: '/', roots: [{ label: 'Home', path: '/Users/me' }] };
  if (url.pathname === '/api/trash') return { days: 7, items: longNames ? [{ key: 'aaaa0099-1767225600000', id: 'aaaa0099', name: longNames, deletedAt: new Date().toISOString(), purgeAt: new Date().toISOString(), available: true, bytes: GB }] : [], totalBytes: 0 };
  const [, testId] = (method === 'DELETE' && url.pathname.match(/^\/api\/(?:filechecks|sandbox\/runs)\/(\w+)$/)) || [];
  if (testId) {
    if (refused.has(testId)) return { status: 409, error: 'Cancel the run first' };
    for (const l of [checks, sandboxRuns]) { const i = l.findIndex((x) => x.id === testId); if (i >= 0) l.splice(i, 1); }
    return { ok: true };
  }
  if (url.pathname === '/api/filechecks') return checks;
  if (url.pathname.startsWith('/api/filechecks/') && url.pathname.endsWith('/live')) {
    const { live, ...run } = checks[0];
    return { run, live: run.final ? null : live, now: new Date().toISOString(), reporting: false, log: '12:00:00 Booted: Windows\n12:00:05 Opened it' };
  }
  if (url.pathname.startsWith('/api/filechecks/')) return checks[0];
  if (url.pathname === '/api/sandbox/runs') return sandboxRuns;
  if (url.pathname === '/api/backups') return longNames ? [{ path: 'w-aaaa0099/2026-03-01T10-00-00', vmId: 'aaaa0099', vmName: longNames, os: 'linux', createdAt: '2026-03-01T10:00:00.000Z', sizeBytes: GB }] : [];
  return { ok: true };
}

before(async () => {
  if (!chrome) return;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmmbrowser_with_a_long_name_that_has_no_place_to_break_the_line_'));
  fs.writeFileSync(path.join(dataDir, 'vms.json'), JSON.stringify({ vms: VMS.map(([id, vm]) => ({
    id, engine: 'qemu', arch: 'aarch64', cpus: 2, memoryMB: 4096, diskGB: 20, firmware: 'uefi', portForwards: [], createdAt: '2026-01-01T00:00:00.000Z', ...vm })) }));
  fs.writeFileSync(path.join(dataDir, 'history.json'), JSON.stringify(madeUpHistory()));
  runner = http.createServer((req, res) => {
    if (runnerDown) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"The runner is stopping"}'); }
    let sent = '';
    req.on('data', (c) => (sent += c)).on('end', () => setTimeout(() => {
      const answer = runnerAnswer(new URL(req.url, 'http://runner'), req.method, sent.startsWith('{') ? JSON.parse(sent) : null);
      res.writeHead(answer?.error ? answer.status : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    }, runnerDelay));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => runner.once('listening', r));
  web = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, RUNNER_URL: `http://127.0.0.1:${runner.address().port}`, RUNNER_TOKEN: TOKEN, ADMIN_PASSWORD: 'secret' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  browser = await launch(chrome);
  page = browser.page;
  await page.size(1280, 900);
  await page.goto(BASE);
  await page.until('the sign-in form', () => !document.querySelector('#login').classList.contains('hidden'));
  await page.run(() => {
    document.querySelector('[name=password]').value = 'secret';
    document.querySelector('#login-form button[type=submit]').click();
  });
  await page.until('the VM cards with their numbers', (n) => document.querySelectorAll('.vm-card').length === n && document.querySelector('.live-stats')?.textContent.includes('Disk'), VMS.length);
});

after(async () => {
  web?.kill();
  runner?.closeAllConnections();
  runner?.close();
  await browser?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A browser check. Without Chrome on this computer it is reported as skipped; CI always has one. */
const check = (name, fn) => test(name, async (t) => {
  if (!chrome) return t.skip('no Chrome, Chromium or Edge installed');
  await fn(t);
});

const open = async (hash, title) => {
  await page.run((h) => { location.hash = h; }, hash);
  await page.until(`the page ${hash} (script errors: ${page.problems.join('; ') || 'none'})`, (want) => document.querySelector('#view h1')?.textContent.includes(want), title);
};
const api = (id, body) => page.run((v, b) => fetch(`/api/vms/${v}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: JSON.stringify(b) }).then((r) => r.status), id, body);
const settle = () => page.run(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(true))); }));

check('a VM frozen by a full drive says so on its card and its page, and offers Resume', async () => {
  await open('#/', 'Machines');
  const card = await page.until('its card', () => document.querySelector('.vm-card[data-id=aaaa0008]')?.textContent);
  assert.match(card, /Frozen: drive full/);
  assert.match(card, /Resume/);
  await open('#/vm/aaaa0008', 'On a full drive');
  assert.match(await page.run(() => document.querySelector('#view').textContent), /Free some space on the drive, then click Resume/);
});

check("a bridged VM's page shows how to connect as soon as its address is known, and follows it", async () => {
  const status = VMS.find((v) => v[0] === 'aaaa0005')[2];
  const command = (want) => page.until(`the SSH box with ${want}`, (w) => (document.querySelector('#ssh-box')?.textContent.match(/ssh \S+@\S+?(?=Copy)/)?.[0] ?? null) === w, want);
  assert.equal(await api('aaaa0005', { network: { mode: 'bridged' } }), 200);
  try {
    await page.size(1280, 900);
    Object.assign(status, { running: true, pid: 45 });
    await open('#/vm/aaaa0005', 'Stopped');
    await page.until('the wait for an address', () => document.querySelector('#vm-head').textContent.includes('looking for IP'));
    await command(null);
    // the page stays open from here on
    status.ip = '192.0.2.10';
    await command('ssh user@192.0.2.10');
    await page.run(() => { navigator.clipboard.writeText = async (x) => { window.copied = x; }; document.querySelector('#copy-ssh').click(); });
    await page.until('the copied command', () => window.copied === 'ssh user@192.0.2.10');
    status.ip = '192.0.2.11';
    await command('ssh user@192.0.2.11');
    delete status.ip;
    await command(null);
  } finally {
    delete status.pid;
    delete status.ip;
    status.running = false;
    await api('aaaa0005', { network: { mode: 'nat' } });
  }
});

check("a VM's page: text you selected in the log stays selected, and buttons stay the same ones, while nothing new comes in", async () => {
  await open('#/vm/aaaa0001', 'Small Linux');
  await page.until('the log', () => document.querySelector('#log').textContent === 'login: first line');
  await page.run(() => {
    window.firstTab = document.querySelector('#log-tabs button');
    window.addLink = document.querySelector('.link-add button');
    getSelection().selectAllChildren(document.querySelector('#log'));
  });
  await new Promise((r) => setTimeout(r, 5000)); // the page refreshes every 4 seconds
  assert.deepEqual(await page.run(() => [getSelection().toString(), window.firstTab.isConnected, window.addLink.isConnected]), ['login: first line', true, true]);
  serialLog += ' and a second one';
  await page.until('what is new', () => /and a second one/.test(document.querySelector('#log').textContent));
  await page.run(() => document.querySelector('#log-tabs [data-k=command]').click());
  await page.until('the other log', () => /qemu-system/.test(document.querySelector('#log').textContent) && document.querySelector('#log-tabs .primary').dataset.k === 'command');
  assert.deepEqual(page.problems, []);
});

check('VM cards: two lines of numbers and one row of buttons, at every width', async () => {
  await open('#/', 'Machines');
  await page.until('the numbers', () => document.querySelector('.live-stats')?.textContent.includes('Disk'));
  for (const width of [360, 390, 430, 700, 820, 1024, 1280, 1700]) {
    await page.size(width, 900, width < 760);
    await settle();
    const wrong = await page.run(() => {
      const out = [];
      const shown = (el) => el.getClientRects().length > 0;
      // things on one line overlap vertically; count the separate lines
      const lines = (els) => {
        const rows = [];
        for (const r of els.filter(shown).map((el) => el.getBoundingClientRect()).sort((a, b) => a.top - b.top)) {
          const row = rows[rows.length - 1];
          if (row && r.top < row.bottom - 2) row.bottom = Math.max(row.bottom, r.bottom); else rows.push({ bottom: r.bottom });
        }
        return rows.length;
      };
      for (const card of document.querySelectorAll('.vm-card')) {
        const name = card.querySelector('.vm-name').textContent.slice(0, 20);
        const box = card.getBoundingClientRect();
        const buttons = lines([...card.querySelector('.btn-row').children]);
        if (buttons !== 1) out.push(`${name}: buttons on ${buttons} lines`);
        const stats = lines([...(card.querySelector('.live-stats')?.children || [])]);
        if (stats > 2) out.push(`${name}: numbers on ${stats} lines`);
        for (const el of card.querySelectorAll('*')) {
          const r = el.getBoundingClientRect();
          if (shown(el) && r.right > box.right + 1 && !el.closest('.ssh-line, .vm-notes, .vm-name')) { out.push(`${name}: ${el.className || el.tagName} sticks out by ${Math.round(r.right - box.right)} px`); break; }
        }
      }
      return out;
    });
    assert.deepEqual(wrong, [], `at ${width} px`);
  }
});

check('every page opens without script errors and fits the screen, on a phone and a desktop', async () => {
  for (const [width, phone] of [[390, true], [430, true], [800, false], [1280, false]]) {
    await page.size(width, 844, phone);
    for (const [hash, title] of [['#/', 'Machines'], ['#/isos', 'mage'], ['#/sandbox', 'andbox'], ['#/host', 'Host'], ['#/space', 'Storage'], ['#/settings', 'ettings'],
      ['#/vm/aaaa0002', 'Windows with'], ['#/vm/aaaa0005', 'Stopped'], ['#/vm/aaaa0006', 'macOS'], ['#/vm/aaaa0008', 'On a full drive']]) {
      await open(hash, title);
      await settle();
      const wide = await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(wide <= 0, `${hash} is ${wide} px wider than a ${width} px screen`);
    }
  }
  assert.deepEqual(page.problems, []);
});

check('a new share link shows a short address to type, which fits on a phone', async () => {
  for (const width of [390, 1100]) {
    await page.size(width, 844, width < 700);
    await open('#/', 'Machines');
    await open('#/vm/aaaa0001', 'Small Linux');
    await page.until('the Share button', () => !!document.querySelector('#share-new'));
    await page.click('#share-new');
    await page.click('#share-go');
    await page.until('the short address', () => !!document.querySelector('#share-typed'));
    const [text, right] = await page.run(() => { const e = document.querySelector('#share-typed'); return [e.textContent, e.getBoundingClientRect().right]; });
    assert.match(text, new RegExp(`^127\\.0\\.0\\.1:${PORT}/s/\\w{4}-\\w{4}$`));
    assert.ok(right <= width, 'inside the window');
    await page.run(async () => { document.querySelector('[data-close]').click(); await fetch('/api/shares/revoke-all', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: '{"vmId":"aaaa0001"}' }); });
  }
  assert.deepEqual(page.problems, []);
});

check('long names without spaces don\'t make Settings or a machine\'s page wider than the window', async () => {
  const name = 'W'.repeat(60);
  longNames = name;
  const made = await page.run(async (n) => {
    const ask = async (m, p, b) => (await fetch(p, { method: m, headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: JSON.stringify(b) })).json();
    return [(await ask('POST', '/api/tokens', { name: n })).id, (await ask('POST', '/api/vms/aaaa0001/shares', { label: n, minutes: 60 })).id];
  }, name);
  try {
    assert.ok(made.every(Boolean), 'made them');
    for (const width of [820, 1100]) {
      await page.size(width, 844, false);
      for (const [hash, title, times] of [['#/settings', 'ettings', 4], ['#/vm/aaaa0001', 'Small Linux', 1]]) {
        await open('#/', 'Machines');
        await open(hash, title);
        await page.until('the names', (n, k) => [...document.querySelectorAll('td.name')].filter((x) => x.textContent.includes(n)).length >= k, name, times);
        assert.equal(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${hash} at ${width} px`);
      }
    }
    // a dialog with it in its title, on a phone: its buttons were off the screen
    await page.size(390, 844, true);
    const at = await page.run(async (n) => {
      const { modal, nameFor } = await import('/common.js');
      const m = modal(`Clone ${n}`, `<p>${n}</p>`, '<button class="btn">Clone</button>');
      const right = Math.max(...[...m.root.querySelectorAll('button')].map((b) => b.getBoundingClientRect().right));
      m.close();
      return [right <= 390, nameFor(n, '(restored)').length, nameFor('Web', 'copy')];
    }, name);
    assert.deepEqual(at, [true, 64, 'Web copy'], 'and the names it suggests are allowed');
  } finally {
    longNames = null;
    await page.run(async ([t, s]) => { for (const p of [`/api/tokens/${t}`, `/api/shares/${s}`]) await fetch(p, { method: 'DELETE', headers: { 'x-vmm': '1' } }); }, made);
  }
});

check('phone: the first machine is on the first screen, and its buttons stay the same ones while nothing changes', async () => {
  await page.size(390, 844, true);
  await open('#/settings', 'ettings');
  await open('#/', 'Machines');
  await page.until('the cards and the figures', () => document.querySelector('.vm-card') && document.querySelector('.host-strip .stat'));
  await settle();
  assert.ok(await page.run(() => document.querySelector('.vm-card').getBoundingClientRect().top) < 420, 'the first card starts in the top half');
  assert.equal(await page.run(() => [...document.querySelectorAll('.page-head .btn')].filter((b) => b.getClientRects().length).map((b) => Math.round(b.getBoundingClientRect().top)).filter((y, i, all) => y !== all[0]).length), 0, 'one row of buttons');
  assert.equal(await page.run(() => getComputedStyle(document.querySelector('#runner-pill')).display), 'block', 'a flex box cuts a long name off without "…"');
  await page.run(() => { window.firstButton = document.querySelector('.vm-card .btn'); window.firstChip = document.querySelector('[data-chip]'); });
  await new Promise((r) => setTimeout(r, 6000)); // the list refreshes every 5 seconds
  assert.ok(await page.run(() => window.firstButton.isConnected), 'the same button after a refresh');
  assert.ok(await page.run(() => window.firstChip.isConnected), 'and the same tag');
  VMS[4][2].running = true;
  try {
    await page.until('a machine that started elsewhere', () => document.querySelector('.vm-card[data-id=aaaa0005] .status').textContent.includes('Running'));
  } finally { VMS[4][2].running = false; }
  await page.until('and stopped again', () => document.querySelector('.vm-card[data-id=aaaa0005] .status').textContent.includes('Stopped'));
  assert.deepEqual(page.problems, []);
});

check('image library: images for the other kind of processor are folded away', async () => {
  await open('#/isos', 'mage');
  const seen = await page.until('the catalog', () => document.querySelector('#catalog .cat-item') && {
    main: document.querySelector('#catalog').textContent.includes('emulated'),
    other: [...document.querySelectorAll('#catalog-other .cat-item')].every((c) => c.textContent.includes('emulated')),
    some: document.querySelectorAll('#catalog-other .cat-item').length > 0,
    open: document.querySelector('#other-arch').open,
  });
  assert.deepEqual(seen, { main: false, other: true, some: true, open: false });
});

check('image library: a file that must be renamed first is not left out without a word', async () => {
  await open('#/isos', 'mage');
  const note = await page.until('the note', () => document.querySelector('#iso-rows .warn')?.textContent);
  assert.match(note, /Rename these files.*My <b>very<\/b> long Windows 11 installer name \(1\)\.iso/);
});

check('phone: space inside a VM, the health check, a power cut, and a network graph only when it is known', async () => {
  await page.size(390, 844, true);
  const st = VMS.find((v) => v[0] === 'aaaa0001')[2];
  st.space = [{ mount: '/srv/a-folder-with-a-very-long-name-that-has-no-place-to-break-the-line', totalBytes: 50 * GB, freeBytes: 2 * GB, low: true }, { mount: '/', totalBytes: 100 * GB, freeBytes: 60 * GB, low: false }];
  try {
    await open('#/', 'Machines');
    await page.until('the tag', () => /nearly full/.test(document.querySelector('.vm-card[data-id=aaaa0001]')?.textContent));
    await open('#/vm/aaaa0001', 'Small Linux');
    assert.match(await page.run(() => document.querySelector('#vm-space').textContent), /Nearly full: 2 GB free of 50.*60 GB free of 100/s);
    await page.run(() => {
      const kind = document.querySelector('[name=hkind]');
      kind.value = 'agent';
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.deepEqual(await page.run(() => ['#health-more', '#health-web', '#health-restart'].map((s) => document.querySelector(s).classList.contains('hidden'))), [false, true, true]);
    await page.run(() => document.querySelector('#health-card button').click());
    await page.until('the answer', () => /It answers/.test(document.querySelector('#health-now').textContent));
    await page.until('that no message will come', () => /Alerts are off/.test(document.querySelector('#health-alerts').textContent));
    assert.equal(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await open('#/vm/aaaa0005', 'Stopped');
    assert.equal(await page.run(() => document.querySelector('[name=hminutes]').value), '45', 'a wait that a script chose stays');
    await open('#/vm/aaaa0003', 'Paused');
    await page.until('what the network graph needs', () => { const c = document.querySelectorAll('.us-chart')[3]; return /needs the guest agent/.test(c?.textContent) && getComputedStyle(c.querySelector('.us-plot')).display === 'none'; });
    await open('#/host', 'Host');
    await page.until('the UPS', () => /runs on its UPS now, 80% left/.test(document.querySelector('#battery-now')?.textContent));
    await page.run(() => { document.querySelector('[name=bat-minutes]').value = '9'; document.querySelector('#battery-form button').click(); });
    const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).settings?.battery;
    for (let i = 0; i < 50 && !saved(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(saved(), { on: false, minutes: 9, percent: 30, resume: true });
    assert.equal(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    assert.deepEqual(page.problems, []);
  } finally { delete st.space; }
});

check('phone: a favourite on top, a timer, automatic snapshots, and the activity page', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  const first = () => page.run(() => document.querySelector('.vm-card').dataset.id);
  await page.until('the cards', () => document.querySelector('[data-fav=aaaa0005]'));
  assert.equal(await first(), 'aaaa0001');
  await page.run(() => document.querySelector('[data-fav=aaaa0005]').click());
  await page.until('it on top', () => document.querySelector('.vm-card').dataset.id === 'aaaa0005' && document.querySelector('.fav.on'));
  await page.run(() => document.querySelector('[data-fav=aaaa0005]').click());
  await page.until('it back in its place', () => document.querySelector('.vm-card').dataset.id === 'aaaa0001');

  await open('#/vm/aaaa0001', 'Small Linux');
  assert.deepEqual(await page.run(() => [...document.querySelector('#timer-does').options].map((o) => o.value)), ['suspend', 'shutdown']);
  await page.run(() => { document.querySelector('#timer-after').value = '120'; document.querySelector('#timer-set').click(); });
  await page.until('the timer', () => /Timer: suspends at/.test(document.querySelector('#timer-box').textContent));
  await open('#/', 'Machines');
  await page.until('the timer on the card', () => /⏳ off/.test(document.querySelector('.vm-card[data-id=aaaa0001]')?.textContent));
  await open('#/vm/aaaa0001', 'Small Linux');
  await page.run(() => document.querySelector('#timer-cancel').click());
  await page.until('no timer', () => document.querySelector('#timer-set'));
  await open('#/', 'Machines');
  await page.until('the ⋯ button', () => document.querySelector('.vm-card[data-id=aaaa0001] .more-btn'));
  await page.run(() => document.querySelector('.vm-card[data-id=aaaa0001] .more-btn').click());
  await page.run(() => [...document.querySelectorAll('.sheet-item')].find((b) => /Timer/.test(b.textContent)).click());
  assert.equal(await page.run(() => { const m = document.querySelector('.modal'); return m.scrollWidth - m.clientWidth; }), 0);
  await page.run(() => document.querySelector('.modal #timer-set').click());
  await page.until('the timer on the card, and the box closed', () => !document.querySelector('.modal') && /⏳ off/.test(document.querySelector('.vm-card[data-id=aaaa0001]')?.textContent));
  await page.run(() => document.querySelector('.vm-card[data-id=aaaa0001] [data-act=timer]').click());
  await page.run(() => document.querySelector('.modal #timer-cancel').click());
  await page.until('it to be gone again', () => !document.querySelector('.modal') && !/⏳ off/.test(document.querySelector('.vm-card[data-id=aaaa0001]')?.textContent));
  await open('#/vm/aaaa0001', 'Small Linux');

  await page.run(() => {
    document.querySelector('#auto-snap').open = true;
    const how = document.querySelector('[name=sschedule]');
    how.value = 'daily';
    how.dispatchEvent(new Event('change'));
    document.querySelector('#auto-snap-save').click();
  });
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'aaaa0001');
  for (let i = 0; i < 50 && !saved().autoSnap; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([saved().autoSnap.schedule, saved().autoSnap.keep], ['daily', 3]);

  fs.appendFileSync(path.join(dataDir, 'audit.log'), `${JSON.stringify({ at: new Date().toISOString(), action: 'crash', vmId: 'aaaa0002', vmName: '<img src=x onerror=alert(1)> with-a-very-long-name-that-has-no-place-to-break', source: 'web app', ip: null })}\n`);
  await open('#/activity', 'Activity');
  const crash = await page.until('the crash', () => [...document.querySelectorAll('.act-row')].find((r) => r.textContent.includes('Crashed'))?.textContent);
  assert.match(crash, /<img src=x/, 'shown as text');
  assert.equal(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  await open('#/activity/aaaa0002', 'Activity');
  await page.until('whose it is', () => document.querySelector('.sub a[href="#/vm/aaaa0002"]') && document.querySelector('.act-row') && !document.querySelector('.act-row b'));
  await open('#/activity', 'Activity');
  await page.until('all of it', () => document.querySelector('.act-row b'));
  await page.run(() => { const f = document.querySelector('#act-search'); f.value = 'nothing like it'; f.dispatchEvent(new Event('input')); });
  assert.match(await page.run(() => document.querySelector('#act-all').textContent), /Nothing matches/);
  assert.deepEqual(page.problems, []);
});

check('phone: a strip under the top bar jumps to each card of a long page', async () => {
  await page.size(390, 844, true);
  for (const [hash, title, name] of [['#/vm/aaaa0001', 'Small Linux', 'Backups'], ['#/settings', 'ettings', 'Storage locations'], ['#/sandbox', 'andbox', 'Test templates']]) {
    await open(hash, title);
    await page.until(`the button for ${name}`, (n) => [...document.querySelectorAll('.jump button')].some((b) => b.textContent === n), name);
    const names = await page.run(() => [[...document.querySelectorAll('.jump button')].map((b) => b.textContent), [...document.querySelectorAll('#view h2')].filter((h) => h.getClientRects().length).map((h) => h.textContent.trim())]);
    assert.deepEqual(names[0], names[1], 'one button per card');
    await page.run((n) => [...document.querySelectorAll('.jump button')].find((b) => b.textContent === n).click(), name);
    await page.until(`${name} right under the strip, and marked`, (n) => {
      const strip = document.querySelector('.jump').getBoundingClientRect();
      const head = [...document.querySelectorAll('#view h2')].find((h) => h.textContent.trim() === n).getBoundingClientRect();
      const bar = document.querySelector('.sidebar').getBoundingClientRect();
      return Math.abs(strip.top - bar.bottom) <= 2 && head.top >= strip.bottom && head.top < strip.bottom + 60 && document.querySelector('.jump .on')?.textContent === n;
    }, name);
  }
  await page.size(1280, 900);
  assert.equal(await page.run(() => document.querySelector('.jump').getClientRects().length), 0, 'a wide screen has no strip');
  assert.deepEqual(page.problems, []);
});

check('phone: a jump still ends at its card when a card above it loads late', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  await open('#/settings', 'ettings');
  await page.until('the button', () => [...document.querySelectorAll('.jump button')].some((b) => b.textContent === 'Storage locations'));
  await page.run(() => {
    [...document.querySelectorAll('.jump button')].find((b) => b.textContent === 'Storage locations').click();
    const first = document.querySelector('.jump ~ .section, .jump ~ .card, .jump ~ .grid2 .card');
    for (const ms of [30, 120, 400]) setTimeout(() => { const d = document.createElement('div'); d.style.height = '300px'; first.append(d); }, ms);
  });
  await new Promise((r) => setTimeout(r, 600));
  await page.until('Storage locations right under the strip', () => {
    const strip = document.querySelector('.jump').getBoundingClientRect();
    const head = [...document.querySelectorAll('#view h2')].find((h) => h.textContent.trim() === 'Storage locations').getBoundingClientRect();
    return head.top >= strip.bottom && head.top < strip.bottom + 60 && document.querySelector('.jump .on')?.textContent === 'Storage locations';
  });
  await open('#/', 'Machines');
  await page.size(1280, 900);
});

check('settings that did not load are not saved over what is there', async () => {
  const saves = () => page.run(() => ['#st-form', '#bk-form', '#alerts-form'].map((f) => document.querySelector(`${f} button.primary`)?.disabled));
  await open('#/', 'Machines');
  await page.run(() => {
    const real = window.fetch;
    window.fetch = (url, ...more) => (/\/api\/(storage|settings|alerts)$/.test(String(url)) ? Promise.resolve(new Response('{"error":"The runner is not answering"}', { status: 502, headers: { 'content-type': 'application/json' } })) : real(url, ...more));
    window.fetchAgain = () => { window.fetch = real; };
  });
  await open('#/settings', 'ettings');
  await page.until('why', () => ['#st-msg', '#bk-msg', '#al-last'].every((x) => /not answering/.test(document.querySelector(x).textContent)));
  assert.deepEqual(await saves(), [true, true, true], 'empty folders would be saved as the default ones');
  await page.run(() => window.fetchAgain());
  await open('#/', 'Machines');
  await open('#/settings', 'ettings');
  await page.until('they can be saved', () => ['#st-form', '#bk-form', '#alerts-form'].every((f) => document.querySelector(`${f} button.primary`).disabled === false));
});

check('Save stays in sight while settings have changes that are not saved, and Discard drops them', async () => {
  await page.size(390, 844, true);
  await open('#/settings', 'ettings');
  await open('#/vm/aaaa0005', 'Stopped');
  const type = (value) => page.run((x) => {
    const f = document.querySelector('#settings [name=notes]');
    f.value = x;
    f.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  const row = () => page.run(() => {
    window.scrollTo(0, 0);
    const save = document.querySelector('#settings [type=submit]').getBoundingClientRect();
    const tabs = document.querySelector('nav').getBoundingClientRect();
    return { changed: document.querySelector('#settings').classList.contains('changed'), seen: save.top > 0 && save.bottom <= tabs.top };
  });
  assert.deepEqual(await row(), { changed: false, seen: false }, 'nothing changed yet');
  await type('something new');
  assert.deepEqual(await row(), { changed: true, seen: true });
  await type('');
  assert.deepEqual(await row(), { changed: false, seen: false }, 'changed back by hand');
  await type('something new');
  await page.run(() => document.querySelector('#discard').click());
  await page.until('the saved notes again', () => document.querySelector('#settings [name=notes]')?.value === '' && !document.querySelector('#settings.changed'));
  await type('kept');
  await page.run(() => document.querySelector('#settings [type=submit]').click());
  await page.until('it to be saved', () => !document.querySelector('#settings.changed'));
  await page.run(() => { document.querySelector('#settings [name=autostart]').click(); });
  await page.until('a tick to count as a change', () => !!document.querySelector('#settings.changed'));
  assert.deepEqual(page.problems, []);
});

check('Save sends only what was changed: ports that changed elsewhere stay, and a note is saved while the VM is on', async () => {
  const st = VMS.find((v) => v[0] === 'aaaa0001')[2];
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'aaaa0001');
  const elsewhere = (body) => page.run((b) => fetch('/api/vms/aaaa0001', { method: 'PATCH', headers: { 'x-vmm': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.status), body);
  await open('#/', 'Machines');
  await open('#/vm/aaaa0001', 'Small Linux');
  const notes = saved().notes;
  st.running = false;
  assert.equal(await elsewhere({ portForwards: [{ proto: 'tcp', host: 8099, guest: 99 }], tags: ['elsewhere'] }), 200);
  st.running = true;
  await page.fill('#settings [name=notes]', 'typed while it is on');
  await page.click('#settings [type=submit]');
  await page.until('it to be saved', () => !document.querySelector('#settings.changed'));
  assert.equal(saved().notes, 'typed while it is on');
  assert.deepEqual([saved().portForwards.map((f) => f.host), saved().tags], [[8099], ['elsewhere']]);
  // hardware that is changed here still needs the VM to be off
  await page.fill('#settings [name=cpus]', '3');
  await page.click('#settings [type=submit]');
  await page.until('the refusal', () => /Stop the VM before changing its hardware/.test(document.body.innerText));
  st.running = false;
  assert.equal(await elsewhere({ portForwards: [], tags: [], notes: notes || '' }), 200);
  st.running = true;
  await open('#/', 'Machines');
});

check("a VM's page says what is wrong while it is, and a discarded saved state lets go of its discs", async () => {
  const full = VMS.find((v) => v[0] === 'aaaa0008')[2], suspended = VMS.find((v) => v[0] === 'aaaa0004')[2];
  try {
    delete full.diskError;
    await open('#/vm/aaaa0008', 'On a full drive');
    // the page stays open from here on
    full.diskError = 'full';
    await page.until('the full drive', () => /Free some space on the drive/.test(document.querySelector('#view').textContent));
    delete full.diskError;
    await page.until('it to be gone', () => !/Free some space on the drive/.test(document.querySelector('#view').textContent));

    await page.run(() => { window.kept = document.querySelector('#vm-head button'); });
    full.noAddress = true;
    await page.until('the address', () => /has no network address/.test(document.querySelector('#state-notices').textContent));
    assert.equal(await page.run(() => window.kept.isConnected), true, 'the buttons at the top stay while nothing about them changed, or a tap is lost');

    await open('#/vm/aaaa0004', 'Suspended');
    await page.until('its locked discs', () => document.querySelector('[data-slot=iso] [data-insert]')?.disabled && document.querySelector('#snap-take').disabled);
    suspended.suspended = false;
    await page.until('its discs and snapshots again', () => !document.querySelector('[data-slot=iso] [data-insert]').disabled && !document.querySelector('#snap-take').disabled);
    assert.deepEqual(page.problems, []);
  } finally {
    delete full.noAddress;
    full.diskError = 'full';
    suspended.suspended = true;
    await open('#/', 'Machines');
  }
});

check("a VM's cards follow when it starts and stops, and what is typed on the page stays", async () => {
  const linux = VMS.find((v) => v[0] === 'aaaa0001')[2], windows = VMS.find((v) => v[0] === 'aaaa0002')[2];
  const saved = (id) => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === id);
  usbDevices.push({ vendorId: '2341', productId: '0043', name: 'Arduino Uno', vendor: 'Arduino', bus: 1, addr: 5 });
  try {
    linux.running = false;
    await open('#/', 'Machines');
    await open('#/vm/aaaa0001', 'Small Linux');
    await page.until('its USB devices', () => /Arduino Uno/.test(document.querySelector('#usb-rows').textContent));
    assert.equal(await page.run(() => !!document.querySelector('[data-usb-live]')), false, 'nothing to attach it to');
    await page.fill('#settings [name=notes]', 'not saved yet');
    await page.fill('[name=share-tag]', 'projects');
    await page.fill('[name=share-path]', dataDir);
    await page.click('#share-add');
    await page.until('the shared folder in the list', () => !!document.querySelector('[data-mount=projects]'));
    assert.deepEqual(saved('aaaa0001').shares.map((x) => x.tag), ['projects']);
    assert.deepEqual(await page.run(() => [document.querySelector('[data-mount]').disabled, document.querySelector('[name=share-tag]').value, document.querySelector('#settings [name=notes]').value]),
      [true, '', 'not saved yet']);
    await page.fill('[name=share-tag]', 'half');
    linux.running = true;
    await page.until('the buttons of a VM that is on', () => !document.querySelector('[data-mount]').disabled && !!document.querySelector('[data-usb-live]'));
    assert.deepEqual(await page.run(() => [document.querySelector('[name=share-tag]').value, document.querySelector('#settings [name=notes]').value]), ['half', 'not saved yet']);

    windows.running = false;
    await open('#/vm/aaaa0002', 'Windows with');
    await page.fill('#settings [name=notes]', 'also not saved');
    await page.click('#rdp-on');
    await page.until('Remote Desktop to be on', () => !!document.querySelector('#rdp-enable'));
    assert.deepEqual(await page.run(() => [document.querySelector('#rdp-enable').disabled, document.querySelector('#settings [name=notes]').value]), [true, 'also not saved']);
    windows.running = true;
    await page.until('its buttons to work', () => !document.querySelector('#rdp-enable').disabled && document.querySelector('#rdp-off').disabled);
    assert.deepEqual(page.problems, []);
  } finally {
    usbDevices.length = 0;
    linux.running = false;
    windows.running = false;
    await api('aaaa0001', { shares: [] });
    await api('aaaa0002', { rdp: { enabled: false } });
    linux.running = true;
    windows.running = true;
    await open('#/', 'Machines');
  }
});

check('the folder picker says when a typed folder is not there yet, and when it shows only a part', async () => {
  await open('#/', 'Machines');
  await page.run(() => document.querySelector('#new-vm').click());
  await page.until('the Browse button', () => !!document.querySelector('.modal .browse-btn'));
  Object.assign(folder, { missing: '/Volumes/External/VMs', truncated: true });
  try {
    await page.run(() => document.querySelector('.modal .browse-btn').click());
    await page.until('the folders', () => /isos/.test(document.querySelector('.picker-list')?.textContent || ''));
    const text = await page.run(() => document.querySelector('.picker-list').textContent);
    assert.match(text, /\/Volumes\/External\/VMs doesn't exist yet[^]*isos[^]*Only the first 2000/);
  } finally {
    Object.assign(folder, { missing: false, truncated: false });
    await page.run(() => { document.querySelector('[data-pk=cancel]')?.click(); document.querySelector('.modal [data-close]')?.click(); });
  }
});

check('the dialogs open without script errors and fit the screen, on a phone and a desktop', async () => {
  for (const [width, phone] of [[390, true], [1280, false]]) {
    await page.size(width, 844, phone);
    await open('#/', 'Machines');
    for (const button of ['#new-vm', '#quick-vm', '#app-server', '#import-ova']) {
      await page.run((sel) => document.querySelector(sel).click(), button);
      await page.until(`the dialog of ${button} with its Browse button`, () => document.querySelector('.modal .browse-btn'));
      const wide = await page.run(() => { const m = document.querySelector('.modal-body'); return m.scrollWidth - m.clientWidth; });
      assert.ok(wide <= 0, `the dialog of ${button} is ${wide} px too wide at ${width} px`);
      await page.run(() => document.querySelector('.modal .browse-btn').click());
      await page.until(`the folder picker of ${button}`, () => document.querySelector('.modal.picker')?.textContent.includes('isos'));
      await page.run(() => { document.querySelector('[data-pk=cancel]').click(); document.querySelector('.modal [data-close]').click(); });
      await page.until('the dialogs to close', () => !document.querySelector('.modal'));
    }
  }
  assert.deepEqual(page.problems, []);
});

check('app server: search the apps, pick some, and what you picked stays while you search on', async () => {
  for (const [width, phone] of [[1280, false], [390, true]]) {
    await page.size(width, 844, phone);
    await open('#/', 'Machines');
    await page.run(() => document.querySelector('#app-server').click());
    await page.until('the whole list', (n) => document.querySelectorAll('.app-row').length === n, APPS.length);
    assert.ok(await page.run(() => document.querySelector('#app-create').disabled), 'nothing is picked yet');
    await page.fill('#app-search', 'jellyf');
    assert.equal(await page.run(() => document.querySelector('.app-row b').textContent), 'Jellyfin');
    await page.click('.app-row input');
    await page.fill('#app-search', 'photos phone');
    assert.deepEqual(await page.run(() => [...document.querySelectorAll('.app-row b')].map((b) => b.textContent)), ['Immich'], 'words are found in the description too');
    await page.click('.app-row input');
    assert.equal(await page.run(() => document.querySelector('#app-picked').innerText.replace(/\s+/g, ' ').trim()), 'Jellyfin ✕ Immich ✕');
    assert.equal(await page.run(() => document.querySelector('#app-create').textContent), 'Create server with 2 apps');
    assert.equal(await page.run(() => document.querySelector('.modal [name=memoryGB]').value), '6', 'room for both');
    await page.fill('#app-search', 'zzzz');
    assert.match(await page.run(() => document.querySelector('#app-list').textContent), /No app matches/);
    await page.click('#app-create');
    await page.until('what is missing', () => /Choose a password/.test(document.querySelector('#app-error').textContent));
    await page.run(() => document.querySelector('.modal [data-close]').click());
  }
  assert.deepEqual(page.problems, []);
});

check('app server: the page stops at the number of apps that the server allows', async () => {
  await page.size(1280, 844);
  await open('#/', 'Machines');
  await page.run(() => document.querySelector('#app-server').click());
  await page.until('the whole list', (n) => document.querySelectorAll('.app-row').length === n, APPS.length);
  assert.ok(APPS.length > MAX_APPS, 'the list is long enough to pick too many');
  const ticked = await page.run((n) => {
    for (let i = 0; i < n; i++) document.querySelectorAll('.app-row input')[i].click();
    return document.querySelectorAll('.app-row input:checked').length;
  }, MAX_APPS + 1);
  assert.equal(ticked, MAX_APPS);
  await page.until('the reason', (n) => document.body.innerText.includes(`Pick up to ${n} apps for one server`), MAX_APPS);
  await page.run(() => document.querySelector('.modal [data-close]').click());
  assert.deepEqual(page.problems, []);
});

check('Machines: how many are on counts all of them, also while a search hides some', async () => {
  await page.size(1280, 900);
  await open('#/', 'Machines');
  await page.fill('#vm-search', 'Small');
  await page.until('the search', () => document.querySelectorAll('.vm-card').length === 1);
  await page.run(() => { document.querySelector('#host-strip').textContent = ''; });
  await page.until('the numbers, drawn again', () => /Running/.test(document.querySelector('#host-strip').textContent));
  assert.match(await page.run(() => document.querySelector('#host-strip').textContent), new RegExp(`Running${VMS.filter((v) => v[2].running).length} / ${VMS.length}`));
  await page.fill('#vm-search', '');
  assert.deepEqual(page.problems, []);
});

check('a machine\'s page: a backup that fails at once is told, and a snapshot gets a name that is free', async () => {
  await page.size(1280, 900);
  await open('#/vm/aaaa0001', 'Small Linux');
  await page.click('#backup-now');
  await page.until('why it failed', () => /Last backup failed: backup failed/.test(document.querySelector('#backup-last').textContent));
  const d = new Date();
  const today = `before-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const name = async () => {
    await page.click('#snap-take');
    const value = await page.run(() => document.querySelector('[name=snapName]').value);
    await page.run(() => document.querySelector('.modal [data-close]').click());
    return value;
  };
  assert.equal(await name(), today);
  snaps.push({ name: today, created: d.toISOString() });
  try {
    await open('#/', 'Machines');
    await open('#/vm/aaaa0001', 'Small Linux');
    await page.until('the snapshots', (n) => [...document.querySelectorAll('[data-dsnap]')].some((b) => b.dataset.dsnap === n), today);
    assert.equal(await name(), `${today}-2`);
  } finally { snaps.pop(); }
  assert.deepEqual(page.problems, []);
});

check("a live snapshot whose memory doesn't load any more: its disks can still be put back", async () => {
  offSnaps.push({ name: 'awake', created: '2026-03-01T10:00:00.000Z', live: true, memoryBytes: GB });
  try {
    await open('#/', 'Machines');
    await open('#/vm/aaaa0005', 'Stopped');
    page.answer('awake');
    page.answer('Put back only the disks');
    await page.click('[data-restore="awake"]');
    await page.until('the result', () => /Snapshot restored/.test(document.body.textContent));
    assert.deepEqual(restores, [false, true]);
  } finally { offSnaps.pop(); }
  assert.deepEqual(page.problems, []);
});

check('containers: start from Jellyfin, and the card shows it with its address, on a phone and a desktop', async () => {
  containersOut = `@jellyfin\n${JSON.stringify(['running', 0, 'bridge', { '8096/tcp': [{ HostIp: '', HostPort: '8096' }], '7359/udp': [{ HostIp: '', HostPort: '7359' }] }, null])}`;
  try {
    for (const [width, phone] of [[1280, false], [390, true]]) {
      await page.size(width, 844, phone);
      await open('#/', 'Machines');
      await open('#/vm/aaaa0001', 'Small Linux');
      await page.click('#container-new');
      await page.click('#c-deploy');
      assert.match(await page.run(() => document.querySelector('#c-error').textContent), /Paste a Compose file/);
      await page.run(() => { const s = document.querySelector('[name=cFrom]'); s.value = 'jellyfin'; s.dispatchEvent(new Event('change')); });
      await page.until('the Compose file of Jellyfin', () => /image: jellyfin/.test(document.querySelector('[name=cText]').value) && document.querySelector('[name=cName]').value === 'jellyfin');
      await page.run(() => { const s = document.querySelector('[name=cKind]'); s.value = 'dockerfile'; s.dispatchEvent(new Event('change')); });
      assert.equal(await page.run(() => document.querySelector('[name=cText]').value), '', 'a Dockerfile is another file');
      assert.ok(await page.run(() => document.querySelector('[name=cPort]').getClientRects().length));
      await page.run(() => { const s = document.querySelector('[name=cKind]'); s.value = 'compose'; s.dispatchEvent(new Event('change')); });
      assert.match(await page.run(() => document.querySelector('[name=cText]').value), /image: jellyfin/);
      const wide = await page.run(() => { const m = document.querySelector('.modal-body'); return m.scrollWidth - m.clientWidth; });
      assert.ok(wide <= 0, `the dialog is ${wide} px too wide at ${width} px`);
      if (process.env.SHOT) await page.screenshot(`${process.env.SHOT}-form-${width}.png`);
      if (!phone) await page.click('#c-deploy');
      else await page.run(() => document.querySelector('.modal [data-close]').click());
      await page.until('its address', () => [...document.querySelectorAll('#containers-now a')].some((a) => a.href.endsWith(':8096/')) && /Running/.test(document.querySelector('#containers-now').textContent));
      if (process.env.SHOT) { await page.run(() => document.querySelector('#containers-card').scrollIntoView({ block: 'center' })); await page.screenshot(`${process.env.SHOT}-card-${width}.png`); }
      const over = await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(over <= 0, `the page is ${over} px too wide at ${width} px`);
      assert.ok(await page.run(() => [...document.querySelectorAll('[data-pf=guest]')].some((i) => i.value === '8096') && !document.querySelector('#settings').classList.contains('changed')), 'Settings has its port, as saved');
      await open('#/', 'Machines');
      await page.until('its link on the machine\'s card', () => document.querySelector('.vm-card[data-id=aaaa0001] a.web-link')?.textContent.includes('jellyfin'));
      // the same form for a new server
      await page.run(() => document.querySelector('#app-server').click()); // behind "⋯" on a phone
      await page.click('#app-own > summary');
      await page.fill('#app-own [name=cText]', 'services:');
      assert.equal(await page.run(() => document.querySelector('#app-create').textContent), 'Create server with 1 app');
      await page.fill('.modal [name=password]', 'x');
      await page.click('#app-create');
      await page.until('what is missing', () => /Give your own container a name/.test(document.querySelector('#app-error').textContent));
      if (process.env.SHOT) await page.screenshot(`${process.env.SHOT}-server-${width}.png`);
      await page.run(() => document.querySelector('.modal [data-close]').click());
    }
    await open('#/vm/aaaa0001', 'Small Linux');
    await page.click('[data-c-remove]');
    await page.click('#c-remove');
    await page.until('it to be gone, with its port', () => !document.querySelector('#containers-now [data-container]') && ![...document.querySelectorAll('[data-pf=guest]')].some((i) => i.value === '8096'));
    // Settings with something typed in it that isn't saved yet: it stays, and saving it doesn't close the new port
    const typed = () => page.run(() => [document.querySelector('#settings [name=notes]').value, document.querySelector('#settings').classList.contains('changed')]);
    await page.fill('#settings [name=notes]', 'half a note');
    await page.click('#container-new');
    await page.fill('[name=cName]', 'jellyfin');
    await page.fill('[name=cText]', 'services:');
    await page.click('#c-deploy');
    await page.until('its port in Settings', () => [...document.querySelectorAll('[data-pf=guest]')].some((i) => i.value === '8096'));
    assert.deepEqual(await typed(), ['half a note', true]);
    await page.until('its buttons', () => document.querySelector('[data-c-remove]'));
    await page.click('[data-c-remove]');
    await page.click('#c-remove');
    await page.until('its port to be gone from Settings', () => ![...document.querySelectorAll('[data-pf=guest]')].some((i) => i.value === '8096'));
    assert.deepEqual(await typed(), ['half a note', true]);
  } finally {
    containersOut = null;
    await page.size(1280, 900);
  }
  assert.deepEqual(page.problems, []);
});

check('file check: a running one offers its live screen, more time and an early end; the screen shares nothing', async () => {
  checks.push({ id: 'fck0123abcd', fileName: 'a-long-installer-name-that-goes-on-and-on.exe', state: 'running', final: false, network: 'none', durationSec: 300, openedAs: 'user', endsAt: '2026-01-01T10:00:00Z', shots: 0, sha256: 'a'.repeat(64), template: { id: 't', name: 'tpl' } });
  try {
    await page.size(390, 844, true);
    await open('#/sandbox', 'Sandbox');
    await page.until('the buttons', () => document.querySelector('[data-fc-more]') && document.querySelector('[data-fc-finish]') && document.querySelector('[data-fc] a[href="/console.html?check=fck0123abcd"]'));
    assert.match(await page.run(() => document.querySelector('[data-fc]').textContent), /ends at/);
    const tooWide = () => page.run(() => {
      // as it is drawn, before "⋯ More" folds the row a moment later
      const row = document.querySelector('[data-fc] .btn-row');
      row.removeAttribute('data-compact');
      row.querySelector('.more-btn')?.remove();
      row.querySelectorAll('.ovf').forEach((b) => b.classList.remove('ovf'));
      return document.documentElement.scrollWidth - document.documentElement.clientWidth;
    });
    assert.ok(await tooWide() <= 0, 'fits a phone');
    await page.size(820, 900);
    assert.ok(await tooWide() <= 0, 'fits a tablet');
    await page.goto(`${BASE}/console.html?check=fck0123abcd`);
    await page.until('the wait for the screen', () => /Getting the sandbox ready/.test(document.querySelector('#overlay').textContent));
    assert.deepEqual(await page.run(() => ['#clip-btn', '#files-btn', '#usb-btn', '#vmsize', '#vmsize-hint'].filter((s) => document.querySelector(s).getClientRects().length)), []);
    assert.equal(await page.run(() => document.querySelector('#back').getAttribute('href')), '/#/sandbox');
    // what the file does, beside the screen, while it does it
    const evil = '<img src=x onerror=alert(1)>';
    const SETUP = 'C:\\Users\\pat\\Downloads\\Setup.exe';
    const live = {
      verdict: 'suspicious', notes: ['It asked for administrator rights and got them'], autoruns: [`Run key HKCU : ${evil} = x`], dns: ['stackmini-test.example'], fakenet: null, sampleRan: true,
      flags: [{ level: 'suspicious', at: 65, text: `Tried to connect to 203.0.113.9 port 443 (SynSent) ${evil}` }],
      processes: [
        { pid: 10, parent: 4, name: 'cmd.exe', path: 'C:\\Windows\\System32\\cmd.exe', cmd: `cmd /c start "" "${SETUP}"`, sample: true, outside: false },
        { pid: 11, parent: 10, name: 'Setup.exe', path: SETUP, cmd: SETUP, sample: true, outside: false },
        { pid: 12, parent: 11, name: evil, path: 'C:\\Users\\Public\\x.exe', cmd: 'x', sample: false, outside: true },
        { pid: 90, parent: 4, name: 'svchost.exe', path: 'C:\\Windows\\System32\\svchost.exe', cmd: '', sample: false, outside: false },
      ],
      connections: [{ remote: '203.0.113.9', port: 443, state: 'SynSent', pid: 12 }],
      files: { total: 2, list: [{ path: 'C:\\Users\\Public\\a.txt', size: 5 }, { path: 'C:\\Users\\Public\\x.exe', size: 5000 }] },
    };
    checks[0].endsAt = new Date(Date.now() + 200e3).toISOString();
    checks[0].live = live;
    await page.until('the programs', () => document.querySelectorAll('#ck-body details').length >= 4);
    const tree = await page.run(() => [...document.querySelectorAll('#ck-body > details:not(.group) summary')].map((s) => `${s.querySelector('[data-depth]').dataset.depth} ${s.querySelector('b').textContent}`));
    assert.deepEqual(tree, ['0 cmd.exe', '1 Setup.exe', `2 ${evil}`], 'who started what, and other programs apart');
    assert.match(await page.run(() => document.querySelector('.ck-head').textContent), /1 warning so far[\s\S]*[23]:\d\d left/);
    const shown = (tab) => page.run((k) => { document.querySelector(`[data-tab=${k}]`).click(); return document.querySelector('#ck-body').textContent; }, tab);
    assert.match(await shown('flags'), /1:05 Tried to connect[\s\S]*Normal for an installer/);
    assert.match(await shown('network'), /203\.0\.113\.9:443[\s\S]*SynSent · <img[\s\S]*stackmini-test\.example/);
    assert.match(await shown('files'), /start automatically[\s\S]*x\.exe[\s\S]*a\.txt/, 'program files first');
    assert.match(await shown('log'), /Opened it/);
    assert.equal(await page.run(() => document.querySelectorAll('#ck-body img').length), 0, 'text from the VM is only text');
    for (const [w, h, phone] of [[390, 844, true], [820, 900], [1280, 900]]) {
      await page.size(w, h, phone);
      assert.ok(await page.run(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#screen').getBoundingClientRect().height > 200 && document.querySelector('#ck-body').getBoundingClientRect().height > 150), `fits ${w} px`);
    }
    checks[0].final = true;
    checks[0].state = 'done';
    checks[0].report = { ...live, complete: true };
    await page.until('the report', () => /Suspicious/.test(document.querySelector('#ck-verdict').textContent) && !document.querySelector('#ck-finish').getClientRects().length);
    await page.until('the end', () => /check has ended/.test(document.querySelector('#overlay').textContent));
  } finally {
    checks.length = 0;
    await page.size(1280, 900);
    await page.goto(BASE);
    await page.until('the VM cards', () => document.querySelector('.vm-card'));
  }
  assert.deepEqual(page.problems, []);
});

check('console: a StackMini that restarts is tried again, two connects open one screen, and a phone keyboard types capitals and signs', async () => {
  try {
    await page.goto(`${BASE}/console.html?id=aaaa0001`);
    await page.until('the page', () => window.vmmConsole);
    const got = await page.run(async () => {
      const RFB = (await import('/vendor/novnc/core/rfb.js')).default;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await wait(100); return !!fn(); };
      const sent = [];
      RFB.prototype.sendKey = (keysym, code, down) => { sent.push(`${down ? '+' : '-'}${code}`); };
      window.WebSocket = class { constructor() { Object.assign(this, { readyState: 0, protocol: '', binaryType: '', onopen: null, onmessage: null, onerror: null, onclose: null }); } send() {} close() { setTimeout(() => this.onclose?.({ code: 1000, reason: '' })); } };
      const real = window.fetch;
      let away = true, system = 'linux';
      window.fetch = (url, o) => (!/\/console$/.test(url) ? real(url, o) : away ? Promise.reject(new TypeError('Failed to fetch'))
        : wait(100).then(() => new Response(JSON.stringify({ ready: true, name: 'x', os: system }), { headers: { 'content-type': 'application/json' } })));
      document.querySelector('#reconnect').click();
      const said = await until(() => /doesn't answer/.test(document.querySelector('#overlay').textContent));
      away = false;
      const back = await until(() => window.vmmConsole.rfb());
      document.querySelector('#reconnect').click();
      document.querySelector('#reconnect').click();
      await wait(600);
      const screens = document.querySelectorAll('#screen canvas').length;
      const kbd = document.querySelector('#kbd-input');
      const input = (inputType, data) => { // Chrome empties the types that only Safari has, so it is set by hand
        const e = new InputEvent('beforeinput', { data, cancelable: true });
        Object.defineProperty(e, 'inputType', { value: inputType });
        kbd.dispatchEvent(e);
      };
      const typed = async (fn) => { sent.length = 0; fn(); await wait(400); return sent.join(' '); };
      const out = {
        said, back, screens,
        text: await typed(() => input('insertText', 'A:')),
        ctrl: await typed(() => { document.querySelector('#keys [data-mod=ctrl]').click(); input('insertText', 'c'); input('insertText', 'd'); }),
        word: await typed(() => { input('insertCompositionText', 'h'); input('insertCompositionText', 'hi'); input('insertCompositionText', 'ho');
          input('deleteCompositionText', null); input('insertFromComposition', 'ho'); }), // Safari ends a word this way
      };
      const winL = () => { document.querySelector('#keys [data-mod=win]').click(); input('insertText', 'l'); };
      out.win = await typed(winL);
      system = 'macos';
      document.querySelector('#reconnect').click();
      await wait(600);
      out.command = await typed(winL);
      window.fetch = real;
      return out;
    });
    assert.deepEqual(got, {
      win: '+MetaLeft +KeyL -KeyL -MetaLeft', command: '+AltLeft +KeyL -KeyL -AltLeft', // macOS takes Alt for its ⌘
      said: true, back: true, screens: 1,
      text: '+ShiftLeft +KeyA -KeyA -ShiftLeft +ShiftLeft +Semicolon -Semicolon -ShiftLeft',
      ctrl: '+ControlLeft +KeyC -KeyC -ControlLeft +KeyD -KeyD',
      word: '+KeyH -KeyH +KeyI -KeyI +Backspace -Backspace +KeyO -KeyO',
    });
  } finally {
    await page.goto(BASE);
    await page.until('the VM cards', () => document.querySelector('.vm-card'));
  }
});

check('console: files work once the guest agent answers, also when it did not at first', async () => {
  try {
    await page.goto(`${BASE}/console.html?id=aaaa0001`);
    await page.until('the page', () => window.vmmConsole);
    const got = await page.run(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await wait(100); return !!fn(); };
      window.WebSocket = class { constructor() { Object.assign(this, { readyState: 0, protocol: '', binaryType: '', onopen: null, onmessage: null, onerror: null, onclose: null }); } send() {} close() {} };
      const real = window.fetch;
      const json = (o) => Promise.resolve(new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } }));
      let agent = false;
      window.fetch = (url, o) => (/\/console$/.test(url) ? json({ ready: true, name: 'x', files: true })
        : /\/guest$/.test(url) ? json(agent ? { agent, os: 'linux', user: 'me', downloads: '/home/me' } : { agent, reason: 'not answering' })
          : /\/files\?/.test(url) ? json({ path: '/home/me', entries: [] }) : real(url, o));
      document.querySelector('#reconnect').click();
      const files = () => document.querySelector('#files-btn');
      const out = [await until(() => files() && !files().disabled)];
      files().click();
      out.push(await until(() => document.querySelector('#files-retry')));
      files().click(); // closed: the VM goes on starting
      agent = true;
      files().click();
      out.push(await until(() => document.querySelector('#files-upload')));
      window.fetch = real;
      return out;
    });
    assert.deepEqual(got, [true, true, true]);
  } finally {
    await page.goto(BASE);
    await page.until('the VM cards', () => document.querySelector('.vm-card'));
  }
});

check('console: the keyboard comes back to the screen after the screenshot and record buttons', async () => {
  try {
    await page.goto(`${BASE}/console.html?id=aaaa0001`);
    await page.until('the page', () => window.vmmConsole);
    const got = await page.run(async () => {
      const RFB = (await import('/vendor/novnc/core/rfb.js')).default;
      RFB.prototype.sendKey = (sym) => { window.__keys = window.__keys || []; window.__keys.push(sym); }; // a no sendKey leaves no trace
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await wait(100); return !!fn(); };
      // a made-up connection: the socket never opens, so the connect's own focus can't run on its own
      window.WebSocket = class { constructor() { Object.assign(this, { readyState: 0, protocol: '', binaryType: '', onopen: null, onmessage: null, onerror: null, onclose: null }); } send() {} close() {} };
      // the buttons do their work on a made-up screen without a real one to capture
      HTMLCanvasElement.prototype.toBlob = () => {};
      HTMLCanvasElement.prototype.captureStream = function () { return { getAudioTracks: () => [], getVideoTracks: () => [] }; };
      window.MediaRecorder = class {
        static isTypeSupported() { return true; }
        constructor() { this.mimeType = 'video/webm'; this.state = 'inactive'; this.onstop = null; this.ondataavailable = null; }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
      };
      const real = window.fetch;
      let away = true;
      window.fetch = (url, o) => (/\/console$/.test(url) ? (away ? Promise.reject(new TypeError('no')) : wait(100).then(() => new Response('{\"ready\":true,\"name\":\"x\"}', { headers: { 'content-type': 'application/json' } }))) : real(url, o));
      document.querySelector('#reconnect').click();
      await until(() => /doesn't answer/.test(document.querySelector('#overlay').textContent));
      away = false;
      document.querySelector('#reconnect').click();
      if (!(await until(() => window.vmmConsole.rfb()))) { window.fetch = real; return { error: 'the screen never came up' }; }
      // a real click leaves the button focused; a scripted one doesn't move it, so it is set by hand
      const canvas = () => document.querySelector('#screen canvas');
      const shot = document.querySelector('#shot');
      const rec = document.querySelector('#rec');
      shot.focus(); shot.click();
      const afterShot = document.activeElement === canvas();
      rec.focus(); rec.click();
      const afterStart = { focus: document.activeElement === canvas(), text: rec.textContent };
      rec.focus(); rec.click();
      await until(() => rec.textContent === '⏺ Record');
      const afterStop = { focus: document.activeElement === canvas(), text: rec.textContent };
      rec.click();
      document.querySelector('#reconnect').click();
      const saved = await until(() => rec.textContent === '⏺ Record');
      window.fetch = real;
      return { shot: afterShot, start: afterStart, stop: afterStop, saved };
    });
    assert.ok(!got.error, got.error || 'the console did not open');
    assert.equal(got.shot, true, 'the keyboard comes back to the screen after the screenshot button');
    assert.equal(got.start.focus, true, 'the keyboard comes back to the screen after the record button');
    assert.equal(got.start.text, '⏹ Stop recording', 'record still turns on while it records');
    assert.equal(got.stop.focus, true, 'the keyboard comes back to the screen after the stop button');
    assert.equal(got.stop.text, '⏺ Record', 'record still turns off when it stops');
    assert.ok(got.saved, 'a new connection ends the recording of the old screen, which saves it');
  } finally {
    await page.size(1280, 900);
    await page.goto(BASE);
    await page.until('the VM cards', () => document.querySelector('.vm-card'));
  }
});

check("sandbox: a file check's log stays open, and goes on, while the check does", async () => {
  checks.push({ id: 'fck0000aaa1', fileName: 'a.exe', state: 'running', final: false, network: 'none', durationSec: 300, endsAt: '2026-01-01T10:00:00Z', shots: 0, template: { id: 't', name: 'tpl' }, text: 'Opened <it>' });
  try {
    await open('#/sandbox', 'Sandbox');
    await page.until('the check', () => document.querySelector('[data-fc-log]'));
    await page.run(() => document.querySelector('[data-fc-log]').click());
    const log = (text) => page.until(text, (t) => { const pre = document.querySelector('[data-fc-logtext]'); return pre?.getClientRects().length && pre.textContent === t; }, text);
    await log('Opened <it>');
    Object.assign(checks[0], { endsAt: '2026-01-01T10:05:00Z', text: 'Opened <it>\nMore' });
    await log('Opened <it>\nMore');
  } finally { checks.length = 0; }
});

check('sandbox: a new run starts without a network, also when an older version remembered Internet, and sends what is picked', async () => {
  await page.size(1280, 900);
  await page.run(() => localStorage.setItem('vmm-sandbox-form', JSON.stringify({ command: 'npm test', path: '/tmp', internet: true })));
  await open('#/sandbox', 'Sandbox');
  assert.equal(await page.until('the form', () => document.querySelector('#sbx-form [name=network]')?.value), 'none');
  const sent = await page.run(async () => {
    const real = window.fetch, bodies = [];
    window.fetch = (url, o) => {
      if (o?.method !== 'POST' || !String(url).endsWith('/api/sandbox/runs')) return real(url, o);
      bodies.push(JSON.parse(o.body).network);
      return Promise.resolve(new Response('{"error":"not in this test"}', { status: 400, headers: { 'content-type': 'application/json' } }));
    };
    const form = document.querySelector('#sbx-form');
    for (const pick of ['none', 'internet']) {
      form.querySelector('[name=network]').value = pick;
      form.querySelector('[name=network]').dispatchEvent(new Event('change'));
      bodies.push(!document.querySelector('#sbx-net-warn').classList.contains('hidden'));
      form.requestSubmit();
      await new Promise((r) => setTimeout(r, 200));
    }
    window.fetch = real;
    return bodies;
  });
  assert.deepEqual(sent, [false, 'none', true, 'internet'], 'and warns about Internet');
  await open('#/', 'Machines');
  await open('#/sandbox', 'Sandbox');
  assert.equal(await page.until('the form again', () => document.querySelector('#sbx-form [name=network]')?.value), 'none', 'the last choice is not kept');
  assert.deepEqual(page.problems, []);
});

check('sandbox: Delete all asks first, deletes the finished tests of its own list and leaves the ones still going', async () => {
  const fc = (id, state) => ({ id, fileName: `${id}.exe`, state, final: state === 'done', network: 'none', durationSec: 300, shots: 0, template: { id: 't', name: 'tpl' } });
  const run = (id, state) => ({ id, state, final: state === 'passed', source: { type: 'folder', path: '/Users/me/app' }, command: 'npm test', template: { id: 't', name: 'tpl' }, network: 'none', createdAt: '2026-01-01T10:00:00Z' });
  checks.push(fc('fck0000bbb1', 'running'), fc('fck0000bbb2', 'done'), fc('fck0000bbb3', 'done'));
  sandboxRuns.push(run('sbx0000bbb1', 'running'), run('sbx0000bbb2', 'passed'), run('sbx0000bbb3', 'passed'));
  const left = () => [...checks, ...sandboxRuns].map((x) => x.id.slice(0, 3) + x.id.slice(-1)).join(' ');
  const press = (list, yes) => page.run((sel, ok) => {
    window.confirm = (q) => { window.asked = q; return ok; };
    document.querySelector(`${sel} [data-del-all]`).click();
    return window.asked;
  }, list, yes);
  try {
    await page.size(390, 844, true);
    await open('#/sandbox', 'Sandbox');
    await page.until('both buttons', () => document.querySelector('#fc-runs [data-del-all]') && document.querySelector('#sbx-runs [data-del-all]'));
    assert.ok(await page.run(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'fits a phone');
    assert.match(await press('#fc-runs', false), /^Delete 2 finished file checks\?/);
    await settle();
    assert.equal(left(), 'fck1 fck2 fck3 sbx1 sbx2 sbx3', 'nothing goes without a yes');

    refused.add('fck0000bbb2');
    await press('#fc-runs', true);
    await page.until('what went wrong', () => /Couldn't delete 1 of 2 finished file checks: Cancel the run first/.test(document.body.textContent));
    assert.equal(left(), 'fck1 fck2 sbx1 sbx2 sbx3', 'the others still go');
    refused.clear();
    await page.until('the shorter list', () => document.querySelectorAll('[data-fc]').length === 2);
    await press('#fc-runs', true);
    await page.until('only the running check, and no button', () => document.querySelectorAll('[data-fc]').length === 1 && !document.querySelector('#fc-runs [data-del-all]'));

    assert.match(await press('#sbx-runs', true), /^Delete 2 finished runs\?.*VMs that were kept stay/);
    await page.until('only the running run, and no button', () => document.querySelectorAll('[data-run]').length === 1 && !document.querySelector('#sbx-runs [data-del-all]'));
    assert.equal(left(), 'fck1 sbx1');
  } finally {
    checks.length = 0;
    sandboxRuns.length = 0;
    refused.clear();
  }
  assert.deepEqual(page.problems, []);
});

check('sandbox: while something runs, a report you opened stays open, and the buttons of the runs stay put', async () => {
  const fc = (id, state) => ({ id, fileName: `${id}.exe`, state, final: state === 'done', network: 'none', durationSec: 300, shots: 0, template: { id: 't', name: 'tpl' } });
  checks.push(fc('fck0000ccc1', 'running'), { ...fc('fck0000ccc2', 'done'), report: { verdict: 'clean', flags: [], notes: [], processes: [], connections: [], files: { total: 0, list: [] } } });
  sandboxRuns.push({ id: 'sbx0000ccc1', state: 'running', final: false, source: { type: 'folder', path: '/Users/me/app' }, command: 'npm test', template: { id: 't', name: 'tpl' }, network: 'none', createdAt: '2026-01-01T10:00:00Z', durationSec: 5 });
  try {
    await open('#/sandbox', 'Sandbox');
    await page.until('the report and the run', () => document.querySelector('[data-fc=fck0000ccc2] details') && document.querySelector('[data-took]')?.textContent === '5 s');
    await page.run(() => {
      document.querySelector('[data-fc=fck0000ccc2] details').open = true;
      window.oldRow = document.querySelector('[data-fc=fck0000ccc2]');
      window.oldButton = document.querySelector('[data-cancel]');
    });
    checks[0].shots = 70;
    sandboxRuns[0].durationSec = 65;
    await page.until('the new time', () => document.querySelector('[data-took]').textContent === '1 min 5 s');
    assert.equal(await page.run(() => window.oldButton.isConnected), true, 'the row was not replaced under a finger');
    await page.until('the list drawn again', () => !window.oldRow.isConnected);
    assert.equal(await page.run(() => document.querySelector('[data-fc=fck0000ccc2] details').open), true);
    assert.deepEqual(await page.run(() => { const all = [...document.querySelectorAll('[data-fc] img')].map((i) => i.alt); return [all.length, all[0], all.at(-1)]; }), [60, 'Screenshot 11', 'Screenshot 70'], 'the newest ones');
  } finally {
    checks.length = 0;
    sandboxRuns.length = 0;
  }
  assert.deepEqual(page.problems.filter((p) => !/404|Failed to load/.test(String(p))), []);
  page.problems.length = 0; // the made-up screenshot isn't there
});

check('sandbox: the fake internet card follows its setup by itself, on a phone too', async () => {
  await page.size(390, 900, true);
  try {
    await page.run(() => {
      window.realFetch = window.fetch;
      window.fakeState = { state: 'none' };
      window.fetch = (url, o) => {
        if (!String(url).endsWith('/api/fake-internet')) return window.realFetch(url, o);
        if (o?.method === 'POST') window.fakeState = { state: 'setting-up', pending: { stage: 'downloading', received: 30, total: 120 } };
        const vm = window.fakeState.state === 'none' ? undefined : { id: 'aaaa0001', name: 'fake-internet', running: false };
        return Promise.resolve(new Response(JSON.stringify({ network: 'fakenet', address: '10.66.0.1', ...window.fakeState, vm }), { headers: { 'content-type': 'application/json' } }));
      };
    });
    await open('#/sandbox', 'Sandbox');
    await page.until('the button', () => document.querySelector('#fn-setup'));
    await page.run(() => document.querySelector('#fn-setup').click());
    const card = (text) => page.until(`"${text}" on the card`, (t) => document.querySelector('#sbx-fakenet')?.textContent.includes(t), text);
    await card('Downloading Ubuntu (25%)');
    await page.run(() => { window.fakeState = { state: 'setting-up', running: true }; });
    await card('is installing its tools');
    await page.run(() => { window.fakeState = { state: 'failed', error: 'Download failed: no space' }; });
    await card('Download failed: no space');
    await page.run(() => { window.fakeState = { state: 'ready' }; });
    await card('Ready');
    assert.equal(await page.run(() => document.querySelectorAll('#sbx-fakenet button').length), 0, 'nothing left to press');
    assert.ok(await page.run(() => document.documentElement.scrollWidth <= window.innerWidth), 'fits a phone');
  } finally {
    await page.run(() => { window.fetch = window.realFetch; });
    await page.size(1280, 900);
  }
  assert.deepEqual(page.problems, []);
});

check('leaving a page before it has loaded: no script errors, and it never draws over the next one', async () => {
  await page.size(1280, 900);
  runnerDelay = 150;
  try {
    for (const from of ['#/settings', '#/isos', '#/sandbox', '#/host', '#/vm/aaaa0001', '#/']) {
      await page.run((h) => { location.hash = h; }, from);
      await new Promise((r) => setTimeout(r, 60)); // it has asked for its data, which isn't here yet
      const [to, title] = from === '#/host' ? ['#/', 'Machines'] : ['#/host', 'Host'];
      await open(to, title);
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(await page.run(() => document.querySelector('#view h1').textContent), title, `after leaving ${from}`);
    }
  } finally { runnerDelay = 0; }
  assert.deepEqual(page.problems, []);
});

check('the runner goes away and comes back: the page says so by itself', async () => {
  await page.size(1280, 900);
  await open('#/', 'Machines');
  await page.until('the runner to be connected', () => document.querySelector('#runner-pill').textContent.includes('test-mac'));
  runnerDown = true;
  try {
    await page.until('"Runner offline" on the pill and the cards', () => document.querySelector('#runner-pill').textContent.includes('offline')
      && document.querySelector('.vm-card .status').textContent.includes('Runner offline'));
    await open('#/isos', 'mage library');
    await page.until('the reason in place of the images', () => document.querySelector('#iso-rows .error')?.textContent.trim());
    runnerDown = false;
    await page.until('the images, once it is back', () => document.querySelector('#iso-rows') && !document.querySelector('#iso-rows .error') && document.querySelector('#iso-rows').textContent.trim());
    await open('#/', 'Machines');
  } finally { runnerDown = false; }
  await page.until('the runner to be back', () => document.querySelector('#runner-pill').textContent.includes('test-mac')
    && document.querySelector('.vm-card .status').textContent.includes('Running'));
});

check('the connection is lost and comes back: the page keeps the VMs and says they may be out of date', async () => {
  const warned = () => !document.querySelector('#conn').classList.contains('hidden');
  for (const [hash, title, shows] of [['#/', 'Machines', '.vm-card'], ['#/vm/aaaa0001', 'Small Linux', '#settings'], ['#/settings', 'ettings', '.card']]) {
    await open(hash, title);
    assert.equal(await page.run(warned), false, `${hash}: no warning while all is well`);
    await page.offline(true);
    try {
      await page.until(`the warning on ${hash}`, warned);
      assert.ok(await page.run((sel) => document.querySelectorAll(sel).length > 0, shows), `${hash} keeps what it showed`);
    } finally { await page.offline(false); }
    await page.until(`the warning to go away on ${hash}`, () => document.querySelector('#conn').classList.contains('hidden')
      && document.querySelector('#runner-pill').textContent.includes('test-mac'));
  }
});

check('no answer while the page opens: it tries again, without asking to sign in', async () => {
  for (const address of ['/api/me', '/api/catalog']) {
    await open('#/', 'Machines');
    await page.block([`*${address}`]);
    try {
      await page.run(() => { document.querySelector('#view').textContent = ''; location.reload(); });
      await page.until(`the message without ${address}`, () => document.querySelector('#view')?.textContent.includes('Trying again'));
      assert.equal(await page.run(() => document.querySelector('#login').classList.contains('hidden')), true, 'no sign-in form');
    } finally { await page.block([]); }
    await page.until('the page by itself', () => document.querySelector('#view h1')?.textContent.includes('Machines'));
  }
});

check('Windows 95, 98 and Me: a choice in New machine, and in the settings of a VM made as another version', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  await page.run(() => document.querySelector('#new-vm').click());
  await page.until('the New machine dialog', () => !!document.querySelector('[data-os=windows]'));
  await page.run(() => {
    document.querySelector('#wizard [name=name]').value = 'Old games';
    document.querySelector('[data-os=windows]').click();
  });
  const picked = await page.run(() => {
    const pick = document.querySelector('#wizard [name=winVersion]');
    pick.value = '9x';
    pick.dispatchEvent(new Event('change'));
    const val = (n) => document.querySelector(`#wizard [name=${n}]`).value;
    const box = document.querySelector('#wizard');
    const appliances = [...document.querySelectorAll('#wizard [name=iso] option')].filter((o) => /\.ova$/.test(o.value)).length; // these are imported, not put in a drive
    return { name: val('name'), version: val('winVersion'), arch: val('arch'), iso: val('iso'), appliances, firmware: val('firmware'), cpus: val('cpus'), memoryGB: val('memoryGB'), wide: box.scrollWidth - box.clientWidth };
  });
  const disc = (version) => page.run((v) => {
    const pick = document.querySelector('#wizard [name=winVersion]');
    pick.value = v;
    pick.dispatchEvent(new Event('change'));
    return document.querySelector('#wizard [name=iso]').value;
  }, version);
  assert.deepEqual([await disc('11'), await disc('10')], ['Win11_25H2_English_Arm64.iso', ''], 'no disc of another version');
  const imported = await page.run(() => {
    document.querySelector('#wizard [name=winVersion]').value = '11';
    document.querySelector('#wizard [name=winVersion]').dispatchEvent(new Event('change'));
    document.querySelector('[data-src=disk]').click();
    return document.querySelector('#wizard [name=iso]').value;
  });
  assert.equal(imported, '', 'a disc in the library has no say in the processor of an imported disk');
  assert.deepEqual(picked, { name: 'Old games', version: '9x', arch: 'x86_64', iso: '', appliances: 0, firmware: 'bios', cpus: '1', memoryGB: '0.5', wide: 0 });
  await page.run(() => { document.querySelector('#modal-root').innerHTML = ''; });

  await open('#/vm/aaaa0007', 'Imported');
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'aaaa0007');
  const save = async (change) => {
    await page.run((c) => {
      for (const [k, v] of Object.entries(c)) document.querySelector(`#settings [name=${k}]`).value = v;
      document.querySelector('#settings button[type=submit]').click();
    }, change);
    for (let i = 0; i < 50 && !Object.entries(change).every(([k, v]) => saved()[k] === v); i++) await new Promise((r) => setTimeout(r, 100));
    return saved();
  };
  assert.equal((await save({ notes: 'just a note' })).winVersion, undefined, 'saving something else leaves the version alone');
  const vm = await save({ winVersion: '9x' });
  assert.deepEqual([vm.winVersion, vm.cpus, vm.memoryMB, vm.display], ['9x', 1, 512, 'std']);
  assert.deepEqual(page.problems, []);
  await open('#/', 'Machines');
  await open(`#/vm/${vm.id}`, vm.name);
  assert.equal(await page.run(() => document.querySelector('#usb-card')), null, 'Windows 98 gets no USB ports');
});

check('creating a VM opens its page; a shared folder and Remote Desktop show up there at once', async () => {
  await page.size(1280, 900);
  await open('#/', 'Machines');
  await page.run(() => document.querySelector('#new-vm').click());
  await page.until('the New machine dialog', () => !!document.querySelector('#wizard [name=name]'));
  await page.run(() => {
    document.querySelector('#wizard [name=name]').value = 'Made in the page';
    document.querySelector('#start-now').checked = false;
    document.querySelector('#create').click();
  });
  await page.until('the page of the new VM', () => document.querySelector('#view h1')?.textContent.includes('Made in the page') && !!document.querySelector('#share-add'));
  await page.run(() => {
    document.querySelector('[name=share-tag]').value = 'projects';
    document.querySelector('[name=share-path]').value = '/Users/me/Projects';
    document.querySelector('#share-add').click();
  });
  await page.until('the shared folder in the list', () => !!document.querySelector('[data-unshare=projects]'));

  await open('#/vm/aaaa0007', 'Imported');
  await page.run(() => document.querySelector('#rdp-on').click());
  await page.until('Remote Desktop to be on', () => !!document.querySelector('#rdp-off'));
  assert.deepEqual(page.problems, []);
});

check('New machine: waiting for the Windows drivers never pulls you back from another page; old Windows needs none', async () => {
  const create = async (name, version) => {
    await open('#/', 'Machines');
    await page.run(() => { window.open = () => null; document.querySelector('#new-vm').click(); });
    await page.until('the New machine dialog', () => !!document.querySelector('[data-os=windows]'));
    await page.run((n, v) => {
      document.querySelector('[data-os=windows]').click();
      const pick = document.querySelector('#wizard [name=winVersion]');
      pick.value = v;
      pick.dispatchEvent(new Event('change'));
      document.querySelector('#wizard [name=name]').value = n;
      document.querySelector('#create').click();
    }, name, version);
    await page.until(`the page of ${name}`, (n) => document.querySelector('#view h1')?.textContent.includes(n), name);
    return page.run(() => location.hash.split('/').pop());
  };
  const started = async (id) => { for (let i = 0; i < 80 && !groupCalls.includes(`${id} start`); i++) await new Promise((r) => setTimeout(r, 100)); return groupCalls.includes(`${id} start`); };
  assert.ok(await started(await create('Older PC', 'xp')), 'Windows XP starts without the drivers');
  const id = await create('Newer PC', '11');
  await open('#/', 'Machines');
  assert.ok(!groupCalls.includes(`${id} start`), 'it waits for the drivers');
  drivers = true;
  assert.ok(await started(id));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await page.run(() => location.hash), '#/', 'still on the page you went to');
  assert.deepEqual(page.problems, []);
});

check('phone: protect a machine, add its web page, write a note on a snapshot, and sort the machines', async () => {
  await page.size(390, 844, true);
  await open('#/vm/aaaa0001', 'Small Linux');
  await page.until('the snapshot', () => document.querySelector('#snap-list [data-restore]'));
  page.answer('Note about', 'Before the big update');
  await page.click('#snap-list [data-snote]');
  await page.until('the note', () => /Before the big update/.test(document.querySelector('#snap-list').textContent));
  await page.click('#protect');
  await page.until('the protection', () => /protected/.test(document.querySelector('#vm-head').textContent));
  assert.deepEqual(await page.run(() => ['#delete', '[data-restore]'].map((s) => document.querySelector(s).disabled)), [true, true]);
  assert.equal(await page.run(() => document.querySelectorAll('#vm-head [data-act=kill], #vm-head [data-act=reset]').length), 0);
  await page.fill('[name=linkName]', '<b>Router</b>');
  await page.fill('[name=linkAddress]', 'https://router.example/');
  await page.click('.link-add button');
  await page.until('the page in the list', () => document.querySelector('#weblinks-card .drive-row a')?.textContent === '<b>Router</b>');
  await page.fill('[name=linkAddress]', '8123');
  await page.click('.link-add button');
  await page.until('what a port needs', () => /Forward a port to 8123/.test(document.querySelector('#weblinks-card').textContent));
  assert.ok(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, 'fits');
  await open('#/', 'Machines');
  const chip = await page.until('the page on the card', () => { const a = document.querySelector('.vm-card[data-id=aaaa0001] .web-link'); return a && [a.textContent, a.getAttribute('href'), a.rel]; });
  assert.deepEqual(chip, ['↗ <b>Router</b>', 'https://router.example/', 'noopener noreferrer']);
  const names = () => page.run(() => [...document.querySelectorAll('.vm-grid')[0].querySelectorAll('.vm-name')].map((n) => n.textContent.trim()));
  const sort = (by) => page.run((v) => { const s = document.querySelector('#vm-sort'); s.value = v; s.dispatchEvent(new Event('change')); }, by);
  await sort('name');
  await page.until('the machines by name', () => document.querySelector('.vm-card .vm-name').textContent.trim() === 'Imported Windows');
  assert.deepEqual((await names()).slice(0, 2), ['Imported Windows', 'macOS']);
  await open('#/settings', 'ettings');
  await open('#/', 'Machines');
  await page.until('the same order later', () => document.querySelector('.vm-card .vm-name')?.textContent.trim() === 'Imported Windows');
  await sort('memory');
  await page.until('the biggest first', () => /^Windows with/.test(document.querySelector('.vm-card .vm-name').textContent.trim()));
  await sort('added');
  await page.until('the first order', () => document.querySelector('.vm-card .vm-name').textContent.trim() === 'Small Linux');
  await open('#/activity/aaaa0001', 'Activity');
  await page.until('what changed', () => /Protection from off to on/.test(document.querySelector('#act-all').textContent));
  await api('aaaa0001', { protected: false, links: [] });
  assert.deepEqual(page.problems, []);
});

check('phone: updates of a Linux machine, suspending when idle, the start order, saved commands, and the storage page', async () => {
  await page.size(390, 844, true);
  const fits = async (what) => assert.ok(await page.run(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0, `${what} fits`);
  const saved = (k) => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'aaaa0001')[k];
  await open('#/vm/aaaa0001', 'Small Linux');
  await page.until('the button', () => document.querySelector('#updates-check'));
  await page.click('#updates-check');
  await page.until('the updates', () => /12 updates waiting, 3 for security/.test(document.querySelector('#updates-now').textContent) && document.querySelector('#updates-install'));
  assert.equal(await page.run(() => document.querySelector('#updates-snap').checked), true, 'a snapshot first, unless you say no');
  await page.run(() => { const s = document.querySelector('#idle-hours'); s.value = '2'; s.dispatchEvent(new Event('change')); });
  for (let i = 0; i < 50 && !saved('idle'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(saved('idle').hours, 2);
  assert.equal(await page.run(() => document.querySelector('#settings [name=startWait]').disabled), true, 'a wait needs a place in the order');
  await page.fill('#settings [name=startOrder]', '1');
  await page.fill('#settings [name=startWait]', '30');
  await page.click('#settings button[type=submit]');
  for (let i = 0; i < 50 && !saved('order'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(saved('order'), { n: 1, wait: 30 }, await page.run(() => document.querySelector('#toasts').textContent));
  await fits('the machine');
  await open('#/', 'Machines');
  await page.until('the updates on the card', () => /12 updates/.test(document.querySelector('.vm-card[data-id=aaaa0001]')?.textContent));
  await page.click('#run-command');
  await page.until('the box', () => document.querySelector('#run-save'));
  assert.equal(await page.run(() => document.querySelector('.run-saved').getClientRects().length), 0, 'no list before one is saved');
  await page.fill('[name=command]', 'df -h');
  page.answer('Name for this command', 'Disk <b>space</b>');
  await page.click('#run-save');
  await page.until('it in the list', () => [...document.querySelectorAll('#run-pick-saved option')].some((o) => o.textContent === 'Disk <b>space</b>'));
  await page.fill('[name=command]', 'something else');
  await page.run(() => { const s = document.querySelector('#run-pick-saved'); s.selectedIndex = 1; s.dispatchEvent(new Event('change', { bubbles: true })); });
  assert.equal(await page.run(() => document.querySelector('[name=command]').value), 'df -h');
  page.answer('Remove "Disk');
  await page.click('#run-forget');
  await page.until('it to be gone', () => !document.querySelector('.run-saved').getClientRects().length);
  await page.run(() => document.querySelector('.modal [data-close]').click());
  await open('#/space', 'Storage');
  await page.until('the machines', () => /2\.0 GB/.test(document.querySelector('#space').textContent) && /from-virtualbox\.ova/.test(document.querySelector('#space').textContent));
  await fits('the storage page');
  await api('aaaa0001', { idle: null, order: null });
  assert.deepEqual(page.problems, []);
});

check('a power schedule: set on the VM page, shown on its card, and turned off again', async () => {
  await page.size(390, 844, true);
  await open('#/vm/aaaa0005', 'Stopped');
  assert.equal(await page.run(() => getComputedStyle(document.querySelector('.power-more')).display), 'none', 'off: only the two times');
  const wide = await page.run(() => {
    for (const n of ['pstart-on', 'pstop-on']) document.querySelector(`[name=${n}]`).click();
    document.querySelector('[name=pstart]').value = '07:30';
    document.querySelector('[name=pday][value="0"]').click();
    const card = document.querySelector('#power-card');
    const right = card.getBoundingClientRect().right;
    const out = [...card.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > right).map((el) => el.name || el.className);
    document.querySelector('#power-save').click();
    return out;
  });
  assert.deepEqual(wide, [], 'fits on a phone');
  const saved = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'vms.json'), 'utf8')).vms.find((v) => v.id === 'aaaa0005').power;
  for (let i = 0; i < 50 && !saved(); i++) await new Promise((r) => setTimeout(r, 100));
  const { start, stop, how, days } = saved();
  assert.deepEqual({ start, stop, how, days }, { start: '07:30', stop: '23:00', how: 'suspend', days: [1, 2, 3, 4, 5, 6] });
  await open('#/', 'Machines');
  await page.until('the schedule on the card', () => document.querySelector('.vm-card[data-id=aaaa0005]')?.textContent.includes('07:30–23:00'));
  await open('#/vm/aaaa0005', 'Stopped');
  await page.run(() => {
    for (const n of ['pstart-on', 'pstop-on']) document.querySelector(`[name=${n}]`).click();
    document.querySelector('#power-save').click();
  });
  for (let i = 0; i < 50 && saved(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(saved(), null);
  await open('#/vm/aaaa0006', 'macOS');
  assert.deepEqual(await page.run(() => [...document.querySelectorAll('[name=phow] option')].map((o) => o.value)), ['shutdown'], "macOS VMs can't be suspended");
  assert.deepEqual(page.problems, []);
});

check('the schedule times are never cut off, and stay inside their card', async () => {
  for (const width of [390, 800, 1024, 1280]) {
    await page.size(width, 844, width < 760);
    await open('#/vm/aaaa0005', 'Stopped');
    const bad = await page.run(() => {
      const right = document.querySelector('#power-card').getBoundingClientRect().right;
      return [...document.querySelectorAll('#power-card .grid2 [type=time]')].filter((el) => {
        const box = el.getBoundingClientRect();
        const full = el.cloneNode(); // as wide as its text needs
        el.after(full);
        full.style.cssText = 'flex: none; width: max-content';
        const needs = full.getBoundingClientRect().width;
        full.remove();
        return box.width < needs - 1 || box.right > right;
      }).map((el) => el.name);
    });
    assert.deepEqual(bad, [], `at ${width} px wide`);
  }
  assert.deepEqual(page.problems, []);
});

check('quick switcher: find a VM and open it, act on it, or change page; by keyboard and on a phone', async () => {
  const key = (k, extra = {}) => page.run((name, more) => { (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...more })); }, k, extra);
  const shortcut = async () => key('k', await page.run(() => (/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true })));
  const type = (text) => page.run((t) => { const i = document.querySelector('#qs-input'); i.value = t; i.dispatchEvent(new Event('input')); }, text);
  const rows = () => page.run(() => [...document.querySelectorAll('.qs-row')].map((r) => `${r.querySelector('.qs-name').textContent}: ${r.querySelector('.qs-does').textContent}`));
  const loaded = () => page.until('the machines in the switcher', (n) => document.querySelectorAll('.qs-row .status').length >= n, VMS.length);
  const closed = () => page.run(() => !document.querySelector('.qs'));

  await page.size(1280, 900);
  await open('#/settings', 'ettings');
  await page.run(() => {
    localStorage.removeItem('vmm.recentVms');
    window.realOpen = window.open;
    window.opened = [];
    window.open = (url) => { window.opened.push(url); };
    window.realFetch = window.fetch;
    window.posted = [];
    window.fetch = (url, o) => { if (o?.method === 'POST') { window.posted.push(url); return Promise.resolve(new Response('{}', { status: 200 })); } return window.realFetch(url, o); };
  });
  try {
    await shortcut();
    await loaded();
    assert.equal((await rows())[0], 'macOS: Console', 'running machines first, by name');
    await type('small');
    assert.deepEqual(await rows(), ['Small Linux: Console', 'Small Linux: Open page', 'Small Linux: Suspend', 'Small Linux: Shut down']);
    await type('SMA shut');
    assert.deepEqual(await rows(), ['Small Linux: Shut down']);
    await type('shut');
    assert.deepEqual(await rows(), [], 'an action needs the name of a machine');
    await type('paused');
    assert.deepEqual(await rows(), ['Paused: Console', 'Paused: Open page', 'Paused: Resume']);
    const rdp = await page.run(async () => {
      const { rdpReady } = await import('/vm-info.js');
      const vm = { engine: 'qemu', os: 'windows', rdp: { enabled: true }, status: { running: true } };
      return [vm, { ...vm, status: {} }, { ...vm, rdp: undefined }, { ...vm, network: { mode: 'bridged' } }, { ...vm, os: 'linux' }].map(rdpReady);
    });
    assert.deepEqual(rdp, [true, false, false, false, false], 'Remote Desktop: only a running Windows VM that has it on, on NAT');
    await type('macos sus');
    assert.deepEqual(await rows(), [], "macOS VMs can't be suspended");
    await type('small');
    await key('Enter');
    assert.ok(await closed());
    assert.deepEqual(await page.run(() => window.opened), ['/console.html?id=aaaa0001']);

    await shortcut();
    await type('stopped st');
    assert.equal((await rows()).at(-1), 'Stopped: Start');
    await key('ArrowUp'); // from the first row round to the last
    await key('Enter');
    await page.until('the start request', () => window.posted.includes('/api/vms/aaaa0005/start'));
    await page.until('its console', () => window.opened.includes('/console.html?id=aaaa0005'));
    assert.deepEqual(await page.run(() => window.posted), ['/api/vms/aaaa0005/start'], 'nothing else was done');

    await shortcut();
    await loaded();
    assert.deepEqual((await rows()).slice(0, 2), ['Stopped: Open page', 'Small Linux: Console'], 'the ones used last come first');
    await key('Escape');
    assert.ok(await closed());
    await shortcut();
    await shortcut();
    assert.ok(await closed(), 'the shortcut closes it too');

    await shortcut();
    await type('host');
    await key('Enter');
    await page.until('the Host page', () => document.querySelector('#view h1')?.textContent.includes('Host'));

    await page.run(() => { document.querySelector('#modal-root').innerHTML = '<div class="modal-backdrop"></div>'; });
    await shortcut();
    assert.ok(await closed(), 'not over a dialog');
    await page.run(() => { document.querySelector('#modal-root').innerHTML = ''; });

    for (const width of [360, 390]) {
      await page.size(width, 700, true);
      const box = await page.run(() => { const r = document.querySelector('#switcher').getBoundingClientRect(); return { right: r.right, wide: document.documentElement.scrollWidth - document.documentElement.clientWidth }; });
      assert.ok(box.right <= width && box.wide <= 0, `the button fits at ${width} px`);
      await page.run(() => document.querySelector('#switcher').click());
      assert.equal(await page.run(() => document.activeElement.id), 'qs-input', 'the keyboard opens with the tap');
      await loaded();
      await type('w');
      const out = await page.run(() => { const l = document.querySelector('#qs-list'); return l.scrollWidth - l.clientWidth; });
      assert.ok(out <= 0, `the rows fit at ${width} px`);
      await page.run(() => document.querySelector('#qs-close').click());
    }
    await page.run(() => document.querySelector('#switcher').click());
    await loaded();
    await type('suspended');
    await page.run(() => document.querySelector('.qs-row').click());
    await page.until("the VM's page", () => document.querySelector('#view h1')?.textContent.includes('Suspended'));
    assert.ok(await closed());
  } finally {
    await page.run(() => { window.open = window.realOpen; window.fetch = window.realFetch; });
  }
  assert.deepEqual(page.problems, []);
});

check('alerts: turned on in Settings with an address nobody can guess, a test sent, and turned off', async () => {
  const got = [];
  const receiver = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push(JSON.parse(b)); res.end(); }); }).listen(0, '127.0.0.1');
  await new Promise((r) => receiver.once('listening', r));
  try {
    await page.size(390, 844, true);
    await open('#/settings', 'ettings');
    await page.until('the alert settings', () => document.querySelectorAll('[name=al-event]:checked').length === 7);
    const first = await page.run(() => {
      const more = document.querySelector('#alerts-more');
      const hidden = more.classList.contains('hidden');
      document.querySelector('[name=al-on]').click();
      const form = document.querySelector('#alerts-form');
      return { hidden, url: document.querySelector('[name=al-url]').value, wide: form.scrollWidth - form.clientWidth, test: document.querySelector('#al-test').disabled };
    });
    assert.ok(first.hidden && first.wide <= 0 && first.test);
    assert.match(first.url, /^https:\/\/ntfy\.sh\/stackmini-[a-z0-9]{20}$/);
    await page.run((url) => {
      const kind = document.querySelector('[name=al-kind]');
      kind.value = 'webhook';
      kind.dispatchEvent(new Event('change'));
      document.querySelector('[name=al-url]').value = url;
      document.querySelector('#alerts-form .primary').click();
    }, `http://127.0.0.1:${receiver.address().port}/hook`);
    await page.until('the test button', () => !document.querySelector('#al-test').disabled);
    await page.run(() => document.querySelector('#al-test').click());
    await page.until('the test in the card', () => document.querySelector('#al-last').textContent.includes('StackMini alerts work'));
    assert.equal(got[0].event, 'test');
    await page.run(() => { document.querySelector('[name=al-on]').click(); document.querySelector('#alerts-form .primary').click(); });
    await page.until('alerts to be off', async () => (await (await fetch('/api/alerts')).json()).on === false);
  } finally { receiver.closeAllConnections(); receiver.close(); }
  assert.deepEqual(page.problems, []);
});

check('usage history: graphs on a VM and the Host page, readable by touch and by keyboard', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  await open('#/host', 'Host');
  await page.until('the Mac to have two graphs', () => document.querySelectorAll('.us-plot svg .us-line').length >= 2);
  await open('#/', 'Machines');
  await page.run((id) => { location.hash = `#/vm/${id}`; }, USED);
  await page.until('four graphs', () => document.querySelectorAll('.us-plot svg').length === 4 && document.querySelector('.us-line'));
  const seen = await page.run(async () => {
    const charts = [...document.querySelectorAll('.us-chart')];
    const reads = () => charts.map((c) => c.querySelector('.us-read').textContent);
    const now = reads();
    const plot = charts[0].querySelector('.us-plot');
    plot.focus();
    plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    const key = reads()[0];
    const box = plot.getBoundingClientRect();
    plot.dispatchEvent(new PointerEvent('pointerdown', { clientX: box.left + box.width / 2, clientY: box.top + 5 }));
    const touch = reads()[0];
    plot.dispatchEvent(new PointerEvent('pointerleave'));
    const table = document.querySelector('#usage-table');
    table.open = true;
    await new Promise((r) => setTimeout(r, 100));
    return { now, key, touch, after: reads()[0], lines: charts[0].querySelectorAll('.us-line').length, rows: table.querySelectorAll('tbody tr').length,
      wide: document.documentElement.scrollWidth > innerWidth, cut: charts.some((c) => c.querySelector('svg').getBoundingClientRect().right > innerWidth) };
  });
  assert.match(seen.now[0], /^[\d.]+% now$/);
  assert.match(seen.now[1], /^[\d.]+ GB now$/);
  assert.match(seen.now[3], /^[\d.]+ Mbit\/s now$/);
  assert.match(seen.key, /^[\d.]+% at /);
  assert.match(seen.touch, /^[\d.]+% at /);
  assert.equal(seen.after, seen.now[0]);
  assert.equal(seen.lines, 2, 'no line across the time it was off');
  assert.ok(seen.rows > 200);
  assert.deepEqual([seen.wide, seen.cut], [false, false]);
  await page.run(() => document.querySelector('[data-range=week]').click());
  await page.until('the week', () => document.querySelector('#usage-note').textContent.includes('30 minutes'));
  // a period that can't be read doesn't show the other one's graphs as its own
  await page.run(() => {
    window.realFetch = window.fetch;
    window.fetch = (url, o) => (String(url).includes('/api/history/') ? Promise.resolve(new Response('{"error":"No history now"}', { status: 500, headers: { 'content-type': 'application/json' } })) : window.realFetch(url, o));
    document.querySelector('[data-range=day]').click();
  });
  await page.until('the reason', () => document.querySelector('#usage-note').textContent === 'No history now');
  assert.deepEqual(await page.run(() => [document.querySelectorAll('.us-plot svg').length, document.querySelector('.us-scroll').textContent, document.querySelectorAll('.us-plot').length > 0]), [0, '', true]);
  await page.run(() => { window.fetch = window.realFetch; document.querySelector('[data-range=week]').click(); });
  await page.until('the week again', () => document.querySelector('.us-plot svg .us-line') && document.querySelector('#usage-note').textContent.includes('30 minutes'));
  assert.deepEqual(page.problems, []);
});

check('a tag\'s machines together, and one command on several, on a phone', async () => {
  await page.size(360, 800, true);
  await open('#/host', 'Host');
  await open('#/', 'Machines');
  await page.until('the cards', () => document.querySelector('.vm-card'));
  assert.equal(await page.run(() => document.querySelector('#group-bar').textContent), '', 'no bar without a tag');
  await page.run(() => document.querySelector('[data-chip=production]').click());
  await page.until('the bar', () => document.querySelector('.group-bar'));
  const bar = () => page.run(() => ({ text: document.querySelector('.group-bar').textContent, off: [...document.querySelectorAll('[data-group]')].filter((b) => b.disabled).map((b) => b.dataset.group),
    wide: document.documentElement.scrollWidth > innerWidth }));
  const seen = await bar();
  assert.match(seen.text, /production 1 machine, 1 on/);
  assert.deepEqual([seen.off, seen.wide], [['start'], false]);
  groupCalls.length = 0;
  await page.run(() => { window.confirm = (q) => { window.asked = q; return false; }; document.querySelector('[data-group=stop]').click(); });
  assert.match(await page.run(() => window.asked), /Shut down 1 machine\?[^]*Nothing is forced off/);
  assert.deepEqual(groupCalls, [], 'nothing happens after Cancel');
  await page.run(() => { window.confirm = () => true; document.querySelector('[data-group=stop]').click(); });
  await page.until('the report', () => document.querySelector('.group-bar').textContent.includes('1 of 1 asked to shut down'));
  assert.deepEqual(groupCalls, ['aaaa0002 stop']);

  await page.run(() => document.querySelector('#group-run').click());
  await page.until('the machines to pick', () => document.querySelector('#run-form'));
  const form = await page.run(() => ({ all: document.querySelectorAll('[name=vm]').length, on: [...document.querySelectorAll('[name=vm]:checked')].map((x) => x.value), go: document.querySelector('#run-go').disabled }));
  assert.deepEqual(form, { all: 2, on: ['aaaa0002'], go: true }, 'the ones that are on, without the paused and the macOS one');
  await page.run(() => {
    document.querySelector('[name=vm][value=aaaa0001]').click();
    const c = document.querySelector('#run-form [name=command]');
    c.value = 'uptime';
    c.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#run-go').click();
  });
  await page.until('both results', () => document.querySelector('.run-sum')?.textContent === 'Done on 2 machines');
  const results = await page.run(() => ({ tags: [...document.querySelectorAll('.run-vm .tag')].map((x) => x.textContent).sort(), html: !!document.querySelector('.run-vm pre b'), text: document.querySelector('.run-vm pre').textContent.slice(0, 12),
    wide: document.querySelector('.modal-body').scrollWidth > document.querySelector('.modal-body').clientWidth }));
  assert.deepEqual(results, { tags: ['Done', 'Ended with 1'], html: false, text: '<b>hello</b>', wide: false });
  await page.run(() => document.querySelector('#modal-root [data-close]').click());
  await page.run(() => document.querySelector('#chip-clear').click());
  await page.until('the bar to go', () => !document.querySelector('.group-bar'));
  await page.run(() => document.querySelector('#run-command').click());
  await page.until('the last results on offer', () => document.querySelector('#run-last'));
  await page.run(() => document.querySelector('#modal-root [data-close]').click());
  assert.deepEqual(page.problems, []);
});

check('keep awake: a switch on the Host page', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  await open('#/host', 'Host');
  const text = () => page.run(() => `${document.querySelector('#awake').checked} ${document.querySelector('#awake-now').textContent}`);
  assert.match(await text(), /^true Working now/);
  await page.run(() => document.querySelector('#awake').click());
  await page.until('it to be off', () => document.querySelector('#awake-now').textContent.startsWith('Off'));
  await open('#/', 'Machines');
  await open('#/host', 'Host');
  assert.match(await text(), /^false Off/);
  assert.deepEqual(page.problems, []);
});

check('Host page: says when USB capture from an older version is still installed, and only then', async () => {
  await page.size(390, 844, true);
  await open('#/', 'Machines');
  await open('#/host', 'Host');
  assert.equal(await page.run(() => document.querySelector('#old-capture')), null);
  oldUsbCapture = true;
  try {
    await open('#/', 'Machines');
    await open('#/host', 'Host');
    assert.match(await page.run(() => document.querySelector('#old-capture').textContent), /still installed.*enable-usb-capture-macos\.sh --remove/s);
    assert.ok(await page.run(() => document.documentElement.scrollWidth <= innerWidth), 'fits a phone');
    if (process.env.SHOT) { await page.run(() => document.querySelector('#old-capture').scrollIntoView({ block: 'center' })); await page.screenshot(`${process.env.SHOT}-old-capture.png`); }
  } finally { oldUsbCapture = false; }
  assert.deepEqual(page.problems, []);
});

check('a group that is worked on: its bar follows the list as it is now', async () => {
  await open('#/host', 'Host');
  const seen = await page.run(async () => {
    const { drawGroupBar } = await import('/groups.js');
    const { state } = await import('/common.js');
    const real = { fetch: window.fetch, confirm: window.confirm, tags: state.vmTags };
    const box = document.createElement('div');
    box.innerHTML = '<div id="group-bar"></div><button id="run-command"></button>';
    document.body.append(box);
    let polls = 0;
    const job = { id: 'j', action: 'stop', finished: false, vms: [{ id: 'a', name: 'A', state: 'running' }] };
    window.confirm = () => true;
    window.fetch = async (url, o) => {
      if (!String(url).startsWith('/api/groups')) return real.fetch(url, o);
      if (String(url).endsWith('latest')) polls++;
      return new Response(JSON.stringify(polls < 2 ? job : { ...job, finished: true }), { headers: { 'content-type': 'application/json' } });
    };
    const vm = (id) => ({ id, name: id, engine: 'qemu', status: { running: true } });
    const text = () => box.querySelector('b').parentElement.textContent;
    const until = async (n) => { for (let i = 0; polls < n && i < 100; i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 50)); };
    try {
      state.vmTags = ['one'];
      drawGroupBar([vm('a')], () => {});
      box.querySelector('[data-group=stop]').click();
      await until(1);
      state.vmTags = ['three'];
      drawGroupBar([vm('b'), vm('c'), vm('d')], () => {});
      const before = text();
      await until(2);
      return [before, text()];
    } finally {
      window.fetch = real.fetch; window.confirm = real.confirm; state.vmTags = real.tags;
      box.remove();
    }
  });
  assert.deepEqual(seen, ['three 3 machines, 3 on', 'three 3 machines, 3 on']);
});

check('console clipboard: text copied in the VM again arrives again, but not when the connection comes back', async () => {
  await open('#/host', 'Host');
  const seen = await page.run(async () => {
    const { initConsoleTools } = await import('/console-tools.js');
    const cad = document.createElement('button');
    cad.id = 'cad';
    document.body.append(cad);
    const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { copied.push(t); } }, configurable: true });
    Object.defineProperty(document, 'hasFocus', { value: () => true, configurable: true });
    try {
      const tools = initConsoleTools({ id: 'aaaa0001', getRfb: () => null, info: { clipboard: true } });
      const connect = () => { const rfb = new EventTarget(); tools.attach(rfb); return (text) => rfb.dispatchEvent(new CustomEvent('clipboard', { detail: { text } })); };
      let copy = connect();
      copy('one'); copy('one'); // something else was copied on the Mac in between
      copy = connect();
      copy('one');
      copy('two');
      return copied;
    } finally {
      if (old) Object.defineProperty(navigator, 'clipboard', old); else delete navigator.clipboard;
      delete document.hasFocus;
      for (const s of ['#cad', '#clip-btn', '#files-btn', '#usb-btn', '#drawer', '#paste-catcher', '#drop-zone', '#transfers']) document.querySelector(s)?.remove();
    }
  });
  assert.deepEqual(seen, ['one', 'one', 'two']);
});

check('console help: an installer that does not work in this Windows is not recommended', async () => {
  const [now, old, oldClip, arm, linux] = await page.run(async () => {
    const { guestToolsHint: h } = await import('/console-tools.js');
    return [h({ os: 'windows', arch: 'x86_64', winVersion: '10' }), h({ os: 'windows', arch: 'x86_64', winVersion: 'xp' }), h({ os: 'windows', arch: 'x86_64', winVersion: '7' }, true),
      h({ os: 'windows', arch: 'aarch64', winVersion: '11' }), h({ os: 'linux' })];
  });
  assert.match(now, /virtio-win-guest-tools\.exe/);
  for (const hint of [old, oldClip, arm]) assert.doesNotMatch(hint, /guest-tools\.exe/);
  assert.match(old, /disc image/);
  assert.match(oldClip, /Paste by typing/);
  assert.match(linux, /qemu-guest-agent/);
});

check('Remote Desktop: a password that was just remembered is offered when the connection ends', async () => {
  await page.goto(`${BASE}/rdp.html?vm=aaaa0002`);
  try {
    await page.until('the form', () => document.readyState === 'complete' && document.querySelector('#rdp-vm').textContent.includes('aaaa0002'));
    await page.run(() => {
      let saved = null;
      const real = window.fetch;
      window.fetch = async (url, o) => {
        const say = (x) => new Response(JSON.stringify(x), { headers: { 'content-type': 'application/json' } });
        if (String(url).endsWith('/rdp/saved')) return say({ available: true, username: saved });
        if (!String(url).endsWith('/rdp/ticket')) return real(url, o);
        const b = JSON.parse(o.body);
        if (b.remember) saved = b.username;
        return say({ ticket: 'no-such-ticket' }); // so the connection ends at once
      };
      const f = document.querySelector('#rdp-form');
      f.username.value = 'dev';
      f.password.value = 'x';
      f.remember.checked = true;
      f.requestSubmit();
    });
    await page.until('the end of the connection', () => document.querySelector('#rdp-error').textContent && !document.querySelector('#rdp-login').classList.contains('hidden'));
    await page.until('the saved sign-in', () => !document.querySelector('#rdp-saved').classList.contains('hidden'));
    assert.equal(await page.run(() => document.querySelector('#rdp-use-saved').textContent), 'Connect as dev');
  } finally {
    page.problems.length = 0; // Chrome reports the refused connection
    await page.goto(BASE);
    await page.until('the page', () => document.querySelector('#view h1'));
  }
});

check('console sound: remembered, woken by a tap, and back after another app', async () => {
  await page.size(390, 844);
  await open('#/', 'Machines');
  const seen = await page.run(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const real = { AudioContext: window.AudioContext, WebSocket: window.WebSocket, now: Date.now };
    const sockets = [];
    let clock = 0;
    window.AudioContext = class {
      constructor() { this.state = 'suspended'; this.destination = {}; this.frozen = false; }
      get currentTime() { return this.frozen ? 1 : ++clock; }
      createGain() { return { gain: { value: 1 }, connect() {} }; }
      async resume() { this.state = 'running'; this.onstatechange?.(); }
      async close() { this.state = 'closed'; }
    };
    window.WebSocket = class { constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); setTimeout(() => this.onopen?.()); } close() { this.readyState = 3; this.onclose?.(); } };
    const { initSound } = await import('/console-sound.js');
    const make = () => {
      const button = document.createElement('button'), volume = document.createElement('input');
      volume.value = '0.8';
      document.body.append(button);
      return { button, sound: initSound({ button, volume, url: () => 'ws://test/audio' }) };
    };
    const tap = (el) => { el.dispatchEvent(new Event('pointerdown', { bubbles: true })); el.click(); };
    const out = [];
    const note = (what, { button, sound }) => out.push([what, button.textContent, sound.ctx?.state || null, sockets.filter((s) => s.readyState === 1).length]);
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
    const away = (ms) => {
      hidden = true; document.dispatchEvent(new Event('visibilitychange'));
      const t = real.now() + ms; Date.now = () => t;
      hidden = false; document.dispatchEvent(new Event('visibilitychange')); Date.now = real.now;
    };
    try {
      localStorage.removeItem('vmm-sound');
      const a = make();
      a.sound.available(true);
      tap(document.body); await wait(5);
      note('off until asked for', a);
      tap(a.button); await wait(5);
      note('on', a);
      a.sound.ctx.state = 'interrupted';
      const old = a.sound.ws;
      away(20000); await wait(5);
      note('back from another app', a);
      out.push(['new connection', a.sound.ws !== old]);
      const ctx = a.sound.ctx;
      ctx.frozen = true;
      away(100); await wait(600);
      out.push(['stuck one replaced', a.sound.ctx !== ctx, a.sound.ctx.state]);
      tap(a.button); await wait(5);
      note('off', a);
      tap(document.body); await wait(5);
      note('stays off', a);
      tap(a.button); await wait(5);
      a.sound.on = false; a.sound.ws.close(); // that page is gone
      const b = make();
      b.sound.available(false);
      tap(document.body);
      note('no sound card', b);
      b.sound.available(true);
      note('opened again', b);
      tap(b.button); await wait(5);
      note('tapped', b);
      tap(b.button);
      return out;
    } finally {
      Object.assign(window, { AudioContext: real.AudioContext, WebSocket: real.WebSocket });
      Date.now = real.now;
      delete document.hidden;
      localStorage.removeItem('vmm-sound');
    }
  });
  assert.deepEqual(seen, [
    ['off until asked for', '', null, 0],
    ['on', '🔊 Sound on', 'running', 1],
    ['back from another app', '🔊 Sound on', 'running', 1],
    ['new connection', true],
    ['stuck one replaced', true, 'running'],
    ['off', '🔇 Sound off', 'running', 0],
    ['stays off', '🔇 Sound off', 'running', 0],
    ['no sound card', '', null, 0],
    ['opened again', '🔊 Tap for sound', null, 0],
    ['tapped', '🔊 Sound on', 'running', 1],
  ]);
  assert.deepEqual(page.problems, []);
});

check('alerts: quiet hours are saved, there after a reload, and the card says what is held', async () => {
  await page.size(390, 844, true);
  await open('#/settings', 'ettings');
  await page.until('the alert settings', () => document.querySelectorAll('[name=al-event]:checked').length > 0);
  const first = await page.run((url) => {
    const f = (n) => document.querySelector(`[name=${n}]`);
    if (!f('al-on').checked) f('al-on').click();
    f('al-kind').value = 'webhook';
    f('al-kind').dispatchEvent(new Event('change'));
    f('al-url').value = url;
    const when = document.querySelector('#al-quiet-when');
    const before = when.classList.contains('hidden');
    f('al-quiet').click();
    f('al-quiet-from').value = '22:15';
    f('al-quiet-to').value = '06:45';
    const form = document.querySelector('#alerts-form');
    const seen = { before, after: when.classList.contains('hidden'), wide: form.scrollWidth - form.clientWidth };
    form.querySelector('.primary').click();
    return seen;
  }, 'http://127.0.0.1:9/hook');
  assert.deepEqual([first.before, first.after], [true, false], 'the times show only when it is ticked');
  assert.ok(first.wide <= 0, 'fits on a phone');
  await page.until('quiet hours saved', async () => (await (await fetch('/api/alerts')).json()).quiet?.from === '22:15');
  await page.run(() => location.reload());
  await page.until('the saved times after a reload', () => document.querySelector('[name=al-quiet]')?.checked
    && document.querySelector('[name=al-quiet-from]').value === '22:15' && document.querySelector('[name=al-quiet-to]').value === '06:45');
  // what the card says, with made-up answers
  for (const [waiting, quietNow, says] of [[1, true, '1 alert is held until the quiet hours end.'], [2, true, '2 alerts are held until the quiet hours end.'], [2, false, '2 alerts are waiting to be sent.'], [0, true, '']]) {
    await page.run((w, q) => {
      window.realFetch ||= window.fetch;
      window.fetch = async (u, o) => {
        const r = await window.realFetch(u, o);
        return String(u) === '/api/alerts' ? new Response(JSON.stringify({ ...await r.json(), waiting: w, quietNow: q }), { status: r.status, headers: { 'content-type': 'application/json' } }) : r;
      };
      document.querySelector('#al-waiting').textContent = 'old';
      document.querySelector('#alerts-form .primary').click();
    }, waiting, quietNow);
    await page.until(`the card to say: ${says}`, (t) => document.querySelector('#al-waiting').textContent === t, says);
  }
  await page.run(() => { window.fetch = window.realFetch; document.querySelector('[name=al-quiet]').click(); document.querySelector('[name=al-on]').click(); document.querySelector('#alerts-form .primary').click(); });
  await page.until('alerts and quiet hours off', async () => { const s = await (await fetch('/api/alerts')).json(); return s.on === false && s.quiet === null; });
  assert.deepEqual(page.problems, []);
});

check('closing the password box by clicking beside it frees the button that waited for it', async () => {
  await open('#/', 'Machines');
  await page.run(async () => {
    const { act, passwordModal } = await import('/common.js');
    const b = Object.assign(document.createElement('button'), { id: 'waits', textContent: 'Start' });
    document.querySelector('#view').append(b);
    act(b, () => passwordModal('Unlock', '', [{ name: 'password', label: 'Password' }], 'Unlock', async () => true));
  });
  assert.equal(await page.run(() => document.querySelector('#waits').disabled), true);
  await page.run(() => document.querySelector('.modal-backdrop').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  await page.until('the button to work again', () => !document.querySelector('#waits').disabled && document.querySelector('#waits').textContent === 'Start');
  await page.run(() => document.querySelector('#waits').remove());
});

check("a machine's settings can be saved with any amount of memory it can have", async () => {
  for (const memoryMB of [256, 1300]) {
    assert.equal(await api('aaaa0005', { memoryMB }), 200);
    await open('#/', 'Machines');
    await open('#/vm/aaaa0005', 'Stopped');
    await page.until('the form', () => document.querySelector('#settings [name=memoryGB]'));
    assert.deepEqual(await page.run(() => [...document.querySelectorAll('#settings :invalid')].map((el) => el.name)), [], `${memoryMB} MB`);
  }
  assert.equal(await api('aaaa0005', { memoryMB: 4096 }), 200);
});

check('a disc is the same under Drives & disks as in Settings, whichever changed it', async () => {
  await open('#/', 'Machines');
  await open('#/vm/aaaa0005', 'Stopped');
  await page.until('its drives', () => document.querySelector('[data-slot=iso] [data-insert]'));
  const disc = await page.run(() => [...document.querySelectorAll('[data-slot=iso] option')].map((o) => o.value).find(Boolean));
  assert.ok(disc, 'the library has a disc');
  const saved = async () => (await (await fetch('/api/vms/aaaa0005')).json()).iso || '';
  const pick = (sel, value) => page.run((q, v) => { const el = document.querySelector(q); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, sel, value);
  await pick('[data-slot=iso] select', disc);
  await page.click('[data-slot=iso] [data-insert]');
  await page.until('the disc in Settings', (d) => document.querySelector('#settings [name=iso]').value === d, disc);
  await pick('#settings [name=iso]', '');
  await page.until('the change to be noticed', () => document.querySelector('#settings.changed'));
  await page.click('#settings [type=submit]');
  await page.until('it to be saved', () => !document.querySelector('#settings.changed'));
  assert.equal(await page.run(saved), '', 'taken out in Settings');
  await page.until('an empty drive on the card', () => document.querySelector('[data-slot=iso] [data-eject]').disabled);
  assert.deepEqual(page.problems, []);
});

check('a machine on an internal network shows no SSH address, also when it had port forwards before', async () => {
  await open('#/', 'Machines');
  assert.deepEqual(await page.run(async () => {
    const { sshCommand } = await import('/vm-info.js');
    const vm = { engine: 'qemu', os: 'linux', portForwards: [{ proto: 'tcp', host: 2222, guest: 22 }], cloudInit: { username: 'dev' }, status: { running: true } };
    return [undefined, 'nat', 'internal', 'none'].map((mode) => sshCommand({ ...vm, network: mode && { mode } }));
  }), ['ssh -p 2222 dev@127.0.0.1', 'ssh -p 2222 dev@127.0.0.1', null, null]);
  assert.equal(await page.run(async () => (await import('/vm-info.js')).sshCommand({ engine: 'qemu', os: 'linux', portForwards: [{ proto: 'tcp', host: 2222, guest: 22 }] }, '[::1]')),
    'ssh -p 2222 user@::1', 'ssh takes an IPv6 address without brackets');
});
