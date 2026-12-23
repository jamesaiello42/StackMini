// Runs the real web app with the made-up machines behind it, and takes pictures of its pages. Everything
// it makes is in one scratch folder that is deleted at the end, also after an error or Ctrl+C.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChrome, launch } from '../../web/test/chrome.js';
import * as demo from './demo-machines.mjs';
import { SCREENS, SCREEN } from './demo-screens.mjs';
import { startDemoRunner } from './demo-runner.mjs';
import { aboutThisComputer, privateIn } from './private.mjs';
import { readPng } from './png.mjs';
import { makeGif } from './gif.mjs';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web');
const DESKTOP = { width: 1360, height: 900 }, FILM = { width: 1200, height: 750 }, PHONE = { width: 390, height: 844 };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** What a step needs: how many words follow it. */
export const STEPS = {
  open: [1, 'a page: "#/host", "vm:web-server" or "console:web-server"'],
  click: [1, 'an element: "#snap-take", or "text=Take snapshot"'],
  fill: [2, 'a text box, and what to type in it'],
  wait: [1, 'an element that must be there first'],
  screen: [2, `a machine, and what its screen shows from now on: ${Object.keys(SCREENS).join(', ')}`],
  hold: [1, 'milliseconds a recording stands still'],
  phone: [0, 'a phone from here on'],
  desktop: [0, 'a desktop from here on'],
  only: [1, 'an element: the picture has only that'],
  full: [0, 'the whole page, not one screen of it'],
};

/** Whether one half of a picture is an exact copy of the other, side by side or one above the other. */
export function repeats({ width, height, rgb }) {
  if (rgb.every((v, i) => v === rgb[i % 3])) return false; // one colour all over
  const line = width * 3, half = Math.floor(width / 2) * 3, rows = Math.floor(height / 2);
  const right = (width * 3) - half;
  const sides = () => { for (let at = 0; at < rgb.length; at += line) if (rgb.compare(rgb, at + right, at + line, at, at + half)) return false; return true; };
  return !rgb.compare(rgb, (height - rows) * line, height * line, 0, rows * line) || sides();
}

/** A picture of the page once it stands still. Just after its size changed, Chrome on a Mac gives
 * one that has the page four times over. Returns { png, width, height, rgb }. */
async function steadyPicture(page, name) {
  let last = null;
  for (const end = Date.now() + 10_000; Date.now() < end;) {
    await sleep(300);
    const png = await page.picture();
    if (last?.equals(png)) {
      const picture = readPng(png);
      if (!repeats(picture)) return { png, ...picture };
    }
    last = png;
  }
  throw new Error(`Chrome didn't draw the demo screen "${name}" properly in 10 seconds. Try again.`);
}

