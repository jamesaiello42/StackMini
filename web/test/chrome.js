// Drives a headless Chrome for browser.test.js, gui-smoke.mjs and scripts/shots.mjs over its DevTools protocol, with the `ws` package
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
      const timer = setTimeout(() => reject(new Error(`Chrome didn't start in 90 seconds: ${log.slice(-500)}`)), 90000); // GitHub's computers can be slow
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
    const attach = async (id) => {
      const { sessionId } = await send('Target.attachToTarget', { targetId: id, flatten: true });
      return openPage((method, params) => send(method, params, sessionId), (fn) => listeners.push((m) => m.sessionId === sessionId && fn(m)));
    };
    /** The window that the page opened by itself, once its address has this text in it. */
    const popup = async (address) => {
      for (const end = Date.now() + 15000; Date.now() < end; await sleep(100)) {
        const t = (await send('Target.getTargets')).targetInfos.find((x) => x.type === 'page' && x.targetId !== targetId && x.url.includes(address));
        if (t) return { ...(await attach(t.targetId)), close: () => send('Target.closeTarget', { targetId: t.targetId }) };
      }
      throw new Error(`Waited 15 seconds for the page to open a window with ${address}`);
    };
    return { page: await attach(targetId), popup,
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
  // confirm() and prompt() stop the page until they are answered: page.answer() says how, in advance
  const answers = [];
  onEvent(({ method, params }) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const a = answers.shift();
    if (!a || !params.message.includes(a.question)) problems.push(`A question nobody expected: ${params.message}`);
    send('Page.handleJavaScriptDialog', { accept: !!a, promptText: a?.text ?? params.defaultPrompt }).catch((e) => problems.push(e.message));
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
    /** Say OK to the next confirm() or prompt() that has this text in it, and type `text` into the prompt. */
    answer: (question, text = undefined) => { answers.push({ question, text }); },
    /** A real mouse click in the middle of an element: it only works on something a person could click too. */
    async click(selector) {
      // Chrome drops clicks on something it hasn't drawn yet
      await this.until(`${selector} to be drawn`, (sel) => document.querySelector(sel)?.offsetParent && new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(true))); }), selector);
      const at = await this.until(`${selector} to be there, switched on and not covered`, (sel) => {
        const el = document.querySelector(sel);
        if (!el || el.disabled) return null;
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        return r.width && top && (el.contains(top) || top.closest('label')?.contains(el)) ? { x, y } : null;
      }, selector);
      const mouse = { ...at, button: 'left', clickCount: 1 };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse });
    },
    /** Click a text box and type over what is in it. */
    async fill(selector, text) {
      await this.click(selector);
      await this.until(`${selector} to have the cursor`, (sel) => { const el = document.querySelector(sel); if (document.activeElement !== el) return false; el.select(); return true; }, selector);
      await send('Input.insertText', { text: String(text) });
      const now = await run((sel) => document.querySelector(sel).value, selector);
      if (now !== String(text)) throw new Error(`Typed into ${selector}, but it has ${now.length} characters instead of ${String(text).length}`);
    },
    /** Press and release one key: a letter, or a named key such as ArrowDown. */
    async press(key, windowsVirtualKeyCode) {
      const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode });
    },
    /** Wait until the function returns something true in the page. */
    async until(what, fn, ...args) {
      for (const end = Date.now() + 15000; ;) {
        const v = await run(fn, ...args).catch(() => null); // the page may be between two documents
        if (v) return v;
        if (Date.now() > end) throw new Error(`Waited 15 seconds for: ${what}. The page shows: ${await run(() => document.body.innerText.slice(0, 600)).catch(() => '')}`);
        await sleep(100);
      }
    },
    /** scale: how many pixels a picture has for each one of the page; 2 is as sharp as a Mac's screen. */
    size: (width, height, phone = false, scale = 1) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: phone }),
    /** For pictures: no scroll bars, and the page sees a Mac (⌘K, not Ctrl K) on any computer. */
    async forPictures() {
      await send('Emulation.setScrollbarsHidden', { hidden: true });
      const userAgent = (await run(() => navigator.userAgent)).replace(/\((X11|Windows|Macintosh)[^)]*\)/, '(Macintosh; Intel Mac OS X 10_15_7)').replace('Headless', '');
      await send('Emulation.setUserAgentOverride', { userAgent, platform: 'MacIntel' });
    },
    /** Type into whatever has the cursor. */
    type: (text) => send('Input.insertText', { text }),
    moveMouse: (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
    /** A PNG of what is on the screen, or of one part of it: { x, y, width, height }. */
    picture: async (part = null) => Buffer.from((await send('Page.captureScreenshot', part ? { clip: { ...part, scale: 1 } } : {})).data, 'base64'),
    block: (urls) => send('Network.setBlockedURLs', { urls }),
    offline: (on) => send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    screenshot: async (file) => fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot')).data, 'base64')),
  };
}
