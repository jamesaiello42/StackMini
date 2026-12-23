// Alerts: a message to a phone (through ntfy) or to a webhook when something goes wrong while
// nobody is looking. Off until it's turned on in Settings.
import express from 'express';
import { db, saveDb, findVm, runner, wrap, bad, audit } from './core.js';
import { AlertWatch, askedToStop, wantsRestart } from './alert-watch.js';
import { restartAfterCrash } from './crash-restart.js';
import { isQuiet, quietWindow } from './schedule.js';

const TICK_MS = 30_000;
const KEEP_MS = 3600_000; // an alert that can't be sent (no internet) is tried again for an hour
const MAX_WAITING = 20;
export const ALERT_EVENTS = ['crash', 'failed', 'disk', 'space', 'health', 'power', 'runner'];
export const alertsRoutes = express.Router();

let watch = new AlertWatch();
let restartWatch = new AlertWatch(); // its own, because it also works with alerts off
const restartLater = new Set(); // ids of crashed VMs that the runner was busy with
let sending = false;
let last = null; // { at, ok, title, error }

// What isn't sent yet: there is no internet, or these are the quiet hours. It is saved, so a restart
// doesn't lose it. `since` is when the first try was: a night of holding doesn't use up its hour.
function loadWaiting() {
  const w = db.settings.alertWaiting;
  return Array.isArray(w) ? w.map((a) => ({ ...a, since: null })) : [];
}

function persistWaiting() {
  db.settings.alertWaiting = waiting.map((a) => ({ event: a.event, title: a.title, message: a.message, good: a.good, vm: a.vm, at: a.at }));
  saveDb();
}

/** The same, where a full drive must not stop the alert itself. */
function tryPersist() {
  try { persistWaiting(); } catch (e) { console.error(`alerts: couldn't save what is waiting: ${e.message}`); }
}

let waiting = loadWaiting();

const settings = () => ({ on: false, kind: 'ntfy', url: '', events: ALERT_EVENTS, quiet: null, ...(db.settings.alerts || {}) });

/** The address alerts go to. Its text is a secret (whoever knows an ntfy topic can read it), so errors never repeat it. */
export function cleanAlertUrl(kind, raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw bad('Enter the whole address, starting with https://'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.href.length > 1000) throw bad("That address can't be used. It must start with https:// (or http://) and have no user name or password in it.");
  if (kind === 'ntfy' && !/^\/(?:[^/]+\/)*[-_A-Za-z0-9]{1,64}$/.test(u.pathname)) throw bad('An ntfy address ends with the topic: up to 64 letters, numbers, - and _, for example https://ntfy.sh/my-topic');
  return u.href;
}

/** What is sent for an alert: ntfy takes JSON at the server's own address, with the topic in it. */
export function alertRequest(kind, url, a) {
  if (kind !== 'ntfy') return { url, body: { app: 'StackMini', event: a.event, title: a.title, message: a.message, vm: a.vm || null, at: a.at } };
  const u = new URL(url);
  const cut = u.pathname.lastIndexOf('/');
  const topic = u.pathname.slice(cut + 1);
  u.pathname = u.pathname.slice(0, cut + 1);
  return { url: u.href, body: { topic, title: a.title, message: a.message, priority: a.good ? 3 : 4, tags: [a.good ? 'white_check_mark' : 'warning'] } };
}

async function deliver({ kind, url }, a) {
  const r = alertRequest(kind, url, a);
  let res;
  try {
    res = await fetch(r.url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r.body), signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw bad(`Couldn't reach the address${e.cause?.code ? ` (${e.cause.code})` : ''}`, 502);
  }
  await res.body?.cancel().catch(() => {});
  if (!res.ok) throw bad(`The address answered with error ${res.status}`, 502);
}

async function send(cfg, a) {
  try {
    await deliver(cfg, a);
    last = { at: new Date().toISOString(), ok: true, title: a.title };
  } catch (e) {
    last = { at: new Date().toISOString(), ok: false, title: a.title, error: e.message };
    throw e;
  }
}

/** Sends what is waiting, oldest first. What fails stays for the next time. */
async function flush() {
  if (sending) return;
  sending = true;
  try {
    while (waiting.length && settings().on) {
      const a = waiting[0];
      a.since = a.since || Date.now(); // the hour of tries starts now, when it first tries; a night of holding does not count
      try {
        await send(settings(), a);
      } catch (e) {
        if (Date.now() - a.since < KEEP_MS) break;
        console.error(`alert not sent: ${a.title}: ${e.message}`);
      }
      waiting = waiting.filter((x) => x !== a);
      tryPersist(); // after each one: a restart now must not send it again
    }
  } finally { sending = false; }
}