/** Returns { picture(steps), recording(steps), close }. */
export async function openStudio() {
  const chrome = findChrome();
  if (!chrome) throw new Error('This needs Chrome, Chromium, Edge or Brave. CHROME_PATH picks one.');
  process.env.TZ = 'UTC'; // the pictures don't tell where they were taken
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stackmini-shots-'));
  let browser, runner, web;
  const cleanUp = () => { web?.kill('SIGKILL'); fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); };
  process.once('exit', cleanUp);
  const stop = () => process.exit(130); // runs the 'exit' handlers, also the one that ends Chrome
  process.once('SIGINT', stop).once('SIGTERM', stop);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off('SIGINT', stop).off('SIGTERM', stop);
    await browser?.close();
    runner?.close();
    if (web && web.exitCode === null && web.signalCode === null) { const gone = new Promise((r) => { web.once('exit', r); }); web.kill('SIGKILL'); await gone; }
    cleanUp();
    process.off('exit', cleanUp);
  };
  try {
    browser = await launch(chrome);
    const { page } = browser;
    await page.forPictures();
    const screens = {};
    await page.size(SCREEN.width, SCREEN.height);
    for (const [name, html] of Object.entries(SCREENS)) {
      await page.goto(`data:text/html;charset=utf-8,${encodeURIComponent(`<!DOCTYPE html><title>${name}</title>${html}`)}`);
      await page.until(`the screen ${name}`, (n) => document.title === n && document.readyState === 'complete', name);
      screens[name] = await steadyPicture(page, name);
    }

    const machines = demo.machines();
    const token = crypto.randomUUID(), password = crypto.randomUUID();
    runner = await startDemoRunner({ machines, screens, token });
    const data = path.join(scratch, 'web');
    fs.mkdirSync(data);
    const save = (name, value) => fs.writeFileSync(path.join(data, name), typeof value === 'string' ? value : JSON.stringify(value));
    save('vms.json', { vms: machines.map(({ vm }) => ({ ...vm, ...(demo.snapNotes[vm.id] ? { snapNotes: demo.snapNotes[vm.id] } : {}) })), settings: {} });
    save('history.json', demo.history(machines));
    save('api-tokens.json', demo.apiTokens);
    save('audit.log', demo.activity(machines));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let said = '';
    // only these settings: nothing of the real StackMini on this computer reaches the web app
    web = spawn(process.execPath, ['src/server.js'], { cwd: WEB, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: scratch, TZ: 'UTC', DATA_DIR: data, LISTEN_HOST: '127.0.0.1', PORT: String(port), RUNNER_URL: `http://127.0.0.1:${runner.port}`, RUNNER_TOKEN: token, ADMIN_USER: demo.LOGIN, ADMIN_PASSWORD: password } });
    for (const s of [web.stdout, web.stderr]) s.on('data', (d) => { said = (said + d).slice(-3000); });
    for (const end = Date.now() + 20_000; ; await sleep(100)) {
      if (await fetch(base).then(() => true, () => false)) break;
      if (web.exitCode !== null || Date.now() > end) throw new Error(`The web app didn't start. Were its packages installed (cd web && npm ci)? It said:\n${said}`);
    }
    await page.goto(base);
    await page.until('the sign-in form', () => document.querySelector('#login-form')?.offsetParent);
    await page.run((username, pw) => fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: JSON.stringify({ username, password: pw }) }).then((r) => { if (!r.ok) throw new Error(`Signing in failed (${r.status})`); }), demo.LOGIN, password);

    const mine = aboutThisComputer();
    const work = (steps, film) => new Shoot({ page, base, runner, mine, film }).run(steps);
    return { close,
      picture: async (steps) => (await work(steps, false)).still(),
      recording: async (steps) => makeGif((await work(steps, true)).frames, FILM) };
  } catch (e) {
    await close();
    throw e;
  }
}

class Shoot {
  constructor({ page, base, runner, mine, film }) {
    Object.assign(this, { page, base, runner, mine, film, frames: [], onPhone: false, part: null, at: { x: FILM.width / 2, y: FILM.height / 2 } });
  }

  async run(steps) {
    await this.resize();
    for (const [name, ...words] of steps) {
      if (!STEPS[name]) throw new Error(`There is no step called "${name}". There are: ${Object.keys(STEPS).join(', ')}`);
      try { await this[name](...words); } catch (e) { e.message = `Step "${[name, ...words].join(' ')}": ${e.message}`; throw e; }
    }
    if (this.page.problems.length) throw new Error(`The page had script errors: ${this.page.problems.splice(0).join('; ')}`);
    return this;
  }

  async resize(height) {
    // a phone's picture in a recording is as high as the recording
    const size = this.onPhone ? { ...PHONE, ...(this.film ? { height: FILM.height } : {}) } : this.film ? FILM : DESKTOP;
    const now = [size.width, Math.max(size.height, height || 0), this.onPhone, this.film ? 1 : 2];
    if (`${now}` === this.sized) return;
    this.sized = `${now}`;
    await this.page.size(...now);
    await sleep(300); // Chrome on a Mac needs a moment before its pictures are right again
  }

