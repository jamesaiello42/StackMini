// What every page of StackMini uses: DOM helpers, the API client, the shared state, dialogs and toasts.
// Pages import from here; this file imports none of them.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Progress bars carry their width in data-pct: the CSP allows no style="…" attributes, but setting
// element.style from script is fine. Runs whenever the page's markup changes.
export const fillBars = () => $$('[data-pct]').forEach((el) => { el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.pct) || 0))}%`; });
new MutationObserver(fillBars).observe(document.body, { childList: true, subtree: true });
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
};
/** The date and time here (not in UTC, where it can be tomorrow already), for a name: 2026-03-01-18-30-00 */
export const stamp = (d = new Date()) => new Date(d - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 19).replace(/[T:]/g, '-');
export const OS_LABEL = { linux: 'Linux', windows: 'Windows', macos: 'macOS', other: 'Other' };
export const OS_ICON = { linux: 'L', windows: 'W', macos: '⌘', other: '?' };
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const ARCH_LABEL = { aarch64: 'ARM64', x86_64: 'x86-64' };

export const state = { host: null, catalog: null, isos: [], timer: null, history: {} };

export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (btn) { const o = btn.textContent; btn.textContent = 'Copied!'; setTimeout(() => (btn.textContent = o), 1200); }
}

export function sparkline(values, max = 100, w = 120, h = 28) {
  const pts = values.filter((v) => v != null);
  if (pts.length < 2) return `<svg class="spark" width="${w}" height="${h}"></svg>`;
  const step = w / (pts.length - 1);
  const y = (v) => h - 2 - (Math.min(v, max) / max) * (h - 4);
  const d = pts.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><path d="${d} L${w},${h} L0,${h} Z" class="spark-fill"/><path d="${d}" class="spark-line"/></svg>`;
}

/** A strip at the bottom of the page while StackMini doesn't answer: what is shown may be out of date. */
function setConnected(ok) {
  if (ok === !state.offline) return;
  state.offline = !ok;
  $('#conn').classList.toggle('hidden', ok);
  clearInterval(state.reconnect);
  // pages that don't refresh themselves would never notice that it's back
  if (ok) return refreshHost();
  state.reconnect = setInterval(() => { if (!document.hidden) refreshHost(); }, 5000);
  $('#runner-pill').className = 'pill bad';
  $('#runner-pill').textContent = '● No connection';
}

export const REFRESH_TIMEOUT = 20000; // the web app itself gives the runner 8 seconds
/** timeoutMs is for the page's own refreshes: a sleeping Mac doesn't refuse a request, it never answers. */
export async function api(method, url, body, { timeoutMs = 0, anyPage = false } = {}) {
  const visit = state.visit;
  const lost = () => {
    setConnected(false);
    return Object.assign(new Error("Can't reach StackMini. Check your network and that the Mac is awake."), { offline: true });
  };
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', 'x-vmm': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch { throw lost(); }
  setConnected(true);
  if (res.status === 401 && !url.endsWith('/login')) {
    showLogin();
    throw Object.assign(new Error('Please sign in'), { signIn: true });
  }
  const data = await res.json().catch((e) => { if (e.name === 'TimeoutError') throw lost(); return {}; });
  // an encrypted VM is locked: ask for its password, unlock it and try once more
  const locked = res.status === 423 && url.match(/^\/api\/vms\/([a-z0-9]+)(?:\/|$)/);
  if (locked && !url.endsWith('/unlock')) {
    if (await unlockVm(locked[1])) return api(method, url, body);
    throw new Error('The VM is encrypted and still locked');
  }
  // The page that asked for this is gone. Its code stops here, so it can't draw over the new page.
  if (method === 'GET' && !anyPage && visit !== state.visit) return new Promise(() => {});
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/** Password form in a modal. fields: [{ name, label, autocomplete }]. Resolves with the result of onSubmit, or null. */
export function passwordModal(title, intro, fields, submitLabel, onSubmit) {
  return new Promise((resolve) => {
    const m = modal(title, `<form class="stack" id="pw-form">${intro ? `<p class="hint u-m0">${intro}</p>` : ''}
      ${fields.map((f) => `<label>${esc(f.label)}<input type="password" name="${f.name}" autocomplete="${f.autocomplete || 'off'}" required minlength="${f.min || 1}"></label>`).join('')}
      <div class="error" id="pw-err"></div></form>`,
      `<button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="pw-ok">${esc(submitLabel)}</button>`);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let sending = false;
    // however it is closed (a button, a click beside it, another page), whoever waits gets an answer
    const closed = new MutationObserver(() => {
      if (m.root.isConnected) return;
      closed.disconnect();
      if (!sending) finish(null);
    });
    closed.observe($('#modal-root'), { childList: true });
    const go = async (e) => {
      e?.preventDefault();
      const vals = Object.fromEntries(fields.map((f) => [f.name, $(`[name=${f.name}]`, m.root).value]));
      const btn = $('#pw-ok', $('#modal-root'));
      btn.disabled = true;
      sending = true;
      try {
        const r = await onSubmit(vals);
        if (m.root.isConnected) m.close();
        finish(r || true);
      } catch (err) {
        sending = false;
        if (!m.root.isConnected) { toast(err.message, 'err'); finish(null); return; }
        $('#pw-err', m.root).textContent = err.message;
        btn.disabled = false;
      }
    };
    $('#pw-ok', $('#modal-root')).onclick = go;
    $('#pw-form', m.root).onsubmit = go;
    setTimeout(() => $('input', m.root)?.focus(), 30);
  });
}

export async function unlockVm(id) {
  const vm = state.vms?.find((v) => v.id === id) || await fetch(`/api/vms/${id}`).then((r) => r.json()).catch(() => null);
  return passwordModal(`Unlock ${vm?.name || 'VM'}`, 'This VM is encrypted. Enter its password to unlock it. It stays unlocked until you lock it or the runner restarts.',
    [{ name: 'password', label: 'Password', autocomplete: 'current-password' }], 'Unlock',
    (v) => api('POST', `/api/vms/${id}/unlock`, { password: v.password }));
}

export function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3500);
}