/** Tell the owner. event: one of ALERT_EVENTS; good: it's over, all is well again. */
export function alertOwner(event, title, message, { vm = null, good = false } = {}) {
  const s = settings();
  if (!s.on || !s.events.includes(event)) return;
  console.log(`alert: ${title}`);
  waiting.push({ event, title, message, good, vm: vm && { id: vm.id, name: vm.name }, at: new Date().toISOString(), since: null });
  waiting = waiting.slice(-MAX_WAITING);
  tryPersist();
  // during quiet hours it is held; the tick sends it the moment the window is over
  if (!isQuiet(s.quiet?.from, s.quiet?.to)) flush();
}

async function tick() {
  const { on, quiet } = settings();
  if (!on) watch = new AlertWatch();
  const w = watch;
  const watched = db.vms.filter((v) => v.engine === 'qemu' && !v.pending && (on || wantsRestart(v)));
  if (!on && !watched.length) { restartWatch = new AlertWatch(); return; }
  const free = await runner('GET', '/api/info').then((i) => Object.values(i.storage?.freeBytes || {}), () => null);
  const vms = free ? await Promise.all(watched.map(async (vm) => ({
    vm, status: await runner('GET', `/api/vms/${vm.id}/status?engine=${vm.engine}`).catch(() => null) }))) : [];
  const crashed = restartWatch.check({ runnerOk: !!free, vms: vms.filter((x) => wantsRestart(x.vm)), free: [] }).filter((a) => a.event === 'crash');
  if (on && w === watch) {
    for (const a of w.check({ runnerOk: !!free, vms, free: free || [] })) {
      // one that is started again gets its own message below
      if (a.event !== 'crash' || !crashed.some((c) => c.vm === a.vm)) {
        if (a.event === 'crash') audit(null, 'crash', a.vm);
        alertOwner(a.event, a.title, a.message, a);
      }
    }
  }
  for (const a of crashed) restartLater.add(a.vm.id);
  for (const id of [...restartLater]) {
    const now = vms.find((x) => x.vm.id === id);
    if (now && !now.status) continue; // no answer: look again
    restartLater.delete(id);
    // deleted, changed, started or stopped on purpose in the meantime
    if (!now || findVm(id) !== now.vm || !wantsRestart(now.vm) || !now.status.crashed || now.status.suspended || askedToStop(now.vm, Date.now())) continue;
    const r = await restartAfterCrash(now.vm);
    if (r) alertOwner('crash', r.title, r.message, { vm: now.vm });
    else restartLater.add(id);
  }
  // held alerts are sent the moment the quiet hours are over
  if (!isQuiet(quiet?.from, quiet?.to)) flush();
}

/** Called once the web app is up. */
export function startAlerts() {
  let busy = false;
  const run = () => {
    if (busy) return;
    busy = true;
    tick().catch((e) => console.error(`alerts: ${e.message}`)).finally(() => { busy = false; });
  };
  run();
  setInterval(run, TICK_MS).unref();
}

const answer = () => {
  const s = settings();
  return { ...s, last, waiting: waiting.length, quietNow: isQuiet(s.quiet?.from, s.quiet?.to) };
};

alertsRoutes.get('/api/alerts', (req, res) => res.json(answer()));

alertsRoutes.put('/api/alerts', wrap(async (req, res) => {
  const b = req.body;
  const on = b.on === true;
  const kind = b.kind === 'webhook' ? 'webhook' : 'ntfy';
  if (!Array.isArray(b.events) || b.events.some((e) => !ALERT_EVENTS.includes(e))) throw bad(`events must be a list of: ${ALERT_EVENTS.join(', ')}`);
  if (on && !b.events.length) throw bad('Tick at least one thing to be told about');
  // off: a half-typed address is no reason to refuse
  const url = on || b.url ? cleanAlertUrl(kind, b.url) : '';
  // quiet hours: an optional night window, its two times as HH:MM. Left out: the saved one stays.
  let quiet;
  if (b.quiet === undefined) quiet = settings().quiet;
  else if (b.quiet === null) quiet = null;
  else { try { quiet = quietWindow(b.quiet.from, b.quiet.to); } catch (e) { throw bad(e.message); } }
  // a new destination, or alerts off, drops what was held; turning the window off lets it send at once
  if (url !== settings().url || !on) waiting = [];
  db.settings.alerts = { on, kind, url, events: ALERT_EVENTS.filter((e) => b.events.includes(e)), quiet };
  persistWaiting();
  audit(req, on ? 'alerts-on' : 'alerts-off', null, { kind });
  res.json(answer());
}));

alertsRoutes.post('/api/alerts/test', wrap(async (req, res) => {
  const s = settings();
  if (!s.on) throw bad('Turn alerts on and save first', 409);
  await send(s, { event: 'test', title: 'StackMini alerts work', message: 'This is a test. You get a message like this when something needs you.', good: true, vm: null, at: new Date().toISOString() });
  res.json(answer());
}));
