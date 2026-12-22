// Drives a headless Chrome for browser.test.js over its DevTools protocol, with the `ws` package
// the web app already uses. The browser gets a throwaway profile, so it never sees your own tabs,
// sign-ins or settings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';

const APPS = ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser'];
const NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];

/** Path of an installed Chrome-like browser, or null. CHROME_PATH picks one. */
export function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (process.platform === 'darwin') {
    return APPS.map((a) => `/Applications/${a}.app/Contents/MacOS/${a}`).find((f) => fs.existsSync(f)) || null;
  }
  for (const n of NAMES) {
    try { return execFileSync('which', [n], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* try the next one */ }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch(bin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-chrome-'));
  const args = ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--use-mock-keychain', '--password-store=basic'];
  // Chrome's sandbox doesn't work as root or in most containers; it only opens the test's own page
  if (process.platform === 'linux') args.push('--no-sandbox', '--disable-dev-shm-usage');
  // its own process group, so that Chrome's helper processes can be stopped along with it
  const child = spawn(bin, [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  const exited = new Promise((r) => child.once('exit', r));
  const killAll = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
  process.once('exit', killAll);
  const cleanUp = async () => {
    await Promise.race([exited, sleep(3000)]); // it was asked to close; give it a moment
    killAll();
    child.stderr.destroy(); // a helper that still holds this pipe would keep the tests from ending
    // a leftover temporary folder is no reason to fail the tests
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the system clears it */ }
  };
  try {
    const url = await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(new Error(`Chrome didn't start in 30 seconds: ${log.slice(-500)}`)), 30000);
      child.stderr.on('data', (d) => {
        log += d;
        const m = log.match(/DevTools listening on (ws:\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      child.once('error', (e) => { clearTimeout(timer); reject(e); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome stopped (${code}): ${log.slice(-500)}`)); });
    });
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    let next = 1;
    const waiting = new Map();
    const listeners = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (!m.id) { listeners.forEach((fn) => fn(m)); return; }
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (!w) return;
      if (m.error) w.reject(new Error(`${w.method}: ${m.error.message}`)); else w.resolve(m.result);
    });
    ws.on('close', () => { for (const w of waiting.values()) w.reject(new Error('Chrome closed')); waiting.clear(); });
    const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method}: no answer from Chrome in 20 seconds`)); }, 20000);
      waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
    // the tab Chrome opened by itself: a second one would be in the background, where pages don't draw
    const { targetId } = (await send('Target.getTargets')).targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    return { page: await openPage((method, params) => send(method, params, sessionId), (fn) => listeners.push((m) => m.sessionId === sessionId && fn(m))),
      close: async () => { await send('Browser.close').catch(() => {}); ws.terminate(); await cleanUp(); } };
  } catch (e) {
    killAll();
    await cleanUp();
    throw e;
  }
}

async function openPage(send, onEvent) {
  const problems = []; // script errors and anything the Content-Security-Policy blocked
  onEvent(({ method, params }) => {
    if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') problems.push(params.args.map((a) => a.value ?? a.description).join(' '));
    if (method === 'Log.entryAdded' && params.entry.level === 'error' && params.entry.source !== 'network') problems.push(params.entry.text);
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  /** Run a function in the page and return its (JSON) result. */
  const run = async (fn, ...args) => {
    const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return {
    problems,
    run,
    goto: (url) => send('Page.navigate', { url }),
    /** Wait until the function returns something true in the page. */
    async until(what, fn, ...args) {
      for (const end = Date.now() + 15000; ;) {
        const v = await run(fn, ...args).catch(() => null); // the page may be between two documents
        if (v) return v;
        if (Date.now() > end) throw new Error(`Waited 15 seconds for: ${what}. The page shows: ${await run(() => document.body.innerText.slice(0, 600)).catch(() => '')}`);
        await sleep(100);
      }
    },
    size: (width, height, phone = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: phone }),
    offline: (on) => send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    screenshot: async (file) => fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot')).data, 'base64')),
  };
}