  // ---------- the steps ----------
  async open(where) {
    const [, kind, name] = where.match(/^(vm|console):(.+)$/) || [];
    const id = kind && await this.idOf(name);
    const url = kind === 'console' ? `/console.html?id=${id}` : `/?${Date.now()}${kind ? `#/vm/${id}` : where}`; // a fresh page each time
    this.part = null;
    await this.resize();
    await this.page.goto(this.base + url);
    await this.page.until('the page', (u) => location.href.endsWith(u) && document.readyState === 'complete', url);
    // a phone has no room for the word "Connected", so it is there but not shown
    if (kind === 'console') await this.page.until('the console to connect', () => document.querySelector('#conn.ok') && document.querySelector('#screen canvas')?.width);
    else {
      await this.page.until('the page to have its title', () => document.querySelector('#view h1'));
      await this.page.run(async () => { // the little graphs on the cards normally fill up in the first minutes
        const { state } = await import('/common.js');
        const vms = await fetch('/api/vms').then((r) => r.json());
        for (const [n, key] of ['host', ...vms.filter((v) => v.status.running).map((v) => v.id)].entries()) {
          state.history[key] = Array.from({ length: 40 }, (_, i) => 22 + 9 * Math.sin(i / 3 + n) + 6 * Math.sin(i / 1.3 + 2 * n));
        }
      });
      await this.page.until('the graphs', () => !document.querySelector('.live-stats') || document.querySelector('.live-stats .spark-line'));
    }
    // a console opens in a window of its own; here it stays in this one, where the camera is
    await this.page.run(() => { window.open = (u) => { location.href = u; return null; }; });
    await this.settle();
    await this.frame(400);
  }

  async click(selector) {
    const sel = await this.find(selector);
    if (this.film) await this.pointTo(sel);
    await this.page.click(sel);
    await this.settle();
    await this.frame(300);
  }

  async fill(selector, text) {
    const sel = await this.find(selector);
    if (this.film) await this.pointTo(sel);
    await this.page.fill(sel, this.film ? '' : text);
    if (this.film) for (const letter of text) { await this.page.type(letter); await this.frame(70); }
    await this.settle();
    await this.frame(300);
  }

  async wait(selector) {
    const sel = await this.find(selector);
    await this.page.until(`${selector} to be on the page`, (s) => document.querySelector(s)?.getClientRects().length, sel);
    await this.settle();
    await this.frame(200);
  }

  async screen(machine, name) {
    this.runner.setScreen(await this.idOf(machine), name);
    await sleep(300); // the console draws it a moment later
    await this.frame(300);
  }

  async hold(ms) {
    if (!(Number(ms) > 0 && Number(ms) <= 20_000)) throw new Error('hold needs 1 to 20000 milliseconds');
    await this.frame(Number(ms));
  }

  phone() { this.onPhone = true; return this.resize(); }
  desktop() { this.onPhone = false; return this.resize(); }