export async function act(btn, fn, okMsg) {
  const old = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = 'Working…'; }
  try {
    const r = await fn();
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = old; }
  }
}

/** Keeps Save off until the form shows what is saved now: empty fields would be put over it. */
export function saveAfter(loaded, button) {
  button.disabled = true;
  loaded.then(() => { button.disabled = false; }, () => {}); // the form says why it didn't load
}

// ---------------- auth ----------------
export function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  clearInterval(state.timer);
  // "Sign in with a code" is offered only when it's turned on (the server answers 404 otherwise)
  fetch('/api/device-login').then((r) => $('#code-login').classList.toggle('hidden', !r.ok)).catch(() => {});
}

export async function refreshHost() {
  const host = await api('GET', '/api/host', undefined, { timeoutMs: REFRESH_TIMEOUT, anyPage: true }).catch((e) => (e.offline ? null : { connected: false }));
  if (!host && state.host) return; // the strip says it: nothing is known about the runner now
  state.host = host || { connected: false };
  const pill = $('#runner-pill');
  if (state.host.connected) {
    pill.className = 'pill ok';
    pill.textContent = `● Runner: ${state.host.hostname || 'connected'}`;
  } else {
    pill.className = 'pill bad';
    pill.textContent = '● Runner offline';
  }
}

export function poll(fn, ms = 3000) {
  clearInterval(state.timer);
  state.timer = setInterval(() => { if (!document.hidden && !$('.modal-backdrop')) fn(); }, ms);
}

// ---------------- dialogs ----------------
/** A name for a copy: "Web copy". A long name is cut, because machines' names have at most 64 characters. */
export const nameFor = (name, what) => `${name.slice(0, 63 - what.length).trimEnd()} ${what}`;

export function modal(title, bodyHtml, footHtml) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal" role="dialog" aria-label="${esc(title)}">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="btn ghost small" data-close>✕</button></div>
    <div class="modal-body">${bodyHtml}</div>
    <div class="modal-foot">${footHtml}</div></div></div>`;
  const close = () => { root.innerHTML = ''; };
  $$('[data-close]', root).forEach((b) => (b.onclick = close));
  $('.modal-backdrop', root).addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-backdrop')) close(); });
  return { root: $('.modal', root), close };
}

export function opt(...args) {
  const selected = args.pop();
  return args.map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${l}</option>`).join('');
}

/** For a card that keeps asking and drawing: current() is false once it left the page or was drawn by a later call. */
export function lastCall(box) {
  const turn = (box.dataset.turn = String(Number(box.dataset.turn || 0) + 1));
  return () => box.isConnected && box.dataset.turn === turn;
}
