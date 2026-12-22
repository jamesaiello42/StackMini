// End-to-end smoke test: a real Chrome clicks through the real page, with the real web app, the
// real runner and real (throwaway) QEMU VMs behind it. Everything lives in a scratch folder with
// its own ports and password, so it never sees your own VMs.
//
//     node --test web/test/gui-smoke.mjs
//
// It starts VMs, so ./scripts/check.sh doesn't run it (it only runs *.test.js). It needs QEMU and
// Chrome, Chromium or Edge. SMOKE_SHOTS=folder saves a picture of the page after every step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome, launch } from './chrome.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PASSWORD = crypto.randomUUID(); // new ones for every run
const NAME = 'Smoke test';
const COPY = 'Smoke test from backup';
const SHOTS = process.env.SMOKE_SHOTS && path.resolve(process.env.SMOKE_SHOTS);
const BEFORE = '0xa5', AFTER = '0x5a'; // what is written on the VM's disk, to see which state came back

const programs = [];
let dir, dataDir, base, browser, page;
let output = ''; // what the runner and the web app print

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function startProgram(folder, env) {
  const inherited = { ...process.env };
  // settings of the real StackMini on this computer have no place here
  for (const k of Object.keys(inherited)) if (/^(VMM_|RUNNER_|ADMIN_|TLS_|DATA_DIR$|HTTPS$|TRUST_PROXY$|LISTEN_HOST$|PORT$|NODE_TEST_CONTEXT$)/.test(k)) delete inherited[k];
  const p = spawn(process.execPath, ['src/server.js'], { cwd: path.join(ROOT, folder), env: { ...inherited, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { output = (output + d).slice(-8000); });
  programs.push(p);
}

async function answers(url) {
  for (const end = Date.now() + 20000; Date.now() < end; await sleep(100)) {
    try { await fetch(url); return; } catch { /* not listening yet */ }
  }
  throw new Error(`${url} didn't answer in 20 seconds`);
}

before(async () => {
  const chrome = findChrome();
  if (!chrome) throw new Error('This test needs Chrome, Chromium or Edge. CHROME_PATH picks one.');
  dir = fs.mkdtempSync('/tmp/vmm-smoke-'); // short: a VM's socket paths can't be longer than about 100 characters
  dataDir = path.join(dir, 'vmm');
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const [runnerPort, webPort] = [await freePort(), await freePort()];
  const RUNNER_TOKEN = crypto.randomUUID();
  startProgram('runner', { VMM_DATA_DIR: dataDir, TART_HOME: path.join(dir, 'tart'), RUNNER_PORT: String(runnerPort), RUNNER_TOKEN });
  await answers(`http://127.0.0.1:${runnerPort}`);
  base = `http://127.0.0.1:${webPort}`;
  startProgram('web', { DATA_DIR: path.join(dir, 'web'), LISTEN_HOST: '127.0.0.1', PORT: String(webPort), RUNNER_URL: `http://127.0.0.1:${runnerPort}`, RUNNER_TOKEN, ADMIN_PASSWORD: PASSWORD });
  await answers(base);
  browser = await launch(chrome);
  page = browser.page;
  await page.size(1280, 900);
});

after(async () => {
  await browser?.close();
  for (const p of programs) p.kill();
  // the runner leaves its VMs running when it stops, so a failed test would leave them behind
  const vms = path.join(dataDir || '', 'vms');
  for (const id of dataDir && fs.existsSync(vms) ? fs.readdirSync(vms) : []) {
    try { process.kill(parseInt(fs.readFileSync(path.join(vms, id, 'qemu.pid'), 'utf8'), 10), 'SIGKILL'); } catch { /* it isn't running */ }
  }
  await sleep(300);
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// ---------- what the steps are made of ----------
const picture = async (p, name) => { if (SHOTS) await p.screenshot(path.join(SHOTS, `${name.replace(/[^\w]+/g, '-')}.png`)); };
const pageSays = (text, where = '#view') => page.until(`"${text}" on the page`, (sel, t) => document.querySelector(sel)?.innerText.includes(t), where, text);
const status = (word) => waitLong(`the VM to be "${word}"`, (w) => document.querySelector('#vm-head .status')?.textContent.trim() === w, {}, word);
/** Like page.until, for work that can take more than 15 seconds on a slow computer. */
async function waitLong(what, fn, { ms = 60000, on = page } = {}, ...args) {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    if (await on.run(fn, ...args)) return;
    if (Date.now() > end) throw new Error(`Waited ${ms / 1000} seconds for ${what}. The page shows: ${await on.run(() => document.body.innerText.slice(0, 800))}`);
  }
}
const vmId = () => page.until("the VM's page", () => location.hash.match(/^#\/vm\/(\w+)$/)?.[1]);
const openVm = async (id, name) => {
  await page.click('nav a[data-route=machines]');
  await page.click(`.vm-card[data-id="${id}"] .vm-name a`);
  await page.until(`the page of ${name}`, (n) => document.querySelector('#vm-head h1')?.textContent === n && !!document.querySelector('#snap-list > *'), name);
};
const diskOf = (id) => path.join(dataDir, 'vms', id, 'disk.qcow2');
const writeDisk = (id, byte) => execFileSync('qemu-io', ['-f', 'qcow2', '-c', `write -P ${byte} 1M 1M`, diskOf(id)], { encoding: 'utf8' });
const diskHas = (id, byte) => !/verification failed/.test(execFileSync('qemu-io', ['-r', '-f', 'qcow2', '-c', `read -P ${byte} 1M 1M`, diskOf(id)], { encoding: 'utf8' }));

/** The console window that opened by itself: connected, with the VM's own picture in it, and its keys reach the VM. */
async function checkConsole(id) {
  const win = await browser.popup(`/console.html?id=${id}`);
  await win.size(1280, 900);
  await win.until('the console to connect', () => document.querySelector('#conn').textContent === 'Connected');
  // bright pixels are the firmware's logo or text; before that the screen is black and dark grey
  await waitLong("the VM's picture", () => {
    const c = document.querySelector('#screen canvas');
    if (!c?.width) return false;
    const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let bright = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] > 128 || px[i + 1] > 128 || px[i + 2] > 128) bright++;
    return bright > 200;
  }, { on: win });
  // without a system the VM ends up in its firmware, in a command line or a menu: once that holds
  // still, a letter shows up in the first and the arrow key moves the bar in the second
  await waitLong('the firmware to finish starting', () => {
    const now = document.querySelector('#screen canvas').toDataURL();
    if (now !== window.smokePicture) Object.assign(window, { smokePicture: now, smokeSince: Date.now() });
    return Date.now() - window.smokeSince > 7000; // longer than its "Press any key" countdown pauses
  }, { ms: 120000, on: win });
  await win.click('#screen canvas');
  await win.press('a', 65);
  await win.press('ArrowDown', 40);
  await win.until('a key to change the picture', () => document.querySelector('#screen canvas').toDataURL() !== window.smokePicture);
  return win;
}

const steps = [
  ['a wrong password is refused, the right one signs in', async () => {
    await page.goto(base);
    await page.fill('#login-form [name=password]', 'not-the-password');
    await page.click('#login-form [type=submit]');
    await page.until('the refusal', () => document.querySelector('#login-error').textContent);
    await page.fill('#login-form [name=password]', PASSWORD);
    await page.click('#login-form [type=submit]');
    await pageSays('No machines yet');
    await page.until('the runner to be connected', () => document.querySelector('#runner-pill').classList.contains('ok'));
  }],

  ['New machine creates a VM', async (vm) => {
    await page.click('#new-vm');
    await page.fill('#wizard [name=name]', NAME);
    await page.fill('#wizard [name=cpus]', 1);
    await page.fill('#wizard [name=memoryGB]', 0.5);
    await page.fill('#wizard [name=diskGB]', 2);
    await page.click('#start-now'); // off: the disk gets its known bytes first
    await page.click('#create');
    vm.id = await vmId();
    await status('Stopped');
    assert.ok(fs.existsSync(diskOf(vm.id)), 'the VM has no disk');
    writeDisk(vm.id, BEFORE);
  }],

  ['Start runs it and opens its console, which shows its screen', async (vm) => {
    await openVm(vm.id, NAME);
    await page.click('#vm-head [data-act=start]');
    await status('Running');
    const win = await checkConsole(vm.id);
    await picture(win, 'console');
    assert.deepEqual(win.problems, [], 'script errors in the console');
    await win.close();
  }],

  ['Pause and Resume', async () => {
    await page.click('#vm-head [data-act=pause]');
    await status('Paused');
    await page.click('#vm-head [data-act=resume]');
    await status('Running');
  }],

  ['Back up now makes a backup of the running VM', async () => {
    await page.click('#backup-now');
    await waitLong('the backup in the list', () => document.querySelector('#backup-list [data-brestore]')?.closest('tr').innerText.includes('live'));
  }],

  ['Force off stops it', async () => {
    page.answer(`Force off "${NAME}"?`);
    await page.click('#vm-head [data-act=kill]');
    await status('Stopped');
  }],

  ['a snapshot brings the disk back as it was', async (vm) => {
    await page.click('#snap-take');
    await page.fill('.modal [name=snapName]', 'smoke-1');
    await page.fill('.modal [name=snapNote]', 'before the change');
    await page.click('#snap-go');
    await page.until('the snapshot in the list', () => document.querySelector('#snap-list [data-restore="smoke-1"]') && document.querySelector('#snap-list').textContent.includes('before the change'));
    writeDisk(vm.id, AFTER);
    page.answer(`Roll "${NAME}" back to snapshot "smoke-1"?`);
    await page.click('#snap-list [data-restore="smoke-1"]');
    await pageSays('Snapshot restored', '#toasts');
    assert.ok(diskHas(vm.id, BEFORE), 'the disk is not what it was when the snapshot was taken');
    writeDisk(vm.id, AFTER); // so the backup below can't pass by copying today's disk
  }],

  ['Restore as new VM makes a second VM from the backup, and it starts', async (vm) => {
    page.answer('Name for the restored VM', COPY);
    await page.click('#backup-list [data-brestore]');
    vm.copy = await page.until('the page of the restored VM', (old) => { const id = location.hash.match(/^#\/vm\/(\w+)$/)?.[1]; return id !== old && id; }, vm.id);
    await status('Stopped');
    assert.ok(diskHas(vm.copy, BEFORE), 'the restored disk is not what was backed up');
    assert.ok(diskHas(vm.id, AFTER), 'restoring a backup changed the original VM');
    await page.click('#vm-head [data-act=start]');
    await status('Running');
    await (await checkConsole(vm.copy)).close();
    page.answer(`Force off "${COPY}"?`);
    await page.click('#vm-head [data-act=kill]');
    await status('Stopped');
  }],

  ['Delete asks for the name, and Recently deleted brings the VM back', async (vm) => {
    await openVm(vm.id, NAME);
    await page.click('#delete');
    await page.fill('.modal [name=confirmName]', 'Smoke');
    assert.equal(await page.run(() => document.querySelector('#del-go').disabled), true, 'Delete works without the full name');
    await page.fill('.modal [name=confirmName]', NAME);
    await page.click('#del-go');
    await page.until('only the other VM on the Machines page', (id) => { const c = [...document.querySelectorAll('.vm-card')]; return c.length === 1 && c[0].dataset.id === id; }, vm.copy);
    await page.click('nav a[data-route=settings]');
    await page.until('it in Recently deleted', (n) => document.querySelector('#trash-rows').innerText.includes(n), NAME);
    await page.click('#trash-rows [data-restore]');
    await pageSays('Restored', '#toasts');
    await openVm(vm.id, NAME);
    assert.ok(diskHas(vm.id, AFTER), 'the disk changed on its way through Recently deleted');
  }],

  ['Delete permanently erases that VM and no other', async (vm) => {
    await page.click('#delete');
    await page.click('.modal [name=permanent]');
    await page.fill('.modal [name=confirmName]', NAME);
    await page.click('#del-go');
    await page.until('only the other VM on the Machines page', (id) => { const c = [...document.querySelectorAll('.vm-card')]; return c.length === 1 && c[0].dataset.id === id; }, vm.copy);
    assert.equal(fs.existsSync(diskOf(vm.id)), false, 'the erased VM still has its disk');
    await page.click('nav a[data-route=settings]');
    const trash = await page.until('Recently deleted to load', () => { const t = document.querySelector('#trash-sum')?.textContent; return t && t !== 'Loading…' && document.querySelector('#trash-card').innerText; });
    assert.ok(!trash.includes(NAME), 'the VM went to Recently deleted instead of being erased');
    assert.ok(diskHas(vm.copy, BEFORE), "the other VM's disk changed");
  }],

  ['Sign out ends the session', async () => {
    await page.click('#logout');
    await page.until('the sign-in form', () => document.querySelector('#login-form').offsetParent);
    await page.run(() => { window.old = true; location.reload(); });
    await page.until('the sign-in form again after a reload', () => !window.old && document.querySelector('#login-form')?.offsetParent);
  }],
];

test('the main jobs work from sign-in to delete, with real VMs', { timeout: 8 * 60e3 }, async (t) => {
  const vm = {};
  for (const [name, run] of steps) {
    const from = Date.now();
    try {
      await run(vm);
      assert.deepEqual(page.problems, [], 'script errors or unexpected questions on the page');
    } catch (e) {
      await picture(page, `failed ${name}`).catch(() => {});
      e.message = `Step "${name}": ${e.message}\n\nThe programs said:\n${output}`;
      throw e;
    }
    await picture(page, name);
    t.diagnostic(`ok: ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
  }
});