  async only(selector) {
    await this.full();
    const sel = await this.find(selector);
    this.part = await this.page.until(`${selector} to be on the page`, (s) => {
      const r = document.querySelector(s)?.getBoundingClientRect();
      return r?.width && { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
    }, sel);
  }

  async full() {
    if (this.film) throw new Error('A recording shows one screen: "only" and "full" are for pictures');
    await this.page.run(() => scrollTo(0, 0));
    await this.resize(await this.page.run(() => document.documentElement.scrollHeight));
    await this.settle();
  }

  // ---------- what they are made of ----------
  idOf(name) {
    return this.page.run(async (n) => {
      const vms = await fetch('/api/vms').then((r) => r.json());
      const vm = vms.find((v) => v.name === n);
      if (!vm) throw new Error(`There is no demo machine called "${n}". There are: ${vms.map((v) => v.name).join(', ')}`);
      return vm.id;
    }, name);
  }

  /** The CSS selector for what a step names. */
  async find(selector) {
    for (const [all, name] of selector.matchAll(/\{([\w-]+)\}/g)) selector = selector.replace(all, await this.idOf(name));
    if (!selector.startsWith('text=')) return selector;
    const mark = `shot-${++Shoot.marks}`;
    await this.page.until(`a button or link that says "${selector.slice(5)}"`, (text, m) => {
      // with a dialog open, only what is in it can be clicked
      const says = (el) => el.textContent.replace(/\s+/g, ' ').trim();
      const all = [...(document.querySelector('.modal, .sheet') || document).querySelectorAll('button, a, summary, label, [role=option]')].filter((el) => el.getClientRects().length);
      const el = all.find((x) => says(x) === text) || all.find((x) => says(x).includes(text));
      if (el) el.dataset.shotMark = m;
      return !!el;
    }, selector.slice(5), mark);
    return `[data-shot-mark="${mark}"]`;
  }

  /** Waits until the page stands still: its pictures are there, and its text stays the same. */
  async settle() {
    let last = null;
    for (const end = Date.now() + 6000; Date.now() < end; await sleep(150)) {
      const now = await this.page.run(() => {
        const text = document.body.innerText;
        const busy = /Loading…|Adding it up…|Working…|Looking…|Connecting…/.test(text) || [...document.images].some((i) => i.getClientRects().length && !(i.complete && i.naturalWidth));
        // for about a second the console says that the VM's screen can't change size, until it knows better
        if (document.querySelector('#vmsize-hint:not(.hidden)')) return null;
        // moving numbers on the cards are not a page that is still being built
        return busy || document.fonts.status !== 'loaded' ? null : `${location.href} ${text.replace(/[\d.]+/g, '')}`;
      }).catch(() => null);
      if (now && now === last) return;
      last = now;
    }
  }

  /** Moves the drawn mouse pointer to the middle of an element. */
  async pointTo(selector) {
    const to = await this.page.until(`${selector} to be on the page`, (s) => {
      const el = document.querySelector(s);
      if (!el?.getClientRects().length) return null;
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, selector);
    const from = this.at, moves = 7;
    this.at = to;
    if (this.onPhone) return; // a finger leaves no pointer
    for (let i = 1; i <= moves; i++) {
      const part = 0.5 - 0.5 * Math.cos((Math.PI * i) / moves);
      await this.drawPointer({ x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part });
      await this.page.moveMouse(to.x, to.y);
      await this.frame(i === moves ? 250 : 50);
    }
  }

  drawPointer({ x, y }) {
    return this.page.run((left, top) => {
      let el = document.querySelector('#shot-pointer');
      if (!el) {
        const NS = 'http://www.w3.org/2000/svg';
        el = document.createElementNS(NS, 'svg');
        el.id = 'shot-pointer';
        el.setAttribute('viewBox', '0 0 16 22');
        const arrow = document.createElementNS(NS, 'path');
        for (const [k, v] of Object.entries({ d: 'M1 1v16l4-4 3 7 3-1-3-7h6z', fill: '#fff', stroke: '#000', 'stroke-width': '1.2' })) arrow.setAttribute(k, v);
        el.append(arrow);
        Object.assign(el.style, { position: 'fixed', width: '18px', height: '25px', zIndex: 2147483647, pointerEvents: 'none' });
        document.body.append(el);
      }
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    }, x, y);
  }

  /** Adds what is on the screen now to the recording, for this long. */
  async frame(ms) {
    if (this.film) this.frames.push({ png: await this.still(), ms });
  }

  /** A picture, unless the page shows something private just before or just after it. */
  async still() {
    await this.check();
    const png = await this.page.picture(this.part);
    await this.check();
    return png;
  }

  async check() {
    const found = privateIn(await this.page.run(() => {
      const boxes = [...document.querySelectorAll('input:not([type=password]), textarea, select')].filter((el) => el.getClientRects().length);
      return [document.body.innerText, ...boxes.flatMap((el) => [el.tagName === 'SELECT' ? el.selectedOptions[0]?.text : el.value, el.placeholder])].join('\n');
    }), this.mine);
    if (found.length) throw new Error(`No picture was taken, because the page shows ${found.join(' and ')}. The demo must only show made-up machines: look at what this page gets its text from.`);
  }
}
Shoot.marks = 0;
