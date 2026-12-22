// StackMini frontend: plain ES modules, no build step.
import { initMobile } from '/mobile.js';
import { qrSvg } from '/qr.js';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Progress bars carry their width in data-pct: the CSP allows no style="…" attributes, but setting
// element.style from script is fine. Runs whenever the page's markup changes.
const fillBars = () => $$('[data-pct]').forEach((el) => { el.style.width = `${Math.max(0, Math.min(100, Number(el.dataset.pct) || 0))}%`; });
new MutationObserver(fillBars).observe(document.body, { childList: true, subtree: true });
const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
};
const OS_LABEL = { linux: 'Linux', windows: 'Windows', macos: 'macOS', other: 'Other' };
const NO_ADDRESS_TEXT = 'has no network address. A VPN app on the Mac (NordVPN and others) can block the address the Mac hands to VMs: allow local network traffic in it, or pause it; the VM retries within a few minutes. Bridged network avoids this.';
// macOS VMs and Linux VMs with Rosetta share Virtualization.framework's NAT, which a VPN can block
const ADDRESS_UNSEEN_LINUX = "StackMini can't see this VM's address. Open the console: its login screen shows it.";
const ADDRESS_UNSEEN_MACOS = "StackMini can't see this VM's address. In the VM, look in System Settings → Network.";
const ADDRESS_SILENT = "Your router lists this address for the VM, but the VM isn't answering from this Mac. Open the console to check its network.";
const addressUnseenHint = (vm) => vm.status?.ipUnconfirmed ? ADDRESS_SILENT : (vm.os === 'linux' ? ADDRESS_UNSEEN_LINUX : ADDRESS_UNSEEN_MACOS);
const noAddressHint = (vm) => `This ${vm.os === 'linux' ? 'Linux VM (x86 apps, Rosetta)' : 'macOS VM'} ${NO_ADDRESS_TEXT}`;
const OS_ICON = { linux: 'L', windows: 'W', macos: '⌘', other: '?' };
const ARCH_LABEL = { aarch64: 'ARM64', x86_64: 'x86-64' };

const state = { host: null, catalog: null, isos: [], timer: null, history: {} };

async function copyText(text, btn) {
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

function sparkline(values, max = 100, w = 120, h = 28) {
  const pts = values.filter((v) => v != null);
  if (pts.length < 2) return `<svg class="spark" width="${w}" height="${h}"></svg>`;
  const step = w / (pts.length - 1);
  const y = (v) => h - 2 - (Math.min(v, max) / max) * (h - 4);
  const d = pts.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><path d="${d} L${w},${h} L0,${h} Z" class="spark-fill"/><path d="${d}" class="spark-line"/></svg>`;
}

function sshCommand(vm) {
  const user = vm.cloudInit?.username || 'user';
  // bridged VMs and Linux VMs with Rosetta (Virtualization.framework NAT) are reached at their own address
  if (vm.network?.mode === 'bridged' || (vm.engine === 'tart' && vm.os === 'linux')) return vm.status?.ip ? `ssh ${user}@${vm.status.ip}` : null;
  const f = (vm.portForwards || []).find((x) => x.guest === 22 && x.proto === 'tcp');
  if (!f) return null;
  return `ssh -p ${f.host} ${user}@${location.hostname}`;
}

function networkFields(vm) {
  const br = state.host?.network?.bridged || {};
  const isMac = vm.os === 'macos' || vm.engine === 'tart'; // Virtualization.framework's networking
  const ifaces = isMac ? br.tartInterfaces || [] : br.interfaces || [];
  const avail = isMac ? ifaces.length > 0 : !!br.available;
  const mode = vm.network?.mode || 'nat';
  return `<div class="grid2">
      <label>Network<select name="netMode">
        <option value="nat" ${mode === 'nat' ? 'selected' : ''}>NAT: private, reach it with port forwards</option>
        <option value="bridged" ${mode === 'bridged' ? 'selected' : ''} ${avail || mode === 'bridged' ? '' : 'disabled'}>Bridged: own IP on your home network</option>
        ${isMac ? '' : `<option value="internal" ${mode === 'internal' ? 'selected' : ''}>Internal network: only VMs on the same network</option>
        <option value="none" ${mode === 'none' ? 'selected' : ''}>Not connected (no network card)</option>`}
      </select></label>
      <label class="net-iface">LAN interface<select name="netIface">${ifaces.map((i) => `<option ${vm.network?.iface === i ? 'selected' : ''}>${esc(i)}</option>`).join('') || '<option value="">none</option>'}</select></label>
      <label class="net-name" title="VMs with the same internal network name can reach each other, and nothing else">Internal network name<input name="netName" value="${esc(vm.network?.name || 'intnet')}" maxlength="32" autocomplete="off"></label>
    </div>
    <div class="hint net-name">Like VirtualBox's internal network: no internet and no DHCP. Give each VM a fixed address, e.g. 10.10.0.1/24 and 10.10.0.2/24.</div>
    ${!avail ? `<div class="hint">Bridged networking isn't set up on this host yet: ${esc(br.hint || 'not available')}.</div>` : ''}`;
}

/** The network settings in a form, as the API wants them. */
function readNetwork(root) {
  const mode = $('[name=netMode]', root)?.value || 'nat';
  return { mode, iface: mode === 'bridged' ? $('[name=netIface]', root)?.value || null : null, ...(mode === 'internal' ? { name: $('[name=netName]', root)?.value.trim() || 'intnet' } : {}) };
}

// ---------------- 📁 folder / file picker (browses the host through the runner) ----------------
/**
 * Pick a folder (mode 'dir') or file (mode 'file') on the host. Resolves with the path, or null.
 * extra: { label, value } adds a button that resolves with `value` (e.g. "Default folder").
 */
function pickPath({ start = '', mode = 'dir', ext = '', title = '', extra = null } = {}) {
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'modal-backdrop picker-backdrop';
    root.innerHTML = `<div class="modal picker" role="dialog" aria-label="${esc(title || (mode === 'file' ? 'Choose a file' : 'Choose a folder'))}">
      <div class="modal-head"><h2>${esc(title || (mode === 'file' ? 'Choose a file' : 'Choose a folder'))}</h2><button class="btn ghost small" data-pk="cancel">✕</button></div>
      <div class="modal-body stack u-gap10">
        <div class="btn-row u-nowrap-flex"><button class="btn small" data-pk="up" title="Up one folder">⬆</button>
          <input class="mono pk-path" autocomplete="off" spellcheck="false" aria-label="Path"><button class="btn small" data-pk="go">Go</button></div>
        <div class="picker-main"><div class="picker-roots"></div><div class="picker-list" tabindex="0"></div></div>
        <div class="error pk-err"></div>
      </div>
      <div class="modal-foot u-wrap">
        <button class="btn small" data-pk="mkdir">New folder</button>
        <label class="check u-mr-auto"><input type="checkbox" class="pk-hidden"> Show hidden</label>
        ${extra ? `<button class="btn" data-pk="extra">${esc(extra.label)}</button>` : ''}
        <button class="btn ghost" data-pk="cancel">Cancel</button>
        <button class="btn primary" data-pk="ok">${mode === 'file' ? 'Choose file' : 'Choose this folder'}</button>
      </div></div>`;
    document.body.append(root);
    const q = (sel) => root.querySelector(sel);
    let cur = null;
    let chosenFile = null;
    const done = (v) => { root.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', onKey, true);
    const okBtn = q('[data-pk=ok]');
    const syncOk = () => { okBtn.disabled = mode === 'file' ? !chosenFile : !cur; };
    const load = async (p) => {
      q('.pk-err').textContent = '';
      const params = new URLSearchParams({ path: p || '', files: mode === 'file' ? '1' : '0', hidden: q('.pk-hidden').checked ? '1' : '0', ...(ext ? { ext } : {}) });
      let r;
      try { r = await api('GET', `/api/fs/list?${params}`); } catch (e) { q('.pk-err').textContent = e.message; return; }
      cur = r;
      chosenFile = null;
      q('.pk-path').value = r.path;
      q('[data-pk=up]').disabled = !r.parent;
      q('[data-pk=mkdir]').disabled = !r.writable;
      q('.picker-roots').innerHTML = r.roots.map((x) => `<button type="button" class="pk-root ${r.path === x.path || r.path.startsWith(x.path + '/') && x.path !== '/' ? 'on' : ''}" data-path="${esc(x.path)}" title="${esc(x.path)}">${x.drive ? '💽' : x.path === '/' ? '🖥' : '🏠'} ${esc(x.name)}</button>`).join('');
      const rows = r.dirs.map((d) => `<button type="button" class="pk-row" data-dir="${esc(d)}">📁 ${esc(d)}</button>`)
        .concat((r.files || []).map((f) => `<button type="button" class="pk-row pk-file" data-file="${esc(f.name)}">📄 ${esc(f.name)}<span class="hint">${f.size != null ? fmtBytes(f.size) : ''}</span></button>`));
      q('.picker-list').innerHTML = rows.join('') || `<div class="hint u-p10">${mode === 'file' ? 'No folders or matching files here.' : 'No folders inside this one.'}</div>`
        + (r.missing ? `<div class="hint u-p10">${esc(r.missing)} doesn't exist yet. ${mode === 'dir' ? 'Choosing it creates it when it\u2019s used, or make it with New folder.' : ''}</div>` : '')
        + (r.truncated ? '<div class="hint u-p10">Only the first 2000 entries are shown.</div>' : '');
      syncOk();
    };
    q('.picker-roots').addEventListener('click', (e) => { const b = e.target.closest('[data-path]'); if (b) load(b.dataset.path); });
    q('.picker-list').addEventListener('click', (e) => {
      const d = e.target.closest('[data-dir]');
      if (d) return load(`${cur.path.replace(/\/$/, '')}/${d.dataset.dir}`);
      const f = e.target.closest('[data-file]');
      if (f) {
        root.querySelectorAll('.pk-file.on').forEach((x) => x.classList.remove('on'));
        f.classList.add('on');
        chosenFile = `${cur.path.replace(/\/$/, '')}/${f.dataset.file}`;
        syncOk();
      }
    });
    q('.picker-list').addEventListener('dblclick', (e) => { if (e.target.closest('[data-file]') && chosenFile) done(chosenFile); });
    root.querySelectorAll('[data-pk=cancel]').forEach((b) => b.addEventListener('click', () => done(null)));
    root.addEventListener('mousedown', (e) => { if (e.target === root) done(null); });
    q('[data-pk=up]').addEventListener('click', () => cur?.parent && load(cur.parent));
    q('[data-pk=go]').addEventListener('click', () => load(q('.pk-path').value));
    q('.pk-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); load(q('.pk-path').value); } });
    q('.pk-hidden').addEventListener('change', () => load(cur?.path || start));
    if (extra) q('[data-pk=extra]').addEventListener('click', () => done(extra.value));
    q('[data-pk=mkdir]').addEventListener('click', async () => {
      const name = prompt(`New folder in ${cur.path}:`, 'New Folder');
      if (!name) return;
      try {
        const r = await api('POST', '/api/fs/mkdir', { parent: cur.path, name });
        await load(r.path);
      } catch (e) { q('.pk-err').textContent = e.message; }
    });
    okBtn.addEventListener('click', () => done(mode === 'file' ? chosenFile : cur?.missing || cur?.path));
    load(start);
  });
}

// Every <input data-browse="dir|file"> gets a 📁 button next to it that opens the picker.
function enhanceBrowseInputs(scope = document) {
  scope.querySelectorAll('input[data-browse]:not([data-browse-ready])').forEach((input) => {
    input.dataset.browseReady = '1';
    const wrap = document.createElement('span');
    wrap.className = 'browse-wrap';
    input.replaceWith(wrap);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn browse-btn';
    btn.title = input.dataset.browse === 'file' ? 'Choose a file on the Mac' : 'Choose a folder on the Mac';
    btn.textContent = '📁 Browse';
    btn.disabled = input.disabled;
    wrap.append(input, btn);
    btn.addEventListener('click', async () => {
      const v = await pickPath({ start: input.value.trim() || input.dataset.browseStart || '', mode: input.dataset.browse, ext: input.dataset.browseExt || '', title: input.dataset.browseTitle || '' });
      if (v == null) return;
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.focus();
    });
  });
}
new MutationObserver(() => enhanceBrowseInputs()).observe(document.documentElement, { childList: true, subtree: true });

/** Optional folder for a new VM's files. */
function locationField() {
  const def = state.host?.storage?.vmsDir || '';
  return `<label>Store in folder (optional)<input name="location" placeholder="${esc(def || '/Volumes/External/VMs')}" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-start="${esc(def)}" data-browse-title="Store the VM in this folder">
    <span class="hint">Leave empty to use the default VM folder${def ? ` (<code>${esc(def)}</code>)` : ''}. Set the default in Settings. A folder on an external drive works too.</span></label>`;
}

function setupNetworkToggle(root) {
  const sel = $('[name=netMode]', root);
  if (!sel) return;
  const update = () => {
    const bridged = sel.value === 'bridged';
    const nat = sel.value === 'nat';
    $$('.net-iface', root).forEach((el) => el.classList.toggle('hidden', !bridged));
    $$('.net-name', root).forEach((el) => el.classList.toggle('hidden', sel.value !== 'internal'));
    $$('#pf-section', root).forEach((el) => el.classList.toggle('hidden', !nat));
    $$('.ssh-port-field', root).forEach((el) => el.classList.toggle('hidden', !nat));
  };
  sel.addEventListener('change', update);
  update();
}

function setupGithubImport(root) {
  const btn = $('#gh-import', root);
  if (!btn) return;
  btn.onclick = async () => {
    const user = $('[name=ghUser]', root).value.trim();
    if (!user) return;
    $('#gh-msg', root).textContent = 'Fetching…';
    try {
      const { keys } = await api('GET', `/api/github-keys/${encodeURIComponent(user)}`);
      const ta = $('[name=sshKeys]', root);
      const existing = new Set(ta.value.split('\n').map((x) => x.trim()).filter(Boolean));
      keys.forEach((k) => existing.add(k));
      ta.value = [...existing].join('\n');
      $('#gh-msg', root).textContent = `Added ${keys.length} key${keys.length === 1 ? '' : 's'} from @${user}`;
    } catch (e) {
      $('#gh-msg', root).textContent = e.message;
    }
  };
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

const REFRESH_TIMEOUT = 20000; // the web app itself gives the runner 8 seconds
/** timeoutMs is for the page's own refreshes: a sleeping Mac doesn't refuse a request, it never answers. */
async function api(method, url, body, { timeoutMs = 0, anyPage = false } = {}) {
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
    throw new Error('Please sign in');
  }
  const data = await res.json().catch((e) => { if (e.name === 'TimeoutError') throw lost(); return {}; });
  // an encrypted VM is locked: ask for its password, unlock it and try once more
  const locked = res.status === 423 && url.match(/^\/api\/vms\/([a-z0-9]+)\//);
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
function passwordModal(title, intro, fields, submitLabel, onSubmit) {
  return new Promise((resolve) => {
    const m = modal(title, `<form class="stack" id="pw-form">${intro ? `<p class="hint u-m0">${intro}</p>` : ''}
      ${fields.map((f) => `<label>${esc(f.label)}<input type="password" name="${f.name}" autocomplete="${f.autocomplete || 'off'}" required minlength="${f.min || 1}"></label>`).join('')}
      <div class="error" id="pw-err"></div></form>`,
      `<button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="pw-ok">${esc(submitLabel)}</button>`);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    $$('[data-close]', $('#modal-root')).forEach((b) => b.addEventListener('click', () => finish(null)));
    const go = async (e) => {
      e?.preventDefault();
      const vals = Object.fromEntries(fields.map((f) => [f.name, $(`[name=${f.name}]`, m.root).value]));
      const btn = $('#pw-ok', $('#modal-root'));
      btn.disabled = true;
      try {
        const r = await onSubmit(vals);
        m.close();
        finish(r || true);
      } catch (err) {
        $('#pw-err', m.root).textContent = err.message;
        btn.disabled = false;
      }
    };
    $('#pw-ok', $('#modal-root')).onclick = go;
    $('#pw-form', m.root).onsubmit = go;
    setTimeout(() => $('input', m.root)?.focus(), 30);
  });
}

async function unlockVm(id) {
  const vm = state.vms?.find((v) => v.id === id) || await fetch(`/api/vms/${id}`).then((r) => r.json()).catch(() => null);
  return passwordModal(`Unlock ${vm?.name || 'VM'}`, 'This VM is encrypted. Enter its password to unlock it. It stays unlocked until you lock it or the runner restarts.',
    [{ name: 'password', label: 'Password', autocomplete: 'current-password' }], 'Unlock',
    (v) => api('POST', `/api/vms/${id}/unlock`, { password: v.password }));
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3500);
}

async function act(btn, fn, okMsg) {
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

// ---------------- auth ----------------
function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  clearInterval(state.timer);
  // "Sign in with a code" is offered only when it's turned on (the server answers 404 otherwise)
  fetch('/api/device-login').then((r) => $('#code-login').classList.toggle('hidden', !r.ok)).catch(() => {});
}

// ---------------- sign in with a code (the new device) ----------------
const codeLogin = { run: 0 };
function showCodeForm(on) {
  $('#login-form').classList.toggle('hidden', on);
  $('#code-panel').classList.toggle('hidden', !on);
  if (!on) codeLogin.run++;
}
$('#code-login').addEventListener('click', async () => {
  $('#login-error').textContent = '';
  let r;
  try {
    r = await api('POST', '/api/device-login/start', {});
  } catch (err) {
    $('#login-error').textContent = err.message;
    return;
  }
  showCodeForm(true);
  const run = ++codeLogin.run;
  $('#device-code').textContent = r.code;
  const until = Date.now() + r.expiresIn * 1000;
  const waiting = () => {
    const m = Math.max(0, Math.round((until - Date.now()) / 60000));
    $('#code-status').textContent = `Waiting for approval… The code works for ${m || 'less than 1'} more minute${m === 1 ? '' : 's'}.`;
  };
  waiting();
  while (codeLogin.run === run) {
    const p = await api('POST', '/api/device-login/poll', { poll: r.poll }).catch(() => ({ state: 'error' }));
    if (codeLogin.run !== run) return;
    if (p.state === 'approved') {
      showCodeForm(false);
      return boot();
    }
    if (p.state === 'denied' || p.state === 'expired') {
      $('#code-status').textContent = p.state === 'denied' ? 'The sign-in was denied.' : 'The code expired. Ask for a new one.';
      $('#device-code').textContent = '';
      return;
    }
    if (p.state === 'error') await new Promise((ok) => setTimeout(ok, 3000));
    waiting();
  }
});
$('#code-cancel').addEventListener('click', () => showCodeForm(false));

// ---------------- sign in another device (the signed-in side, in Settings) ----------------
function deviceLoginCard() {
  return `<div class="card stack u-mb16" id="device-login-card">
    <h2 class="u-h2">Sign in another device</h2>
    <label class="check"><input type="checkbox" name="device-login"> Allow sign-in with a code</label>
    <div class="hint">When this is on, the sign-in page offers <b>Sign in with a code</b>. Enter the code it shows here, check which device asks, and approve it. Codes last 5 minutes and work once. Only approve a device you're holding yourself.</div>
    <form class="btn-row u-nowrap-flex" id="device-code-form">
      <input name="code" placeholder="ABCD-EFGH" maxlength="9" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Code from the other device">
      <button class="btn small primary">Look up</button>
    </form>
    <div id="device-request"></div>
  </div>`;
}

function bindDeviceLogin(v) {
  const card = $('#device-login-card', v);
  if (!card) return;
  const box = $('[name=device-login]', card);
  const form = $('#device-code-form', card);
  const sync = (on) => {
    box.checked = on;
    form.classList.toggle('hidden', !on);
  };
  api('GET', '/api/settings').then((st) => sync(!!st.deviceLogin)).catch(() => {});
  box.onchange = async () => {
    const r = await act(null, () => api('PUT', '/api/settings', { deviceLogin: box.checked }), box.checked ? 'Sign-in with a code is on' : 'Sign-in with a code is off');
    sync(r ? !!r.deviceLogin : !box.checked);
  };
  const out = $('#device-request', card);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const code = form.code.value.trim();
    const r = await act($('button', form), () => api('POST', '/api/device-login/lookup', { code }));
    if (!r) return;
    out.innerHTML = `<div class="info stack u-gap8">
      <div><b>${esc(r.device)}</b> at <span class="mono">${esc(r.ip)}</span> wants to sign in as you.</div>
      <div class="hint">Asked at ${esc(new Date(r.createdAt).toLocaleTimeString())}. Approve only if this is your device.</div>
      <div class="row u-gap8"><button class="btn small primary" data-decide="1">Approve</button><button class="btn small danger" data-decide="0">Deny</button></div></div>`;
    $$('[data-decide]', out).forEach((b) => (b.onclick = async () => {
      const yes = b.dataset.decide === '1';
      const d = await act(b, () => api('POST', '/api/device-login/approve', { code, approve: yes }), yes ? 'Device signed in' : 'Sign-in denied');
      if (d !== undefined) {
        out.textContent = '';
        form.code.value = '';
      }
    }));
  };
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#login-error').textContent = '';
  try {
    await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') });
    boot();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
$('#logout').addEventListener('click', async () => {
  await api('POST', '/api/logout').catch(() => {});
  showLogin();
});

async function boot() {
  try {
    await api('GET', '/api/me', undefined, { anyPage: true });
  } catch {
    return showLogin();
  }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  state.catalog = await api('GET', '/api/catalog', undefined, { anyPage: true });
  await refreshHost();
  route();
  state.mobile ||= initMobile({ refresh: async () => { await refreshHost(); route(); } });
}

async function refreshHost() {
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

// ---------------- router ----------------
window.addEventListener('hashchange', route);
window.addEventListener('offline', () => { if (state.host) refreshHost(); }); // ask at once instead of at the next refresh
function route() {
  state.visit = (state.visit || 0) + 1;
  clearInterval(state.timer);
  $('#modal-root').innerHTML = '';
  const h = location.hash.replace(/^#/, '') || '/';
  const [, page, arg] = h.split('/');
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === (page === 'vm' ? 'machines' : page || 'machines')));
  if (!page) return viewMachines();
  if (page === 'settings') return viewSettings();
  if (page === 'vm' && arg) return viewVm(arg);
  if (page === 'isos') return viewIsos();
  if (page === 'host') return viewHost();
  if (page === 'sandbox') return viewSandbox();
  viewMachines();
}
/** The VMs' own status shows the runner going away or coming back before the pill does. */
function checkRunner(vms) {
  if (vms.some((vm) => vm.status?.error) === !!state.host?.connected) refreshHost();
}
function poll(fn, ms = 3000) {
  clearInterval(state.timer);
  state.timer = setInterval(() => { if (!document.hidden && !$('.modal-backdrop')) fn(); }, ms);
}

// ---------------- machines ----------------
function statusOf(vm) {
  const s = vm.status || {};
  if (s.pending) {
    const p = s.pending;
    if (p.stage === 'error') return { cls: 'error', label: 'Setup failed' };
    if (p.stage === 'downloading') return { cls: 'installing', label: p.total ? `Downloading ${Math.floor((p.received / p.total) * 100)}%` : 'Downloading image' };
    if (p.stage === 'cloning') return { cls: 'installing', label: 'Cloning' };
    if (p.stage === 'restoring') return { cls: 'installing', label: 'Restoring backup' };
    if (p.stage === 'importing') return { cls: 'installing', label: 'Importing appliance' };
    if (p.stage === 'moving') return { cls: 'installing', label: 'Moving to new folder' };
    if (p.stage === 'migrating') return { cls: 'installing', label: 'Arriving from another Mac' };
    return { cls: 'installing', label: 'Preparing disk' };
  }
  if (s.error) return { cls: 'error', label: 'Runner offline' };
  if (s.install === 'creating') return { cls: 'installing', label: 'Installing macOS' };
  if (s.install === 'error') return { cls: 'error', label: 'Install failed' };
  if (vm.template) return { cls: 'template', label: 'Template' };
  if (s.running && vm.migration?.state === 'running') return { cls: 'installing', label: `Migrating${s.migration?.pct ? ` ${s.migration.pct}%` : ''}` };
  if (s.running && s.paused) return { cls: 'paused', label: 'Paused' };
  if (s.running) return { cls: 'running', label: 'Running' };
  if (s.suspended) return { cls: 'suspended', label: 'Suspended' };
  return { cls: 'stopped', label: 'Stopped' };
}

function vmActions(vm, { full = false } = {}) {
  const s = vm.status || {};
  const busy = s.install === 'creating' || s.install === 'error' || s.error || s.pending;
  const qemu = vm.engine === 'qemu';
  if (s.running) {
    return `<button class="btn small primary" data-act="console">Console</button>
      ${qemu ? (s.paused ? '<button class="btn small primary" data-act="resume" title="Carry on where it was">▶ Resume</button>'
        : '<button class="btn small" data-act="pause" title="Freeze the VM in memory">⏸ Pause</button>') : ''}
      ${qemu && full ? '<button class="btn small" data-act="suspend" title="Save the VM\'s memory to disk and stop it; Start carries on where it was">Suspend</button>' : ''}
      <button class="btn small" data-act="stop" title="Send ACPI shutdown">Shut down</button>
      <button class="btn small danger" data-act="kill" title="Pull the plug">Force off</button>`;
  }
  if (s.suspended) {
    return `<button class="btn small primary" data-act="start" ${busy ? 'disabled' : ''} title="Load the saved state and carry on">▶ Resume</button>
      ${full ? '<button class="btn small danger" data-act="discard" title="Throw away the saved memory; the next start boots fresh">Discard saved state</button>' : ''}`;
  }
  return `<button class="btn small primary" data-act="start" ${busy ? 'disabled' : ''}>Start</button>`;
}

function bindVmActions(root, vm, after) {
  $$('[data-act]', root).forEach((b) => b.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const a = b.dataset.act;
    if (a === 'console') return openConsole(vm.id);
    if (a === 'kill' && !confirm(`Force off "${vm.name}"? Unsaved data in the VM will be lost.`)) return;
    if (a === 'reset' && !confirm(`Hard-reset "${vm.name}"?`)) return;
    if (a === 'discard') {
      if (!confirm(`Discard the saved state of "${vm.name}"?\n\nWhatever was open in the VM is lost, like pulling the plug. The next start boots it fresh.`)) return;
      await act(b, () => api('DELETE', `/api/vms/${vm.id}/suspend`), 'Saved state discarded');
      return after();
    }
    const msg = { start: vm.status?.suspended ? 'Resuming…' : 'Starting…', stop: 'Shutdown signal sent', kill: 'Powered off', reset: 'Reset',
      pause: 'Paused', resume: 'Resumed', suspend: 'Suspended: Start carries on where it was' }[a];
    if (a === 'suspend') b.textContent = 'Saving…';
    const r = await act(b, () => api('POST', `/api/vms/${vm.id}/${a}`), msg);
    if (r?.start?.warning) toast(r.start.warning, 'err');
    if (r && a === 'start') setTimeout(() => openConsole(vm.id), 600);
    after();
  }));
}

function userTags(vm) {
  if (!(vm.tags || []).length) return '';
  return `<div class="user-tags">${vm.tags.map((t) => `<a href="#" class="tag user-tag" data-tagfilter="${esc(t)}" title="Show only “${esc(t)}”">${esc(t)}</a>`).join('')}</div>`;
}

/** Dashboard filter: every search word must appear somewhere; every selected tag must be on the VM. */
function matchesFilter(vm) {
  const tags = (vm.tags || []).map((t) => t.toLowerCase());
  if ((state.vmTags || []).some((t) => !tags.includes(t.toLowerCase()))) return false;
  const words = (state.vmSearch || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [vm.name, vm.notes, ...(vm.tags || []), OS_LABEL[vm.os], vm.os, vm.arch, vm.status?.ip, vm.iso, statusOf(vm).label, vm.template ? 'template' : '']
    .filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Waits (up to 20 minutes) for the VirtIO drivers ISO to finish downloading into the library. */
async function waitForVirtioDrivers() {
  toast('Downloading the VirtIO drivers Windows Setup needs for its network. The VM starts when they are ready.');
  const until = Date.now() + 20 * 60 * 1000;
  while (Date.now() < until) {
    const lib = await api('GET', '/api/isos', undefined, { anyPage: true }).catch(() => null);
    if (lib?.isos?.some((i) => /^virtio-win.*\.iso$/i.test(i.name))) return true;
    const d = lib?.downloads?.filter((x) => /^virtio-win/i.test(x.name)).pop();
    if (d && d.state !== 'downloading') break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  toast('The VirtIO drivers didn\'t download, so Windows Setup will have no network. Download "VirtIO drivers for Windows" in the Image library and restart the VM before installing.', 'err');
  return false;
}

function openConsole(id) {
  const url = `/console.html?id=${encodeURIComponent(id)}`;
  // Added to the iPhone home screen, a new window would open in Safari: stay in the app instead
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  if (standalone) location.href = url;
  else window.open(url, `console-${id}`);
}

async function viewMachines() {
  const v = $('#view');
  v.innerHTML = `
    <div class="page-head">
      <div><h1>Machines</h1><div class="sub">Create, start and connect to your virtual machines.</div></div>
      <div class="btn-row"><button class="btn" id="quick-vm" title="Ready-to-SSH Linux in about a minute">⚡ Quick create</button>
      <button class="btn" id="import-ova" title="Import a VirtualBox or VMware appliance (.ova)">Import appliance…</button>
      <button class="btn primary" id="new-vm">+ New machine</button></div>
    </div>
    <div id="host-strip" class="host-strip"></div>
    <div class="vm-filter"><input type="search" id="vm-search" placeholder="Search name, notes, tags, IP…" value="${esc(state.vmSearch || '')}" aria-label="Search machines">
      <div id="tag-chips" class="tag-chips"></div></div>
    <div id="vm-list"><div class="hint">Loading…</div></div>`;
  $('#vm-search').oninput = (e) => { state.vmSearch = e.target.value; render(); };
  $('#new-vm').onclick = () => newVmModal();
  $('#import-ova').onclick = () => importApplianceModal();
  $('#quick-vm').onclick = () => quickCreateModal();
  const render = async () => {
    let vms;
    let allVms;
    try { vms = allVms = await api('GET', '/api/vms', undefined, { timeoutMs: REFRESH_TIMEOUT }); } catch (e) {
      const box = $('#vm-list');
      // the machines already on the page stay while the connection is gone
      if (box && !(e.offline && $('.vm-card', box))) box.innerHTML = `<div class="error">${esc(e.message)}</div>`;
      return;
    }
    const list = $('#vm-list');
    if (!list) return;
    checkRunner(allVms);
    drawTagChips(allVms);
    const filtered = vms.filter(matchesFilter);
    const hiding = filtered.length !== vms.length;
    let templates = filtered.filter((v) => v.template);
    vms = filtered.filter((v) => !v.template);
    if (hiding && !vms.length && !templates.length) {
      list.innerHTML = `<div class="card empty u-p30"><p class="u-m0">No machines match. <a href="#" id="clear-filter">Clear the search</a></p></div>`;
      $('#clear-filter').onclick = (e) => { e.preventDefault(); clearFilter(); };
      return;
    }
    if (!vms.length && !templates.length) {
      list.innerHTML = `<div class="card empty"><h2>No machines yet</h2>
        <p>Spin up a ready-to-SSH Linux server in about a minute, or install any OS from an ISO.</p>
        <div class="btn-row u-center"><button class="btn primary" id="empty-quick">⚡ Quick create Linux</button>
        <button class="btn" id="empty-new">Install from ISO</button></div></div>`;
      $('#empty-new').onclick = () => newVmModal();
      $('#empty-quick').onclick = () => quickCreateModal();
      return;
    }
    list.innerHTML = (vms.length ? '' : `<div class="card empty u-p30"><p class="u-m0">${hiding ? 'No machines match.' : 'No machines yet. Deploy one from a template below.'}</p></div>`) + `<div class="vm-grid">${vms.map((vm) => {
      const st = statusOf(vm);
      const live = vm.status?.running && vm.engine === 'qemu';
      const ssh = vm.status?.running && sshCommand(vm);
      return `<div class="card vm-card" data-id="${vm.id}">
        ${live ? `<a class="thumb" href="#" data-act="console" title="Open console"><img alt="" data-shot="${vm.id}" ${state.shots?.[vm.id] ? `src="${state.shots[vm.id]}" class="loaded"` : ''}></a>` : ''}
        <div class="vm-top">
          <div class="os-badge os-${vm.os}">${OS_ICON[vm.os] || '?'}</div>
          <div class="u-minw0"><div class="vm-name"><a href="#/vm/${vm.id}" class="u-inherit">${esc(vm.name)}</a></div>
          <div class="vm-meta">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch] || vm.arch}${vm.iso && vm.bootFromCd ? ' · boots from ISO' : ''}</div></div>
          <span class="status ${st.cls}"><span class="dot"></span>${st.label}</span>
        </div>
        <div class="specs"><span><b>${vm.cpus}</b> vCPU</span><span><b>${(vm.memoryMB / 1024).toFixed(vm.memoryMB % 1024 ? 1 : 0)}</b> GB RAM</span><span><b>${vm.diskGB}</b> GB disk</span>${vm.autostart ? '<span class="tag">autostart</span>' : ''}${vm.network?.mode === 'bridged' ? `<span class="tag accent">${vm.status?.ip ? esc(vm.status.ip) : 'bridged'}</span>` : ''}${vm.status?.noAddress ? `<span class="tag warn-tag" title="${esc(noAddressHint(vm))}">no network</span>` : ''}${vm.baseTemplate ? '<span class="tag">linked</span>' : ''}${(vm.disks || []).length ? `<span class="tag">+${vm.disks.length} disk${vm.disks.length > 1 ? 's' : ''}</span>` : ''}${vm.status?.backup ? `<span class="tag warn-tag">backing up ${Math.round(vm.status.backup.progress)}%</span>` : ''}${vm.lastBackup && !vm.lastBackup.ok ? '<span class="tag err-tag" title="Last backup failed">backup failed</span>' : ''}</div>
        ${userTags(vm)}
        ${vm.notes ? `<div class="vm-notes" title="${esc(vm.notes)}">${esc(vm.notes.split('\n')[0])}</div>` : ''}
        ${vm.status?.pending?.stage === 'error' ? `<div class="error">${esc(vm.status.pending.error)}</div>` : ''}
        ${vm.status?.startError ? `<div class="error">Couldn't start: ${esc(vm.status.startError)}</div>` : ''}
        ${vm.status?.pending?.stage === 'downloading' && vm.status.pending.total ? `<div class="progress"><div data-pct="${(vm.status.pending.received / vm.status.pending.total) * 100}"></div></div>` : ''}
        ${vm.status?.running ? `<div class="live-stats" data-stats="${vm.id}"></div>` : ''}
        ${ssh ? `<div class="ssh-line"><code>${esc(ssh)}</code><button class="btn small ghost" data-copy="${esc(ssh)}">Copy</button></div>` : ''}
        <div class="btn-row">${vmActions(vm)}<a class="btn small ghost u-ml-auto" href="#/vm/${vm.id}">Details</a></div>
      </div>`;
    }).join('')}</div>` + (templates.length ? `<div class="section"><h2>Templates</h2><div class="vm-grid">${templates.map((t) => `
      <div class="card vm-card tpl-card" data-tpl="${t.id}">
        <div class="vm-top"><div class="os-badge os-${t.os}">${OS_ICON[t.os] || '?'}</div>
          <div class="u-minw0"><div class="vm-name"><a href="#/vm/${t.id}" class="u-inherit">${esc(t.name)}</a></div>
          <div class="vm-meta">${OS_LABEL[t.os]} · ${ARCH_LABEL[t.arch] || t.arch}${t.cloudInit ? ' · cloud-init' : ''}</div></div>
          <span class="status template"><span class="dot"></span>Template</span></div>
        <div class="specs"><span><b>${t.cpus}</b> vCPU</span><span><b>${(t.memoryMB / 1024).toFixed(t.memoryMB % 1024 ? 1 : 0)}</b> GB RAM</span><span><b>${t.diskGB}</b> GB disk</span>
          <span class="tag">${allVms.filter((v) => v.baseTemplate === t.id).length} linked</span></div>
        ${userTags(t)}
        <div class="btn-row"><button class="btn small primary" data-deploy="${t.id}">Deploy</button><a class="btn small ghost u-ml-auto" href="#/vm/${t.id}">Details</a></div>
      </div>`).join('')}</div></div>` : '');
    vms.forEach((vm) => bindVmActions($(`[data-id="${vm.id}"]`, list), vm, render));
    $$('[data-deploy]', list).forEach((b) => (b.onclick = () => deployModal(templates.find((t) => t.id === b.dataset.deploy))));
    $$('[data-copy]', list).forEach((b) => (b.onclick = () => copyText(b.dataset.copy, b)));
    $$('[data-tagfilter]', list).forEach((b) => (b.onclick = (e) => { e.preventDefault(); toggleTag(b.dataset.tagfilter); }));
    refreshShots();
    drawStats(vms);
  };
  const clearFilter = () => {
    state.vmSearch = '';
    state.vmTags = [];
    $('#vm-search').value = '';
    render();
  };
  const toggleTag = (t) => {
    const on = (state.vmTags ||= []);
    state.vmTags = on.some((x) => x.toLowerCase() === t.toLowerCase()) ? on.filter((x) => x.toLowerCase() !== t.toLowerCase()) : [...on, t];
    render();
  };
  const drawTagChips = (all) => {
    const box = $('#tag-chips');
    if (!box) return;
    const counts = new Map();
    for (const vm of all) for (const t of vm.tags || []) {
      const k = t.toLowerCase();
      counts.set(k, { name: counts.get(k)?.name || t, n: (counts.get(k)?.n || 0) + 1 });
    }
    const on = (state.vmTags || []).map((x) => x.toLowerCase());
    const chips = [...counts.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
    box.innerHTML = chips.map(([k, c]) => `<button type="button" class="tag-chip ${on.includes(k) ? 'on' : ''}" data-chip="${esc(c.name)}" aria-pressed="${on.includes(k)}">${esc(c.name)} <span>${c.n}</span></button>`).join('')
      + (on.length || state.vmSearch ? '<button type="button" class="btn small ghost" id="chip-clear">Clear</button>' : '');
    $$('[data-chip]', box).forEach((b) => (b.onclick = () => toggleTag(b.dataset.chip)));
    if ($('#chip-clear')) $('#chip-clear').onclick = clearFilter;
  };
  const refreshShots = () => $$('img[data-shot]').forEach((img) => {
    const next = new Image();
    next.onload = () => { img.src = next.src; img.classList.add('loaded'); (state.shots ||= {})[img.dataset.shot] = next.src; };
    next.src = `/api/vms/${img.dataset.shot}/screenshot?t=${Date.now()}`;
  });
  // RAM on a card: what the VM's own OS says it uses. Without a guest agent only the Mac's figure
  // for the QEMU process is left. macOS can count the VM's memory twice in it (see the runner's
  // guestmem.js), so it's an upper limit. More than twice the VM's size is not double counting.
  const ramStat = (v, allocMB) => {
    const gb = (mb) => (mb / 1024).toFixed(1);
    const size = `${+(allocMB / 1024).toFixed(1)} GB`;
    const tooBig = v.rssMB > allocMB * 2 + 2048
      ? `<span class="tag warn-tag" title="The program running this VM holds much more memory than the VM's size explains. Shutting the VM down and starting it again frees it.">Host: ${gb(v.rssMB)} GB</span>` : '';
    if (v.guestMemoryMB != null) return `<span title="Reported by the VM's own system">RAM <b>${gb(v.guestMemoryMB)}</b> of ${size}</span>${tooBig}`;
    if (!v.rssMB) return `<span>RAM <b>–</b> of ${size}</span>`;
    return `<span title="Measured from outside the VM, so it can read high. Install the guest agent in the VM to see what it really uses.">RAM <b>up to ${gb(Math.min(v.rssMB, allocMB))}</b> of ${size}</span>${tooBig}`;
  };
  let lastVms = [];
  const drawStats = (vms) => {
    if (vms) lastVms = vms;
    const s = state.lastStats;
    if (!s) return;
    const strip = $('#host-strip');
    if (strip && s.host) {
      const h = s.host;
      const memUsed = h.usedMemoryMB ?? h.memoryMB - h.freeMemoryMB;
      const running = lastVms.filter((v) => v.status?.running).length;
      strip.innerHTML = `<div class="stat"><span>Host CPU</span><b>${h.cpuPct ?? '–'}%</b>${sparkline(state.history.host || [])}</div>
        <div class="stat"><span>Memory used${h.memoryPressure && h.memoryPressure !== 'normal' ? ` <span class="tag warn-tag">${h.memoryPressure === 'critical' ? 'pressure high' : 'pressure rising'}</span>` : ''}</span><b>${(memUsed / 1024).toFixed(1)} / ${(h.memoryMB / 1024).toFixed(0)} GB</b>${h.cachedMemoryMB != null ? `<span class="hint">+ ${(h.cachedMemoryMB / 1024).toFixed(1)} GB cached files (given back when needed)</span>` : ''}</div>
        <div class="stat"><span>Load</span><b>${h.load.join(' · ')}</b></div>
        <div class="stat"><span>Running VMs</span><b>${running} / ${lastVms.length}</b></div>`;
    }
    for (const vm of lastVms) {
      const el = $(`[data-stats="${vm.id}"]`);
      const v = s.vms?.[vm.id];
      if (!el || !v) continue;
      const pct = v.cpuPct == null ? null : Math.round(v.cpuPct / vm.cpus);
      el.innerHTML = vm.engine === 'qemu'
        ? `<span class="cpu">CPU <b>${pct ?? '–'}%</b></span>${sparkline(state.history[vm.id] || [])}${ramStat(v, vm.memoryMB)}<span class="disk">Disk <b>${fmtBytes(v.diskBytes)}</b></span>`
        : '';
    }
  };
  const pollStats = async () => {
    const s = await api('GET', '/api/stats', undefined, { timeoutMs: REFRESH_TIMEOUT }).catch(() => null);
    if (!s) return;
    state.lastStats = s;
    const push = (k, v) => { (state.history[k] ||= []).push(v); if (state.history[k].length > 40) state.history[k].shift(); };
    if (s.host.cpuPct != null) push('host', s.host.cpuPct);
    for (const [id, v] of Object.entries(s.vms || {})) {
      const vm = lastVms.find((x) => x.id === id);
      if (v.cpuPct != null && vm) push(id, Math.min(100, v.cpuPct / vm.cpus));
    }
    drawStats();
  };
  await render();
  pollStats();
  let tick = 0;
  poll(() => { pollStats(); refreshShots(); if (++tick % 2 === 0) render(); }, 2500);
}

// ---------------- new VM wizard ----------------
function modal(title, bodyHtml, footHtml) {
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

function isoOptions(selected, { none = 'None', kind = 'iso' } = {}) {
  const list = state.isos.filter((i) => (kind === 'disk' ? i.kind === 'disk' : i.kind !== 'disk' || /\.img$/i.test(i.name)));
  return `<option value="">${esc(none)}</option>` + list.map((i) =>
    `<option value="${esc(i.name)}" ${i.name === selected ? 'selected' : ''}>${esc(i.name)} (${fmtBytes(i.size)})</option>`).join('');
}

function hardwareFields(vm, { isNew }) {
  const host = state.host || {};
  const hostArch = host.hostArch || 'aarch64';
  const qemuArches = Object.keys(host.engines?.qemu?.binaries || { [hostArch]: 1 });
  const archOpts = ['aarch64', 'x86_64'].map((a) => {
    const fast = (host.accel?.[a] || (a === hostArch ? 'hvf' : 'tcg')) !== 'tcg';
    const avail = qemuArches.includes(a);
    return `<option value="${a}" ${vm.arch === a ? 'selected' : ''} ${avail ? '' : 'disabled'}>${ARCH_LABEL[a]}${fast ? ' (native, fast)' : ' (emulated, slow)'}</option>`;
  }).join('');
  const isMac = vm.os === 'macos' || vm.engine === 'tart'; // no QEMU hardware settings
  return `
    ${isMac ? '' : `
    <div class="grid2">
      <label>Installer ISO<select name="iso">${isoOptions(vm.iso)}</select></label>
      <label>CPU architecture<select name="arch" ${isNew ? '' : 'disabled'}>${archOpts}</select></label>
    </div>
    <div class="hint" id="arch-hint"></div>
    ${vm.os === 'windows' ? `<label>Drivers ISO (optional, recommended for Windows)<select name="extraIso">${isoOptions(vm.extraIso)}</select></label>` : ''}
    <label class="check"><input type="checkbox" name="bootFromCd" ${vm.bootFromCd ? 'checked' : ''}> Boot from the installer ISO (turn off after installing)</label>`}
    <div class="grid3">
      <label>vCPUs<input type="number" name="cpus" min="1" max="${host.cpus || 64}" value="${vm.cpus}"></label>
      <label>Memory (GB)<input type="number" name="memoryGB" min="0.5" step="0.5" max="${Math.floor((host.memoryMB || 262144) / 1024)}" value="${vm.memoryMB / 1024}"></label>
      <label>Disk (GB)<input type="number" name="diskGB" min="${isNew ? 1 : vm.diskGB}" max="4096" value="${vm.diskGB}"></label>
    </div>
    ${screenField(vm)}
    ${networkFields(vm)}
    ${isMac ? '' : `
    <details ${isNew ? '' : 'open'}><summary>Advanced hardware</summary>
      <div class="stack">
        <div class="grid3">
          <label>Firmware<select name="firmware">${opt(['uefi', 'UEFI'], ['bios', 'BIOS (x86 only)'], vm.firmware)}</select></label>
          <label>Disk bus<select name="diskBus">${opt(['', 'Auto'], ['virtio', 'VirtIO'], ['nvme', 'NVMe'], vm.diskBus || '')}</select></label>
          <label>CD-ROM bus<select name="cdBus">${opt(['', 'Auto'], ['scsi', 'VirtIO SCSI'], ['usb', 'USB'], ['ide', 'IDE/SATA (x86)'], vm.cdBus || '')}</select></label>
          <label>Network card<select name="nic">${opt(['', 'Auto'], ['virtio-net-pci', 'VirtIO'], ['e1000e', 'Intel e1000e'], ['e1000', 'Intel e1000'], ['rtl8139', 'Realtek 8139'], ['pcnet', 'AMD PCnet'], ['usb-net', 'USB network'], vm.nic || '')}</select></label>
          <label>Display<select name="display">${opt(['', 'Auto'], ['virtio', 'VirtIO GPU'], ['ramfb', 'ramfb (Windows ARM)'], ['std', 'Standard VGA'], vm.display || '')}</select></label>
          <label title="2 to 4 monitors need the VirtIO GPU display (and no 3D). Each extra monitor opens in its own console window (🖥 buttons).">Monitors<select name="monitors">${opt(['1', '1'], ['2', '2'], ['3', '3'], ['4', '4'], String(vm.monitors || 1))}</select></label>
          <label title="Like VirtualBox's execution cap: the VM may use at most this share of each CPU. Changes apply right away, even while it runs.">CPU limit<select name="cpuCap">${opt(['100', 'No limit'], ['90', '90%'], ['75', '75%'], ['50', '50%'], ['25', '25%'], ['10', '10%'], String(vm.cpuCap || 100))}</select></label>
          <label title="Low priority lets your Mac's own apps go first when both want the CPU">CPU priority<select name="cpuPriority">${opt(['normal', 'Normal'], ['low', 'Low (background)'], vm.cpuPriority || 'normal')}</select></label>
          <label title="Sound plays in the browser console (🔊 button)">Sound<select name="audio">${opt(['off', 'Off'], ['auto', 'On (auto)'], ['hda', 'Intel HD Audio'], ['usb', 'USB audio'], vm.audio || 'off')}</select></label>
          ${gpu3dField(vm)}
          <label class="check u-mt22"><input type="checkbox" name="tpm" ${vm.tpm ? 'checked' : ''}> TPM 2.0</label>
          ${vm.arch === 'aarch64' ? `<label class="check u-mt22" title="UEFI Secure Boot with Microsoft's keys. Windows 11 needs it; turn it off for Linux installers that aren't signed."><input type="checkbox" name="secureBoot" ${vm.secureBoot === true || (vm.secureBoot === undefined && vm.os === 'windows') ? 'checked' : ''}> Secure Boot</label>` : ''}
          <label class="check u-mt22" title="Copy and paste between your computer and the VM (needs the SPICE agent in the guest)"><input type="checkbox" name="clipboard" ${vm.clipboard !== false ? 'checked' : ''}> Shared clipboard</label>
          <label class="check u-mt22" title="Show the firmware's boot menu for 5 seconds at start (press Esc or F12 in the console) to pick a boot device"><input type="checkbox" name="bootMenu" ${vm.bootMenu ? 'checked' : ''}> Boot menu at start</label>
        </div>
        <div id="pf-section">
          <div class="hint u-mb8">Port forwarding (host → guest), e.g. 2222 → 22 for SSH. Reach it at the Mac's IP.</div>
          <div id="pf-list" class="stack u-gap8"></div>
          <button type="button" class="btn small u-mt8" id="pf-add">+ Add forward</button>
        </div>
        <div id="nic-section">
          <div class="hint u-mb8">More network cards (up to 3), each on its own network. On a Mac, only one card per VM can be bridged.</div>
          <div id="nic-list" class="stack u-gap8"></div>
          <button type="button" class="btn small u-mt8" id="nic-add">+ Add network card</button>
        </div>
      </div>
    </details>`}`;
}

function opt(...args) {
  const selected = args.pop();
  return args.map(([v, l]) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${l}</option>`).join('');
}

function setupPortForwards(root, list) {
  const box = $('#pf-list', root);
  if (!box) return;
  const add = (f = { proto: 'tcp', host: '', guest: '' }) => {
    const row = document.createElement('div');
    row.className = 'pf-row';
    row.innerHTML = `<select data-pf="proto">${opt(['tcp', 'TCP'], ['udp', 'UDP'], f.proto)}</select>
      <input data-pf="host" type="number" placeholder="Host port" value="${esc(f.host)}">
      <input data-pf="guest" type="number" placeholder="Guest port" value="${esc(f.guest)}">
      <button type="button" class="btn small ghost">✕</button>`;
    $('button', row).onclick = () => row.remove();
    box.append(row);
  };
  (list || []).forEach(add);
  $('#pf-add', root).onclick = () => add();
}

/** Network cards 2-4 in the hardware form. */
function setupNics(root, list) {
  const box = $('#nic-list', root);
  if (!box) return;
  const ifaces = state.host?.network?.bridged?.interfaces || [];
  const add = (n = { mode: 'internal', name: 'intnet' }) => {
    if ($$('.nic-row', box).length >= 3) return;
    const row = document.createElement('div');
    row.className = 'nic-row';
    row.innerHTML = `<select data-nic="mode">${opt(['nat', 'NAT'], ['bridged', 'Bridged'], ['internal', 'Internal network'], n.mode)}</select>
      <select data-nic="iface" title="LAN interface">${ifaces.map((i) => `<option ${n.iface === i ? 'selected' : ''}>${esc(i)}</option>`).join('') || '<option value="">no bridge set up</option>'}</select>
      <input data-nic="name" placeholder="network name" value="${esc(n.name || 'intnet')}" maxlength="32">
      <select data-nic="model" title="Card model">${opt(['', 'Same as card 1'], ['virtio-net-pci', 'VirtIO'], ['e1000e', 'Intel e1000e'], ['e1000', 'Intel e1000'], ['rtl8139', 'Realtek 8139'], ['pcnet', 'AMD PCnet'], n.model || '')}</select>
      <button type="button" class="btn small ghost">✕</button>`;
    const sync = () => {
      const m = $('[data-nic=mode]', row).value;
      $('[data-nic=iface]', row).classList.toggle('hidden', m !== 'bridged');
      $('[data-nic=name]', row).classList.toggle('hidden', m !== 'internal');
    };
    $('[data-nic=mode]', row).onchange = sync;
    sync();
    $('button', row).onclick = () => row.remove();
    box.append(row);
  };
  (list || []).forEach(add);
  $('#nic-add', root).onclick = () => add();
}

// ---------------- 3D acceleration (experimental) ----------------
const GPU3D_LABEL = {
  off: 'Off',
  opengl: 'OpenGL (VirGL)',
  vulkan: 'Vulkan + OpenGL (Venus)',
  neptune: 'Direct3D 11 (Neptune)',
};

function gpu3dField(vm) {
  const host = state.host?.engines?.qemu?.gpu3d?.[vm.arch || 'aarch64'] || {};
  const cur = vm.gpu3d || 'off';
  const opts = [['off', GPU3D_LABEL.off], ['opengl', GPU3D_LABEL.opengl], ['vulkan', GPU3D_LABEL.vulkan], ['neptune', GPU3D_LABEL.neptune]];
  const title = host.available
    ? `Available here: ${host.modes.map((m) => GPU3D_LABEL[m]).join(', ')}`
    : (host.reason || '3D acceleration is not available on this host');
  return `<label title="${esc(title)}">3D (experimental)<select name="gpu3d">${opt(...opts, cur)}</select></label>
    <label class="gpu3d-more" title="Browser: the usual console. Window: a window on the Mac's own screen, with the least lag (best for games); sound plays on the Mac.">3D picture in<select name="gpu3dDisplay">${opt(['browser', 'Browser console'], ['window', "Window on the Mac's screen"], vm.gpu3dDisplay || 'browser')}</select></label>
    <label class="gpu3d-more" title="Graphics memory the VM can map (Vulkan and Direct3D modes)">3D memory (MB)<input type="number" name="gpu3dHostmemMB" min="256" max="8192" step="256" value="${vm.gpu3dHostmemMB || 1024}"></label>
    <div class="hint gpu3d-hint u-span-all"></div>`;
}

function bindGpu3d(root) {
  const sel = $('[name=gpu3d]', root);
  if (!sel) return;
  const update = () => {
    const os = $('[name=os]', root)?.value || root.dataset.os || 'linux';
    const arch = $('[name=arch]', root)?.value || root.dataset.arch || 'aarch64';
    const host = state.host?.engines?.qemu?.gpu3d?.[arch] || {};
    const allowed = os === 'windows' ? ['off', 'vulkan', 'neptune'] : os === 'linux' || os === 'other' ? ['off', 'opengl', 'vulkan'] : ['off'];
    const missing = (m) => m !== 'off' && host.available && !host.modes.includes(m);
    for (const o of sel.options) {
      // modes this host's QEMU lacks stay selectable (the VM's setting is kept), but are marked
      o.disabled = !allowed.includes(o.value);
      o.textContent = GPU3D_LABEL[o.value] + (missing(o.value) ? ' (not on this host)' : '');
    }
    if (sel.selectedOptions[0]?.disabled) sel.value = 'off';
    const on = sel.value !== 'off';
    $$('.gpu3d-more', root).forEach((el) => el.classList.toggle('hidden', !on));
    const disp = $('[name=display]', root);
    if (disp) { disp.disabled = on; disp.title = on ? 'With 3D on, the VM uses the 3D graphics device' : ''; }
    const hint = $('.gpu3d-hint', root);
    if (!on) { hint.innerHTML = ''; return; }
    const notes = [];
    if (!host.available) notes.push(`⚠️ ${esc(host.reason || 'Not available on this host yet.')}`);
    else if (missing(sel.value)) notes.push(`⚠️ This host's 3D QEMU doesn't support ${esc(GPU3D_LABEL[sel.value])}; the VM won't start with it. Update it with <code>./runner/scripts/enable-3d-macos.sh</code>.`);
    if (os === 'windows') {
      notes.push(arch === 'aarch64'
        ? 'Windows needs the test-signed <b>viogpu3d</b> driver: after installing Windows and the virtio-win guest tools, use <b>Install 3D driver</b> on the VM page.'
        : '⚠️ 3D for Windows needs an ARM64 (Windows on ARM) VM.');
      if (sel.value === 'neptune') notes.push('Neptune runs Direct3D 11 on the Mac\'s GPU through DXMT; it is the newest and least tested mode.');
    } else if (sel.value === 'vulkan') {
      notes.push('Vulkan needs a recent guest (Mesa 26.2.4+ and Linux 7.2+). OpenGL works with any current desktop distribution.');
    } else {
      notes.push('Works with any current Linux desktop (Mesa\'s virgl driver). Check with <code>glxinfo -B</code>: the renderer should start with <code>virgl</code>.');
    }
    notes.push('Experimental: guests can hang or crash. Keep backups of VMs you care about.');
    hint.innerHTML = notes.join('<br>');
  };
  sel.addEventListener('change', update);
  $('[name=os]', root)?.addEventListener('change', update);
  $('[name=arch]', root)?.addEventListener('change', update);
  update();
}

// The screen size a VM starts with. Linux VMs (VirtIO GPU) can also follow the console window;
// macOS VMs only change size when they start; Windows on ARM sets it inside Windows.
const SCREEN_SIZES = ['1024x768', '1280x800', '1440x900', '1920x1080', '2560x1440'];
function screenField(vm) {
  const isMac = vm.os === 'macos';
  const [size, retina] = String(vm.screen || '').split('@');
  const sizes = SCREEN_SIZES.includes(size) || !size ? SCREEN_SIZES : [size, ...SCREEN_SIZES];
  const hint = isMac
    ? 'Applies the next time the VM starts. Retina shows the same size at double sharpness (best on a Retina screen).'
    : vm.os === 'windows'
      ? 'Used by the VirtIO GPU display. Windows on ARM keeps its default display (ramfb): its size is set in the VM firmware (up to 1024 × 768).'
      : 'The size the VM starts with. In the console, "VM follows the window" changes it to fit.';
  return `<div class="grid3">
      <label title="${esc(hint)}">Screen size at start<select name="screen">${opt(['', isMac ? 'Default (as installed)' : 'Default'], ...sizes.map((s) => [s, s.replace('x', ' × ')]), size || '')}</select></label>
      ${isMac ? `<label class="check u-mt22" title="${esc(hint)}"><input type="checkbox" name="screenRetina" ${retina ? 'checked' : ''}> Retina (HiDPI)</label>` : ''}
    </div>
    <div class="hint">${esc(hint)}</div>`;
}

function readHardware(root) {
  const val = (n) => $(`[name="${n}"]`, root);
  const out = {};
  if (val('screen')) out.screen = val('screen').value ? `${val('screen').value}${val('screenRetina')?.checked ? '@2x' : ''}` : null;
  for (const k of ['iso', 'extraIso', 'firmware', 'diskBus', 'cdBus', 'nic', 'display', 'arch']) {
    const el = val(k);
    if (el && !el.disabled) out[k] = el.value || null;
  }
  for (const k of ['bootFromCd', 'tpm', 'secureBoot', 'clipboard', 'bootMenu']) if (val(k)) out[k] = val(k).checked;
  if (val('audio')) out.audio = val('audio').value;
  if (val('cpuCap')) out.cpuCap = parseInt(val('cpuCap').value, 10) || 100;
  if (val('cpuPriority')) out.cpuPriority = val('cpuPriority').value;
  if (val('monitors')) out.monitors = parseInt(val('monitors').value, 10) || 1;
  if ($('#nic-list', root)) {
    out.nics = $$('.nic-row', root).map((r) => {
      const mode = $('[data-nic=mode]', r).value;
      return { mode, ...(mode === 'bridged' ? { iface: $('[data-nic=iface]', r).value || null } : {}), ...(mode === 'internal' ? { name: $('[data-nic=name]', r).value.trim() || 'intnet' } : {}), ...($('[data-nic=model]', r).value ? { model: $('[data-nic=model]', r).value } : {}) };
    });
  }
  if (val('gpu3d')) {
    out.gpu3d = val('gpu3d').value;
    out.gpu3dDisplay = val('gpu3dDisplay').value;
    out.gpu3dHostmemMB = parseInt(val('gpu3dHostmemMB').value, 10) || 1024;
  }
  if (val('netMode')) out.network = readNetwork(root);
  out.cpus = parseInt(val('cpus').value, 10);
  out.memoryMB = Math.round(parseFloat(val('memoryGB').value) * 1024);
  out.diskGB = parseInt(val('diskGB').value, 10);
  if ($('#pf-list', root) && (out.network?.mode || 'nat') === 'nat') {
    out.portForwards = $$('.pf-row', root).map((r) => ({
      proto: $('[data-pf=proto]', r).value, host: $('[data-pf=host]', r).value, guest: $('[data-pf=guest]', r).value,
    })).filter((f) => f.host && f.guest);
  }
  return out;
}

// The CPU an installer ISO is for, from its file name (ubuntu-…-desktop-amd64.iso), or null
function isoArchFromName(name) {
  // Microsoft names its ISOs Win10_22H2_English_x64v1.iso: "x64" can end in a version (v1)
  if (/(^|[-_.+])(amd64|x86_64|x64)(v\d+)?([-_.+]|$)/i.test(name || '')) return 'x86_64';
  if (/(^|[-_.+])(arm64|aarch64)([-_.+]|$)/i.test(name || '')) return 'aarch64';
  return null;
}

// Windows 7 and older: smaller defaults (all are emulated on Apple Silicon; XP and 9x are 32-bit)
const WIN_LEGACY = {
  7: { cpus: 2, memoryMB: 4096, diskGB: 40 },
  xp: { cpus: 1, memoryMB: 1024, diskGB: 16, audio: 'auto' },
  '9x': { cpus: 1, memoryMB: 512, diskGB: 8, audio: 'auto' },
};
const WIN_VERSIONS = [['11', 'Windows 11'], ['10', 'Windows 10'], ['7', 'Windows 7 (x86-64, emulated)'], ['xp', 'Windows XP (emulated)'], ['9x', 'Windows 95, 98 or Me (emulated)']];
const LEGACY_LABEL = { 7: 'Windows 7', xp: 'Windows XP', '9x': 'Windows 98' };
const LEGACY_HARDWARE = {
  7: 'BIOS, IDE disk, Intel e1000 network and HD Audio, USB 1.1 mouse',
  xp: 'BIOS, IDE disk, RTL8139 network, Cirrus display and AC97 sound, USB 1.1 mouse',
  '9x': 'BIOS, IDE disk, AMD PCnet network, Sound Blaster 16, PS/2 mouse, 1 vCPU and at most 512 MB of memory',
};

function archHint(root, os) {
  const el = $('[name=arch]', root), hint = $('#arch-hint', root), iso = $('[name=iso]', root);
  if (!el || !hint) return;
  // A new VM follows its ISO's CPU: an amd64 ISO can't boot in an ARM64 VM (and the other way round)
  const followIso = () => {
    const a = isoArchFromName(iso?.value);
    const opt = a && !el.disabled && $(`option[value=${a}]`, el);
    if (opt && !opt.disabled && el.value !== a) el.value = a;
    // A desktop installer (GNOME, KDE) crawls on 2 vCPUs and 4 GB: give it at least 4 and 8
    if (/desktop|workstation/i.test(iso?.value || '')) {
      const cpus = $('[name=cpus]', root), mem = $('[name=memoryGB]', root), h = state.host || {};
      if (cpus && Number(cpus.value) < 4 && (h.cpus || 8) >= 8) cpus.value = 4;
      if (mem && Number(mem.value) < 8 && (h.memoryMB || 0) >= 16384) mem.value = 8;
      const snd = $('[name=audio]', root); // a desktop has sound
      if (snd && snd.value === 'off') snd.value = 'auto';
    }
  };
  const update = () => {
    const native = (state.host?.accel?.[el.value] || 'tcg') !== 'tcg';
    // Emulated Linux is slowest of all on a desktop ISO; most distros ship one for ARM64 too
    const armIso = os === 'linux' && !native && el.value === 'x86_64' && state.host?.hostArch === 'aarch64'
      ? ' <b>Ubuntu Desktop, Fedora Workstation and Debian have ARM64 ISOs</b> in the ISO library: they run natively, many times faster than an emulated x86-64 desktop.' : '';
    // Windows on ARM runs x64 programs itself (Prism), much faster than an emulated x64 Windows
    const prism = os === 'windows' && state.host?.hostArch === 'aarch64'
      ? ' <b>Windows on ARM runs most x64 apps itself</b> (its built-in Prism emulation), so pick ARM64 unless you really need an x64 Windows.' : '';
    hint.innerHTML = (native
      ? 'Runs natively with hardware acceleration. Use installer ISOs built for this architecture.'
      : el.value === state.host?.hostArch
        ? '<span class="u-amber">No hardware acceleration is available on this host, so the VM will be emulated and slow.</span>'
        : `<span class="u-amber">This architecture will be fully emulated and will run much slower.</span> Use it only for ISOs that don't exist for ${ARCH_LABEL[state.host?.hostArch] || 'your Mac'}.`) + prism + armIso;
  };
  el.onchange = update;
  if (iso && !el.disabled) iso.addEventListener('change', () => { followIso(); update(); });
  update();
}

async function newVmModal(presetOs = 'linux') {
  state.isos = (await api('GET', '/api/isos').catch(() => ({ isos: [] }))).isos;
  const host = state.host || {};
  const tartOk = host.engines?.tart?.available;
  const qemuOk = host.engines?.qemu?.available;
  let os = presetOs;
  let src = 'iso';
  let winVer = '11'; // Windows version: 7 and XP get older emulated PC hardware
  const m = modal('New machine', '<div id="wizard"></div>',
    `<label class="check u-mr-auto"><input type="checkbox" id="start-now" checked> Start after creating</label>
     <button class="btn" data-close>Cancel</button><button class="btn primary" id="create">Create machine</button>`);
  $$('[data-close]', m.root).forEach((b) => (b.onclick = () => ($('#modal-root').innerHTML = '')));

  const draw = () => {
    const p = { ...state.catalog.profiles[os] };
    const vm = { ...p, os, arch: host.hostArch || 'aarch64', bootFromCd: true, portForwards: [] };
    const legacyWin = os === 'windows' && WIN_LEGACY[winVer];
    if (legacyWin) Object.assign(vm, legacyWin, { arch: 'x86_64', firmware: 'bios', tpm: false });
    const options = [
      ['linux', 'Linux', 'Ubuntu, Debian, Fedora…', qemuOk],
      ['windows', 'Windows', 'Windows 11, 10, 7, XP, 98', qemuOk],
      ['macos', 'macOS', 'Apple Silicon only', tartOk],
      ['other', 'Other', 'BSD, any ISO', qemuOk],
    ];
    $('#wizard').innerHTML = `<div class="stack">
      <div class="os-picker">${options.map(([k, l, s, ok]) => `<div class="os-option ${k === os ? 'selected' : ''} ${ok ? '' : 'disabled'}" data-os="${k}" tabindex="0">
        <div class="os-badge os-${k}">${OS_ICON[k]}</div>${l}<small>${s}</small></div>`).join('')}</div>
      ${!host.connected ? `<div class="warn">The runner on your Mac isn't reachable, so machines can't be created yet. See the Host page.</div>` : ''}
      ${os === 'macos' && !tartOk ? `<div class="warn">macOS guests need an Apple Silicon Mac with Tart installed on the host (<code>brew install openai/tools/tart</code>), then restart the runner.</div>` : ''}
      <label>Name<input name="name" placeholder="${os === 'windows' ? (LEGACY_LABEL[winVer] || `Windows ${winVer}`) : os === 'macos' ? 'macOS Sandbox' : 'ubuntu-server'}" maxlength="64"></label>
      ${os !== 'macos' ? `<div class="seg" id="src-seg"><button type="button" class="${src === 'iso' ? 'on' : ''}" data-src="iso">Install from ISO</button><button type="button" class="${src === 'disk' ? 'on' : ''}" data-src="disk">Import existing disk</button></div>
      ${src === 'disk' ? `<label>Disk image (qcow2, img, vmdk, vdi, vhdx, raw; upload it in the library first)<select name="sourceImage">${isoOptions(null, { none: 'Choose a disk image…', kind: 'disk' })}</select></label>
        <div class="hint">The image is copied and converted to this VM's own disk, so the original stays untouched. Great for bringing over VMs from UTM, VirtualBox or Parallels (pick the matching CPU architecture).</div>` : ''}` : ''}
      ${os === 'macos' ? `
        <div class="stack">
          <label class="check"><input type="radio" name="tsrc" value="ipsw" checked> Fresh install of the latest macOS (downloads ~15 GB from Apple, takes a while)</label>
          <label class="check"><input type="radio" name="tsrc" value="image"> Prebuilt image from Cirrus Labs (faster; user <code>admin</code> / password <code>admin</code>)</label>
          <label>Image<input name="timage" value="ghcr.io/cirruslabs/macos-sequoia-base:latest"></label>
        </div>` : ''}
      ${os === 'windows' ? `${legacyWin ? '' : `<div class="info">Windows tips: download the ISO from Microsoft and upload it in the ISO library. Add the <b>VirtIO drivers</b> ISO for networking.
        If setup says the PC doesn't meet requirements, press Shift+F10 and run <code>reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1</code> (same for BypassSecureBootCheck and BypassRAMCheck), then go back.
        To skip the online account without the option below, press Shift+F10 at the network screen and run <code>start ms-cxh:localonly</code>.</div>`}
      <label>Windows version<select name="winVersion">${opt(...WIN_VERSIONS, winVer)}</select></label>
      ${legacyWin ? `<div class="hint">${winVer === '9x' ? 'Windows 95, 98 and Me get' : `${LEGACY_LABEL[winVer]} gets`} an older PC it has drivers for: ${LEGACY_HARDWARE[winVer]}. Setup asks for the account itself.${winVer === '9x' ? ' The mouse can feel fast or jumpy in the console: see the README. These systems get no security fixes, so choose <b>No network</b> unless you need one.' : ''} On Apple Silicon it is emulated, so expect it to be slow. <b>Windows 11 on ARM is much faster</b>, and runs most x64 apps itself (its built-in Prism emulation).</div>` : ''}
      ${src === 'iso' && !legacyWin ? `<label class="check"><input type="checkbox" name="localAccount" checked> Local account (skip Microsoft account)</label>
      <div class="grid3" id="local-account-fields">
        <label>Windows user name<input name="localUser" value="user" maxlength="20" autocomplete="off"></label>
        <label>Password (optional)<input name="localPassword" type="password" maxlength="127" autocomplete="new-password"></label>
      </div>
      <div class="hint" id="local-account-hint">Windows Setup still asks for the language, edition, license and disk, then creates this administrator account by itself. With no password, Windows signs in without one. The password is not saved in StackMini's VM list; it is written into the setup answer file on the VM's drivers disc (in the VM's folder on the Mac), so change it in Windows if others can read that folder.</div>` : ''}` : ''}
      ${hardwareFields(vm, { isNew: true })}
      ${os !== 'macos' ? `<details><summary>Storage location</summary><div class="stack u-mt8">${locationField()}</div></details>` : ''}
      ${!state.isos.length && os !== 'macos' ? `<div class="hint">No ISOs yet. <a href="#/isos" data-close-link>Get one from the ISO library</a> (you can also create the VM now and attach one later).</div>` : ''}
      <div class="error" id="create-error"></div>
    </div>`;
    $$('.os-option', m.root).forEach((el) => {
      el.onclick = () => { if (!el.classList.contains('disabled')) { os = el.dataset.os; draw(); } };
    });
    $$('[data-src]', m.root).forEach((b) => (b.onclick = () => { src = b.dataset.src; draw(); }));
    const verSel = $('[name=winVersion]', m.root);
    if (verSel) verSel.onchange = () => { winVer = verSel.value; draw(); };
    const localBox = $('[name=localAccount]', m.root);
    if (localBox) {
      const sync = () => ['#local-account-fields', '#local-account-hint'].forEach((sel) => $(sel, m.root).classList.toggle('hidden', !localBox.checked));
      localBox.addEventListener('change', sync);
      sync();
    }
    if (src === 'disk') {
      $$('[name=iso], [name=bootFromCd]', m.root).forEach((el) => el.closest('label').classList.add('hidden'));
    }
    $$('[data-close-link]', m.root).forEach((a) => a.addEventListener('click', () => ($('#modal-root').innerHTML = '')));
    setupPortForwards(m.root, vm.portForwards);
    setupNics(m.root, vm.nics);
    setupNetworkToggle(m.root);
    archHint(m.root, os);
    bindGpu3d(m.root);
    // pick a matching ISO automatically
    const isoSel = $('[name=iso]', m.root);
    if (isoSel && !isoSel.value) {
      const fits = state.isos.filter((i) => /\.iso$/i.test(i.name) && /win/i.test(i.name) === (os === 'windows') && !/virtio/i.test(i.name));
      // prefer an ISO for this Mac's own CPU, so the VM runs natively
      const guess = fits.find((i) => isoArchFromName(i.name) === (host.hostArch || 'aarch64')) || fits[0];
      if (guess) { isoSel.value = guess.name; isoSel.dispatchEvent(new Event('change')); }
    }
    const drv = $('[name=extraIso]', m.root);
    if (drv && !(os === 'windows' && WIN_LEGACY[winVer])) { const v = state.isos.find((i) => /virtio/i.test(i.name)); if (v) drv.value = v.name; }
  };
  draw();

  $('#create', m.root).onclick = async (e) => {
    const name = $('[name=name]', m.root).value.trim() || $('[name=name]', m.root).placeholder;
    const body = { name, os, ...readHardware(m.root) };
    if (os === 'windows') body.winVersion = winVer;
    const loc = $('[name=location]', m.root)?.value.trim();
    if (loc) body.location = loc;
    if (src === 'disk' && os !== 'macos') {
      body.sourceImage = $('[name=sourceImage]', m.root).value;
      if (!body.sourceImage) { $('#create-error').textContent = 'Choose a disk image'; return; }
      body.iso = null;
      body.bootFromCd = false;
      body.start = $('#start-now', m.root).checked;
    }
    if (os === 'windows' && src === 'iso' && $('[name=localAccount]', m.root)?.checked) {
      body.localAccount = { name: $('[name=localUser]', m.root).value.trim() || 'user', password: $('[name=localPassword]', m.root).value };
    }
    if (os === 'macos') {
      body.engine = 'tart';
      body.tart = { source: $('[name=tsrc]:checked', m.root).value, image: $('[name=timage]', m.root).value.trim() };
    }
    $('#create-error').textContent = '';
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const vm = await api('POST', '/api/vms', body);
      const startNow = $('#start-now', m.root).checked;
      $('#modal-root').innerHTML = '';
      toast(`Created ${vm.name}`, 'ok');
      if (body.sourceImage) {
        toast('Converting the disk image in the background…');
      } else if (startNow && os !== 'macos') {
        if (vm.warning) await waitForVirtioDrivers(); // Windows: Setup needs them for its network
        await api('POST', `/api/vms/${vm.id}/start`).then((r) => { if (r?.start?.warning) toast(r.start.warning, 'err'); openConsole(vm.id); }).catch((err) => toast(err.message, 'err'));
      } else if (os === 'macos') {
        toast('macOS is installing in the background. This can take 20–40 minutes.');
      }
      location.hash = `#/vm/${vm.id}`;
      route();
    } catch (err) {
      $('#create-error').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Create machine';
    }
  };
}


// ---------------- import an appliance (.ova from VirtualBox, VMware, StackMini) ----------------
async function importApplianceModal(preset = '') {
  const lib = await api('GET', '/api/isos').catch(() => ({ isos: [] }));
  const ovas = lib.isos.filter((i) => i.kind === 'appliance');
  const m = modal('Import appliance', `<div class="stack">
      <div class="hint">Bring in a VM exported from VirtualBox (File → Export Appliance), VMware (File → Export to OVF, as .ova) or StackMini.
        Put the <code>.ova</code> file in the <a href="#/isos" data-close-link>image library</a> first: upload it or download it from a URL.</div>
      ${ovas.length ? `<label>Appliance<select name="ova">${ovas.map((o) => `<option value="${esc(o.name)}" ${o.name === preset ? 'selected' : ''}>${esc(o.name)} (${fmtBytes(o.size)})</option>`).join('')}</select></label>
      <div id="ova-info" class="hint">Reading…</div>
      <label>Name<input name="vmName" maxlength="64"></label>
      <div class="grid2"><label>vCPUs<input type="number" name="cpus" min="1" max="${state.host?.cpus || 64}"></label>
        <label>Memory (GB)<input type="number" name="memoryGB" min="0.5" step="0.5"></label></div>
      ${locationField()}` : '<div class="warn">No .ova files in the image library yet.</div>'}
      <div class="error" id="ova-error"></div></div>`,
    `<label class="check u-mr-auto"><input type="checkbox" id="ova-start"> Start after importing</label>
     <button class="btn" data-close>Cancel</button><button class="btn primary" id="ova-go" ${ovas.length ? '' : 'disabled'}>Import</button>`);
  $$('[data-close-link]', m.root).forEach((a) => a.addEventListener('click', () => m.close()));
  if (!ovas.length) return;
  const sel = $('[name=ova]', m.root);
  const load = async () => {
    $('#ova-info', m.root).textContent = 'Reading…';
    try {
      const i = await api('GET', `/api/appliances/inspect?name=${encodeURIComponent(sel.value)}`);
      $('[name=vmName]', m.root).value = i.name;
      $('[name=cpus]', m.root).value = i.cpus;
      $('[name=memoryGB]', m.root).value = Math.max(0.5, Math.round((i.memoryMB / 1024) * 2) / 2);
      const native = (state.host?.accel?.[i.arch] || 'tcg') !== 'tcg';
      $('#ova-info', m.root).innerHTML = `${OS_LABEL[i.os] || 'Other'} · ${ARCH_LABEL[i.arch]} · ${i.firmware === 'uefi' ? 'UEFI' : 'BIOS'} · ${i.disks.map((d) => `${d.sizeGB} GB disk`).join(', ')}
        ${native ? '' : `<div class="warn u-mt6">This is an ${ARCH_LABEL[i.arch]} VM. Your Mac runs it with emulation, which is much slower than native.</div>`}`;
    } catch (e) {
      $('#ova-info', m.root).innerHTML = `<span class="error">${esc(e.message)}</span>`;
    }
  };
  sel.onchange = load;
  load();
  $('#ova-go', m.root).onclick = async (e) => {
    const v = (n) => $(`[name=${n}]`, m.root).value.trim();
    const r = await act(e.target, () => api('POST', '/api/appliances/import', {
      name: sel.value, vmName: v('vmName') || undefined, cpus: parseInt(v('cpus'), 10) || undefined,
      memoryMB: Math.round(parseFloat(v('memoryGB')) * 1024) || undefined, location: v('location') || undefined, start: $('#ova-start', m.root).checked,
    }));
    if (!r) return;
    m.close();
    toast(`Importing ${r.name}…`, 'ok');
    location.hash = `#/vm/${r.id}`;
  };
}

// ---------------- Quick create (cloud image + cloud-init) ----------------
async function quickCreateModal() {
  const host = state.host || {};
  const arch = host.hostArch || 'aarch64';
  const images = state.catalog.cloudImages.filter((c) => c.arches.includes(arch));
  const savedKeys = localStorage.getItem('vmm.sshKeys') || '';
  const savedUser = localStorage.getItem('vmm.username') || 'dev';
  let image = images[0]?.id;
  const m = modal('⚡ Quick create', `<div class="stack">
      <div class="hint">Boots a cloud image that is configured on first boot with cloud-init: your user, your SSH keys, and SSH forwarded to the host. No installer, ready in about a minute (plus the one-time image download).</div>
      ${!host.connected ? '<div class="warn">The runner is offline, see the Host page.</div>' : ''}
      <div class="image-picker">${images.map((c) => `<div class="os-option ${c.id === image ? 'selected' : ''}" data-img="${c.id}" tabindex="0">
        <div class="os-badge os-linux">${esc(c.name[0])}</div>${esc(c.name)}</div>`).join('')}</div>
      <div class="grid2">
        <label>Name<input name="name" placeholder="dev-box" maxlength="64"></label>
        <label>Username<input name="username" value="${esc(savedUser)}" autocomplete="off"></label>
      </div>
      <label>SSH public keys (one per line)
        <textarea name="sshKeys" rows="3" placeholder="ssh-ed25519 AAAA… you@laptop">${esc(savedKeys)}</textarea></label>
      <div class="gh-import"><input name="ghUser" placeholder="GitHub username" autocomplete="off"><button type="button" class="btn small" id="gh-import">Import keys from GitHub</button><span class="hint" id="gh-msg"></span></div>
      <label>Password (optional; enables password login for console and SSH)<input name="password" type="password" autocomplete="new-password"></label>
      <div class="grid3">
        <label>vCPUs<input type="number" name="cpus" min="1" max="${host.cpus || 64}" value="2"></label>
        <label>Memory (GB)<input type="number" name="memoryGB" min="0.5" step="0.5" value="2"></label>
        <label>Disk (GB)<input type="number" name="diskGB" min="4" value="20"></label>
      </div>
      ${arch === 'aarch64' && host.engines?.tart?.available ? `<label class="check" title="Runs this Linux VM with Apple's Virtualization.framework, which can give it Rosetta"><input type="checkbox" name="rosetta" ${host.engines.tart.rosetta ? '' : 'disabled'}> x86 apps (Rosetta)</label>
      <div class="hint" id="rosetta-hint">${host.engines.tart.rosetta
        ? 'Runs x86_64 Linux programs and <span class="mono">linux/amd64</span> containers at close to native speed. The VM itself stays ARM64 and runs through Virtualization.framework, which has fewer features: no snapshots while running, USB, shared folders, port forwards, extra disks or network cards, file copy, sound or 3D. Reach it with SSH at its own address from this Mac.'
        : 'Rosetta isn\u2019t installed on this Mac. Install it in Terminal with <span class="mono">softwareupdate --install-rosetta</span>, then reload this page.'}</div>` : ''}
      <details><summary>Advanced</summary><div class="stack">
        ${networkFields({ os: 'linux', network: { mode: 'nat' } })}
        <div class="grid2">
          <label class="ssh-port-field">SSH port on host<input type="number" name="sshPort" placeholder="auto (2222+)"></label>
          <label>Extra packages<input name="packages" placeholder="git docker.io htop"></label>
        </div>
        <label class="check"><input type="checkbox" name="autostart"> Start automatically when the Mac boots</label>
        ${locationField()}
        <label>Custom cloud-config (replaces everything above except name/hardware)
          <textarea name="customUserData" rows="5" class="mono" placeholder="#cloud-config&#10;runcmd:&#10;  - echo hello > /tmp/hi"></textarea></label>
      </div></details>
      <div class="error" id="qc-error"></div>
    </div>`,
    `<button class="btn" data-close>Cancel</button><button class="btn primary" id="qc-create">Create & start</button>`);
  $$('[data-img]', m.root).forEach((el) => (el.onclick = () => {
    image = el.dataset.img;
    $$('[data-img]', m.root).forEach((x) => x.classList.toggle('selected', x === el));
  }));
  setupGithubImport(m.root);
  setupNetworkToggle(m.root);
  $('#qc-create', m.root).onclick = async (e) => {
    const v = (n) => $(`[name=${n}]`, m.root).value.trim();
    const btn = e.target;
    $('#qc-error').textContent = '';
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const sshKeys = v('sshKeys').split('\n').map((x) => x.trim()).filter(Boolean);
      const vm = await api('POST', '/api/vms/quick', {
        image, arch, name: v('name') || undefined,
        cpus: parseInt(v('cpus'), 10), memoryMB: Math.round(parseFloat(v('memoryGB')) * 1024), diskGB: parseInt(v('diskGB'), 10),
        sshPort: v('sshPort') || undefined, autostart: $('[name=autostart]', m.root).checked,
        rosetta: !!$('[name=rosetta]', m.root)?.checked,
        network: readNetwork(m.root), location: v('location') || undefined,
        cloudInit: { username: v('username'), sshKeys, password: $('[name=password]', m.root).value, packages: v('packages'), customUserData: v('customUserData') },
      });
      localStorage.setItem('vmm.sshKeys', sshKeys.join('\n'));
      localStorage.setItem('vmm.username', v('username'));
      m.close();
      toast(`Creating ${vm.name}. Connect with: ${vm.ssh}`, 'ok');
      location.hash = `#/vm/${vm.id}`;
    } catch (err) {
      $('#qc-error').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Create & start';
    }
  };
}


// ---------------- templates: deploy ----------------
function deployModal(tpl) {
  const host = state.host || {};
  const qemu = tpl.engine === 'qemu';
  const ci = tpl.cloudInit;
  const m = modal(`Deploy from “${tpl.name}”`, `<div class="stack">
      <label>Name<input name="name" placeholder="${esc(tpl.name)}-web1" maxlength="64"></label>
      ${qemu ? `<div class="seg"><button type="button" class="on" data-linked="1">Linked clone</button><button type="button" data-linked="0">Full copy</button></div>
      <div class="hint" id="linked-hint"></div>` : '<div class="hint">macOS templates are copied with APFS copy-on-write, so deploys are fast and small.</div>'}
      <div class="grid3">
        <label>vCPUs<input type="number" name="cpus" min="1" max="${host.cpus || 64}" value="${tpl.cpus}"></label>
        <label>Memory (GB)<input type="number" name="memoryGB" min="0.5" step="0.5" value="${tpl.memoryMB / 1024}"></label>
        <label>Disk (GB)<input type="number" name="diskGB" min="${tpl.diskGB}" value="${tpl.diskGB}"></label>
      </div>
      ${networkFields(tpl)}
      ${ci ? `<div class="info">This template uses cloud-init, so each deployed VM gets its own hostname, machine ID and SSH host keys. You can change the login below.</div>
        <div class="grid2"><label>Username<input name="username" value="${esc(ci.username || 'dev')}"></label>
        <label>Password (optional)<input name="password" type="password" autocomplete="new-password" placeholder="keep template's"></label></div>
        <label>SSH public keys<textarea name="sshKeys" rows="3">${esc((ci.sshKeys || []).join('\n'))}</textarea></label>
        <div class="gh-import"><input name="ghUser" placeholder="GitHub username"><button type="button" class="btn small" id="gh-import">Import keys from GitHub</button><span class="hint" id="gh-msg"></span></div>`
        : `<div class="hint">Tip: for Windows templates, run <code>sysprep /generalize /oobe /shutdown</code> before converting, so every deployed copy is unique.</div>`}
      <label class="check"><input type="checkbox" name="autostart"> Start automatically when the Mac boots</label>
      ${locationField()}
      <div class="error" id="dp-error"></div>
    </div>`,
    `<button class="btn" data-close>Cancel</button><button class="btn primary" id="dp-go">Deploy & start</button>`);
  let linked = qemu;
  const hint = () => {
    const h = $('#linked-hint', m.root);
    if (h) h.textContent = linked
      ? 'Instant and tiny: the new disk only stores what changes. The template stays locked while linked VMs exist.'
      : 'An independent copy of the whole disk. Takes longer and uses more space, but has no tie to the template.';
  };
  $$('[data-linked]', m.root).forEach((b) => (b.onclick = () => {
    linked = b.dataset.linked === '1';
    $$('[data-linked]', m.root).forEach((x) => x.classList.toggle('on', x === b));
    hint();
  }));
  hint();
  setupNetworkToggle(m.root);
  setupGithubImport(m.root);
  $('#dp-go', m.root).onclick = async (e) => {
    const v = (n) => $(`[name=${n}]`, m.root)?.value.trim();
    const body = {
      name: v('name') || undefined, linked,
      cpus: parseInt(v('cpus'), 10), memoryMB: Math.round(parseFloat(v('memoryGB')) * 1024), diskGB: parseInt(v('diskGB'), 10),
      network: readNetwork(m.root), location: v('location') || undefined,
      autostart: $('[name=autostart]', m.root).checked,
    };
    if (ci) {
      body.cloudInit = { username: v('username'), sshKeys: v('sshKeys').split('\n').map((x) => x.trim()).filter(Boolean) };
      if ($('[name=password]', m.root).value) body.cloudInit.password = $('[name=password]', m.root).value;
    }
    const r = await act(e.target, () => api('POST', `/api/vms/${tpl.id}/deploy`, body));
    if (!r) return;
    m.close();
    toast(`Deploying ${r.name}…`, 'ok');
    location.hash = `#/vm/${r.id}`;
  };
}

// ---------------- backups ----------------
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function backupRows(list, { showVm = false } = {}) {
  if (!list.length) return '<div class="hint">No backups yet.</div>';
  return `<table><tbody>${list.map((b) => `<tr>
    ${showVm ? `<td><b>${esc(b.vmName)}</b>${b.vmExists ? '' : ' <span class="tag">VM deleted</span>'}</td>` : ''}
    <td>${new Date(b.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}<div class="hint">${fmtBytes(b.sizeBytes)}${b.live ? ' · live' : ''}${b.compressed ? ' · compressed' : ''}</div></td>
    <td class="u-right u-nowrap"><button class="btn small" data-brestore="${esc(b.path)}" data-bname="${esc(b.vmName)}" title="Creates a new VM; the original is not touched">Restore as new VM</button>
    <button class="btn small danger" data-bdel="${esc(b.path)}">Delete</button></td></tr>`).join('')}</tbody></table>`;
}

// ---------- shared folders ----------
function sharesCard(vm) {
  const shares = vm.shares || [];
  const running = !!vm.status?.running;
  const win = vm.os === 'windows';
  const mac = vm.engine === 'tart';
  const smbHost = vm.network?.mode === 'bridged' ? `${esc(state.host?.hostname || 'your-mac')}.local` : '10.0.2.2';
  const howTo = mac
    ? 'They appear in the VM under <code>/Volumes/My Shared Files/&lt;name&gt;</code>.'
    : win
      ? `Windows has no driver for this kind of shared folder. Instead, share the folder with the Mac's own File Sharing (System Settings → General → Sharing → File Sharing) and open
         <code>\\\\${smbHost}\\FolderName</code> in Windows Explorer. For single files, drag them onto the console.`
      : `Quick Create VMs mount them at <code>/mnt/&lt;name&gt;</code> on first boot. Otherwise click <b>Mount in VM</b> (needs the guest agent), or run
         <code>sudo mount -t 9p -o trans=virtio,version=9p2000.L &lt;name&gt; /mnt/&lt;name&gt;</code>.`;
  // a running Linux VM (QEMU) can change them live: StackMini saves its memory, adds or removes
  // the folder and carries on (a few seconds' pause); others need the VM shut down
  const liveWhy = mac ? 'macOS and Rosetta VMs get their shared folders when they start'
    : win ? 'Windows VMs get their shared folders when they start'
      : vm.status?.encryption?.encrypted ? "encrypted VMs can't save their memory to disk, which a live change needs"
        : (vm.gpu3d || 'off') !== 'off' ? "VMs with 3D acceleration can't save their memory to disk, which a live change needs" : null;
  const suspended = !!vm.status?.suspended;
  const locked = suspended || (running && liveWhy);
  const stoppedOnly = locked ? `disabled title="${suspended ? 'Start the VM first' : `Shut the VM down to change shared folders: ${liveWhy}`}"` : '';
  const liveNote = running && !liveWhy
    ? '<div class="hint">The VM is running: adding or removing a folder pauses it for a few seconds while StackMini saves its memory, then it carries on. New folders are mounted at <code>/mnt/&lt;name&gt;</code>. Needs the guest agent.</div>'
    : running ? `<div class="hint">Shut the VM down to change shared folders: ${liveWhy}.</div>` : '';
  return `<div class="card stack" id="shares-card">
    <h2 class="u-h2">Shared folders</h2>
    <div class="hint">Folders on the host that this VM can open directly. ${howTo}</div>
    ${liveNote}
    ${shares.length ? `<table><tbody>${shares.map((sh) => `<tr>
      <td><b class="mono">${esc(sh.tag)}</b>${sh.readonly ? ' <span class="tag">read-only</span>' : ''}<div class="hint mono u-break-all">${esc(sh.path)}</div></td>
      <td class="u-right u-nowrap">
        ${!win && !mac ? `<button class="btn small" data-mount="${esc(sh.tag)}" ${running ? '' : 'disabled title="Start the VM first"'}>Mount in VM</button>` : ''}
        <button class="btn small danger" data-unshare="${esc(sh.tag)}" ${stoppedOnly}>Remove</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="hint">No shared folders yet.</div>'}
    <div class="share-add">
      <input name="share-tag" placeholder="Name, e.g. projects" maxlength="31" ${locked ? 'disabled' : ''}>
      <input name="share-path" placeholder="Folder on the host, e.g. /Users/you/Projects" data-browse="dir" data-browse-title="Folder to share with the VM" ${locked ? 'disabled' : ''}>
      <label class="check"><input type="checkbox" name="share-ro" ${locked ? 'disabled' : ''}> Read-only</label>
      <button class="btn small primary" id="share-add" ${stoppedOnly}>Add folder</button>
    </div>
  </div>`;
}

function bindShares(v, vm, id) {
  const card = $('#shares-card', v);
  if (!card) return;
  const running = !!vm.status?.running;
  const save = async (btn, shares, msg) => {
    const r = await act(btn, () => api('PATCH', `/api/vms/${id}`, { shares }), null);
    if (!r) return viewVm(id);
    const live = r.sharesLive;
    if (live?.warning) toast(live.warning, 'err');
    else if (live) {
      const added = (live.added || []).map((a) => (a.error ? `${a.tag}: ${a.error}` : `${a.tag} at ${a.mountpoint}`));
      toast(`${added.length ? `Mounted ${added.join(', ')}` : 'Shared folder removed'} (VM paused ${live.seconds} s)`, added.some((x) => /: /.test(x)) ? 'err' : 'ok');
    } else toast(msg, 'ok');
    viewVm(id);
  };
  $('#share-add', card).onclick = (e) => {
    const tag = $('[name=share-tag]', card).value.trim();
    const p = $('[name=share-path]', card).value.trim();
    if (!tag || !p) return toast('Enter a name and a folder path', 'err');
    save(e.target, [...(vm.shares || []), { tag, path: p, readonly: $('[name=share-ro]', card).checked }], running ? 'Shared folder added' : 'Shared folder added. Start the VM to use it');
  };
  $$('[data-unshare]', card).forEach((b) => (b.onclick = () => {
    if (!confirm(`Stop sharing "${b.dataset.unshare}" with this VM? The folder itself is not touched.${running ? ' The VM pauses for a few seconds; programs using the folder must be closed first.' : ''}`)) return;
    save(b, (vm.shares || []).filter((x) => x.tag !== b.dataset.unshare), 'Shared folder removed');
  }));
  $$('[data-mount]', card).forEach((b) => (b.onclick = async () => {
    const r = await act(b, () => api('POST', `/api/vms/${id}/shares/${encodeURIComponent(b.dataset.mount)}/mount`, {}), null);
    if (r) toast(r.already ? `Already mounted at ${r.mountpoint}` : `Mounted at ${r.mountpoint} (and at every boot)`, 'ok');
  }));
}

// ---------------- USB passthrough ----------------
const usbKey = (d) => `${d.vendorId}:${d.productId}`;

function usbCard(vm) {
  if (vm.engine !== 'qemu' || vm.template) return '';
  return `<div class="card stack" id="usb-card">
    <h2 class="u-h2">USB devices</h2>
    <div class="hint">Hand a USB device plugged into the host to this VM. While the VM has it, the host can't use it.
      Eject drives on the host first. On a Mac, drives (even ejected ones) and other devices macOS itself is using (keyboards, mice, built-in ones, wired Xbox controllers) need USB capture and "At every start", explained below.</div>
    <div id="usb-rows"><div class="hint">Looking for devices…</div></div>
    <div><button class="btn small" id="usb-refresh">Refresh</button></div>
  </div>`;
}

/** macOS: explain USB capture when it matters (controllers, or it's already on). */
function captureHint(host, devices) {
  const cap = host.capture || {};
  if (!cap.supported) return '';
  if (cap.enabled) {
    return `<div class="hint u-mt8">🔓 <b>USB capture is on:</b> devices ticked "At every start" are taken from macOS when the VM starts,
      even ones macOS is using, such as wired Xbox controllers. Plug them in before starting the VM.</div>`;
  }
  if (!devices.some((d) => d.kind === 'gamepad')) {
    return `<div class="hint u-mt8">USB capture is off. To pass through devices macOS is using, run
      <code>./runner/scripts/enable-usb-capture-macos.sh</code> on the Mac (see the README for the trade-off).</div>`;
  }
  return `<div class="hint u-mt8">🎮 <b>Wired Xbox controller?</b> macOS 15 and later use it themselves, so attaching it fails.
    Either plug in an <b>Xbox Wireless Adapter</b> instead (macOS has no driver for it, so it attaches normally), or turn on USB capture:
    run <code>./runner/scripts/enable-usb-capture-macos.sh</code> on the Mac, tick "At every start" and restart the VM.</div>`;
}

async function bindUsb(v, vm, id) {
  const card = $('#usb-card', v);
  if (!card) return;
  const rows = $('#usb-rows', card);
  const running = !!vm.status?.running;
  $('#usb-refresh', card).onclick = () => bindUsb(v, vm, id);
  let host, live;
  try {
    [host, live] = await Promise.all([api('GET', '/api/usb/devices'), running ? api('GET', `/api/vms/${id}/usb`) : []]);
  } catch (e) {
    rows.innerHTML = `<div class="error">${esc(e.message)}</div>`;
    return;
  }
  const saved = vm.usb || [];
  const isSaved = (d) => saved.some((x) => usbKey(x) === usbKey(d));
  const liveOf = (d) => live.find((x) => x.attached && usbKey(x) === usbKey(d));
  // Host devices first, then saved devices that aren't plugged in right now.
  const missing = saved.filter((x) => !host.devices.some((d) => usbKey(d) === usbKey(x))).map((x) => ({ ...x, missing: true }));
  const all = [...host.devices, ...missing];
  rows.innerHTML = all.length ? `<table><tbody>${all.map((d, i) => {
    const on = !d.missing && running && liveOf(d);
    const state = d.missing ? '<span class="tag">not plugged in</span>' : on ? '<span class="tag accent">in this VM</span>'
      : d.macosDriver ? `<span class="tag warn-tag" title="A macOS driver (${esc(d.macosDriver)}) is using it. A VM can only take it with USB capture turned on, at the VM's start.">used by macOS</span>` : '';
    const icon = d.kind ? '🎮 ' : '';
    const btn = d.missing || !running ? ''
      : `<button class="btn small ${on ? '' : 'primary'}" data-usb-live="${i}">${on ? 'Detach' : 'Attach now'}</button>`;
    return `<tr><td><b>${icon}${esc(d.name || 'USB device')}</b> ${state}
        <div class="hint mono">${esc(d.vendor || '')} ${d.vendorId}:${d.productId}</div></td>
      <td class="u-right u-nowrap">${btn}
        <label class="check u-iflex u-ml8" title="Attach this device each time the VM starts, if it's plugged in">
          <input type="checkbox" data-usb-save="${i}" ${isSaved(d) ? 'checked' : ''}> At every start</label></td></tr>`;
  }).join('')}</tbody></table>`
    : `<div class="hint">${esc(host.hint || 'No USB devices found on the host.')}</div>`;
  rows.insertAdjacentHTML('beforeend', captureHint(host, all));

  $$('[data-usb-live]', rows).forEach((b) => (b.onclick = async () => {
    const d = all[+b.dataset.usbLive];
    const on = liveOf(d);
    const r = on
      ? await act(b, () => api('POST', `/api/vms/${id}/usb/detach`, { id: on.id }), `${d.name} detached`)
      : await act(b, () => api('POST', `/api/vms/${id}/usb/attach`, { vendorId: d.vendorId, productId: d.productId, bus: d.bus, addr: d.addr }), `${d.name} is now in the VM`);
    if (r) setTimeout(() => bindUsb(v, vm, id), on ? 700 : 0);
  }));
  $$('[data-usb-save]', rows).forEach((c) => (c.onchange = async () => {
    const d = all[+c.dataset.usbSave];
    const next = c.checked
      ? [...saved, { vendorId: d.vendorId, productId: d.productId, name: d.name || '' }]
      : saved.filter((x) => usbKey(x) !== usbKey(d));
    c.disabled = true;
    try {
      const r = await api('PATCH', `/api/vms/${id}`, { usb: next });
      vm.usb = r.usb || next;
      toast(c.checked ? `${d.name} will be attached at every start` : `${d.name} won't be attached at start`, 'ok');
    } catch (e) {
      toast(e.message, 'err');
      c.checked = !c.checked;
    }
    bindUsb(v, vm, id);
  }));
}

// ---------------- Remote Desktop (Windows) ----------------
function rdpCard(vm) {
  if (vm.engine !== 'qemu' || vm.os !== 'windows' || vm.template) return '';
  const running = !!vm.status?.running;
  const on = !!vm.rdp?.enabled;
  const nat = (vm.network?.mode || 'nat') === 'nat';
  return `<div class="card stack" id="rdp-card">
    <h2 class="u-h2">Remote Desktop</h2>
    <div class="hint">Windows' own remote screen: sharper text, resizes to your window, clipboard and sound. Needs Windows Pro, Enterprise or Education and an account with a password.
      StackMini forwards it to <b>this Mac</b> (127.0.0.1); your network can reach it only if you allow that below. Open it in the browser, or with Microsoft's <a href="https://apps.apple.com/app/windows-app/id1295203466" target="_blank" rel="noopener">Windows App</a>.</div>
    ${!nat ? '<div class="hint">Remote Desktop needs the NAT network for now.</div>' : on
      ? `<div class="hint">Forward: <span class="mono">127.0.0.1:${esc(vm.rdp.port)}</span> on this Mac → port 3389 in Windows.</div>
        <div id="rdp-status" class="hint">${running ? 'Checking…' : 'Start the VM to check it.'}</div>
        <div class="btn-row"><a class="btn small primary" href="/rdp.html?vm=${encodeURIComponent(vm.id)}" target="_blank" rel="noopener" ${running ? '' : 'aria-disabled="true" tabindex="-1"'}>Open in the browser</a>
          <a class="btn small" href="/api/vms/${esc(vm.id)}/rdp/file" download>Download .rdp file</a>
          <button class="btn small" id="rdp-enable" ${running ? '' : 'disabled'}>Turn on in Windows</button>
          <button class="btn small" id="rdp-check" ${running ? '' : 'disabled'}>Check again</button>
          <button class="btn small" id="rdp-off" ${running ? 'disabled title="Shut the VM down first"' : ''}>Turn off</button></div>
        <label class="check"><input type="checkbox" id="rdp-lan" ${vm.rdp.lan ? 'checked' : ''}> Allow Remote Desktop from my network</label>
        <div class="hint" id="rdp-lan-info">${vm.rdp.lan
          ? `Devices on your network can connect${running ? '' : ' once the VM starts'}. ${running ? 'Checking the address…' : ''}`
          : 'Off: only this Mac can connect. When on, RDP apps on your other devices (Windows App, mstsc) can connect to this Mac\u2019s network address.'}</div>
        ${vm.rdp.lan ? '<div class="hint">⚠️ Windows\u2019 own password and Network Level Authentication are then the only protection. Use a strong Windows password, and only turn this on at home.</div>' : ''}`
      : `<div class="btn-row"><button class="btn small primary" id="rdp-on" ${running ? 'disabled' : ''}>Turn on Remote Desktop</button></div>
        ${running ? '<div class="hint">Shut the VM down to turn it on (it adds a forward to the VM\u2019s network card).</div>' : ''}`}
  </div>`;
}

function bindRdp(v, vm, id) {
  const card = $('#rdp-card', v);
  if (!card) return;
  // on a phone, stay in the same tab: from the Home Screen app, Remote Desktop then fills the screen
  if (matchMedia('(pointer: coarse)').matches) $('a[href^="/rdp.html"]', card)?.removeAttribute('target');
  const toggle = (enabled) => async (e) => {
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, { rdp: { enabled } }), enabled ? 'Remote Desktop forward added' : 'Remote Desktop turned off');
    if (r) viewVm(id);
  };
  if ($('#rdp-on', card)) $('#rdp-on', card).onclick = toggle(true);
  if ($('#rdp-off', card)) $('#rdp-off', card).onclick = toggle(false);
  const lan = $('#rdp-lan', card);
  if (lan) lan.onchange = async () => {
    const on = lan.checked;
    lan.disabled = true;
    try {
      const r = await api('POST', `/api/vms/${id}/rdp/lan`, { on });
      toast(on ? (r.address ? `Open on your network at ${r.address}:${r.port}` : 'Opens on your network when the VM starts') : 'Closed to your network: only this Mac can connect');
    } catch (e) {
      toast(e.message, 'err');
    }
    viewVm(id);
  };
  const status = $('#rdp-status', card);
  if (!status || !vm.status?.running) return;
  const check = async () => {
    status.textContent = 'Checking…';
    try {
      const s = await api('GET', `/api/vms/${id}/rdp`);
      const w = s.windows;
      const lanInfo = $('#rdp-lan-info', card);
      if (lanInfo && s.lan) {
        lanInfo.innerHTML = s.lanAddress
          ? `Devices on your network connect to <span class="mono">${esc(s.lanAddress)}:${esc(s.forward)}</span>. If macOS asks whether QEMU may accept incoming connections, allow it.`
          : 'Not open on your network right now (the Mac had no Wi-Fi or Ethernet address when it tried). Untick and tick again to retry.';
      }
      status.innerHTML = s.reachable
        ? '✅ Remote Desktop answers. Open the .rdp file and sign in with your Windows account.'
        : w?.home
          ? `⚠️ This VM runs Windows Home${w.edition ? ` (${esc(w.edition)})` : ''}, which can't be a Remote Desktop host.`
          : w && !w.on
            ? 'Remote Desktop is off in Windows. Click <b>Turn on in Windows</b> (needs the guest agent from the virtio-win guest tools).'
            : w ? 'On in Windows, but not answering yet. Give Windows a minute after it boots.'
              : 'Not answering. Windows may still be booting, or Remote Desktop is off in Windows (Settings → System → Remote Desktop).';
    } catch (e) {
      status.innerHTML = `⚠️ ${esc(e.message)}`;
    }
  };
  $('#rdp-check', card).onclick = check;
  $('#rdp-enable', card).onclick = async (e) => {
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/rdp/enable`), 'Remote Desktop turned on in Windows');
    if (r) setTimeout(check, 2000);
  };
  check();
}

// ---------------- Windows 3D driver ----------------
function gpuDriverCard(vm) {
  if (vm.engine !== 'qemu' || vm.os !== 'windows' || !['vulkan', 'neptune'].includes(vm.gpu3d) || vm.template) return '';
  return `<div class="card stack" id="gpu-card">
    <h2 class="u-h2">3D driver (experimental)</h2>
    <div class="hint">Windows needs the test-signed <b>viogpu3d</b> driver for 3D (${esc(GPU3D_LABEL[vm.gpu3d])}).
      StackMini downloads it from <a href="https://github.com/milesbuckton/kvm-guest-drivers-windows/releases/latest" target="_blank" rel="noopener">kvm-guest-drivers-windows</a>,
      checks its SHA-256, and installs it through the guest agent: it trusts the driver's test certificate, turns on Windows <b>test signing</b>
      (a "Test Mode" watermark appears) and turns off hibernation and Fast Startup, which the driver doesn't survive.
      Needs the virtio-win guest tools in Windows. Alpha software: it can hang or crash Windows.</div>
    <div id="gpu-status" class="hint">${vm.status?.running ? 'Checking…' : 'Start the VM to check or install the driver.'}</div>
    <div class="btn-row"><button class="btn small primary" id="gpu-install" ${vm.status?.running ? '' : 'disabled'}>Install 3D driver and restart Windows</button>
      <button class="btn small" id="gpu-check" ${vm.status?.running ? '' : 'disabled'}>Check again</button></div>
  </div>`;
}

async function bindGpuDriver(v, vm, id) {
  const card = $('#gpu-card', v);
  if (!card || !vm.status?.running) return;
  const status = $('#gpu-status', card);
  const check = async () => {
    status.textContent = 'Checking…';
    try {
      const s = await api('GET', `/api/vms/${id}/gpu-driver`);
      status.innerHTML = s.active
        ? `✅ The 3D driver is running${s.adapter ? ` (${esc(s.adapter)})` : ''}.`
        : s.rebootNeeded
          ? '🔄 Installed, but Windows needs a restart before the 3D driver loads. Restart Windows from the Start menu (not Shut down: Fast Startup must stay off).'
          : `Not installed yet${s.adapter ? `; Windows is using "${esc(s.adapter)}"` : ''}.`;
    } catch (e) {
      status.innerHTML = `⚠️ ${esc(e.message)}`;
    }
  };
  $('#gpu-check', card).onclick = check;
  $('#gpu-install', card).onclick = async (e) => {
    if (!confirm('Install the experimental 3D driver?\n\nThis turns on Windows test signing (so Windows loads test-signed drivers) and restarts Windows when it\'s done. Save your work in the VM first.')) return;
    status.textContent = 'Downloading the driver and installing it in Windows. This can take a few minutes…';
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/gpu-driver`, { reboot: true }), null);
    if (r) {
      status.innerHTML = '✅ Installed. Windows is restarting; once it\'s back, click <b>Check again</b>.';
      toast('3D driver installed; Windows is restarting', 'ok');
    } else {
      check();
    }
  };
  check();
}

function bindBackupRows(root, reload) {
  $$('[data-brestore]', root).forEach((b) => (b.onclick = async () => {
    const name = prompt('Name for the restored VM (your existing VM is not touched)', `${b.dataset.bname} (restored)`);
    if (!name) return;
    const r = await act(b, () => api('POST', '/api/backups/restore', { path: b.dataset.brestore, name }), 'Restoring…');
    if (r) location.hash = `#/vm/${r.id}`;
  }));
  $$('[data-bdel]', root).forEach((b) => (b.onclick = async () => {
    if (!confirm('Delete this backup permanently?')) return;
    await act(b, () => api('DELETE', `/api/backups?path=${encodeURIComponent(b.dataset.bdel)}`), 'Backup deleted');
    reload();
  }));
}

// ---------------- VM detail ----------------
async function viewVm(id) {
  const v = $('#view');
  v.innerHTML = '<div class="hint">Loading…</div>';
  state.isos = (await api('GET', '/api/isos').catch(() => ({ isos: [] }))).isos;
  let vm;
  try { vm = await api('GET', `/api/vms/${id}`); } catch (e) { v.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }

  const drawHead = () => {
    const st = statusOf(vm);
    $('#vm-head').innerHTML = `
      <div class="u-flex u-gap14 u-items-center u-minw0">
        <div class="os-badge os-${vm.os}">${OS_ICON[vm.os]}</div>
        <div class="u-minw0"><h1 class="u-break-word">${esc(vm.name)}</h1>
        <div class="sub">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch]} · <span class="status ${st.cls} u-m0"><span class="dot"></span>${st.label}</span>
        ${vm.status?.running && vm.status?.pid ? `<span class="tag">pid ${vm.status.pid}</span>` : ''}
        ${vm.isolated ? '<span class="tag warn-tag" title="Cut off from this Mac, your network and the internet, for files you don\'t trust. It can\'t be turned off.">isolated</span>' : ''}
        ${vm.network?.mode === 'bridged' && vm.status?.running ? `<span class="tag accent">${vm.status.ip ? `IP ${esc(vm.status.ip)}` : vm.status.ipUnconfirmed ? `IP ${esc(vm.status.ipUnconfirmed)} (not answering)` : vm.status.addressUnseen ? 'IP not found' : 'looking for IP…'}</span>` : ''}
        ${vm.status?.backup ? `<span class="tag warn-tag">${esc(vm.status.backup.phase)} ${Math.round(vm.status.backup.progress)}%</span>` : ''}</div></div>
      </div>
      <div class="btn-row">${vm.template ? '<button class="btn small primary" id="head-deploy">Deploy from template</button>' : vmActions(vm, { full: true })}${vm.status?.running && vm.engine === 'qemu' ? '<button class="btn small" data-act="reset">Reset</button>' : ''}
        ${vm.status?.running && vm.engine === 'qemu' && (vm.network?.mode || 'nat') !== 'none' ? `<button class="btn small" id="cable" title="Plug the VM's network cable in or pull it out, without changing its settings">${vm.status.cableConnected === false ? '🔌 Plug in cable' : '✂️ Unplug cable'}</button>` : ''}</div>
      ${vm.status?.addressUnseen ? `<div class="hint u-basis-full">${esc(addressUnseenHint(vm))}</div>` : ''}
      ${vm.status?.suspended ? '<div class="hint u-basis-full">Suspended: its memory is saved on disk. <b>Resume</b> carries on exactly where it was. Hardware, disc and disk changes wait until it has been resumed and shut down.</div>' : ''}`;
    bindVmActions($('#vm-head'), vm, refresh);
    if ($('#head-deploy')) $('#head-deploy').onclick = () => deployModal(vm);
    if ($('#cable')) $('#cable').onclick = async (e) => {
      const connected = vm.status.cableConnected === false;
      const r = await act(e.target, () => api('POST', `/api/vms/${id}/cable`, { connected }), connected ? 'Network cable plugged in' : 'Network cable unplugged');
      if (r) { vm = r; drawHead(); }
    };
  };
  const refresh = async () => {
    const wasPending = !!vm.status?.pending;
    const wasRunning = !!vm.status?.running;
    const wasBackingUp = !!vm.status?.backup;
    try { vm = await api('GET', `/api/vms/${id}`, undefined, { timeoutMs: REFRESH_TIMEOUT }); } catch { return; } // the strip says it when the connection is gone
    checkRunner([vm]);
    if (wasPending && !vm.status?.pending) return viewVm(id);
    if ($('#storage-card')) drawStorage();
    if (wasBackingUp && !vm.status?.backup) { loadBackups(); lastLine(); }
    if ($('#vm-head')) drawHead();
    if (wasRunning !== !!vm.status?.running) { loadSnaps(); drawDrives(); }
  };

  v.innerHTML = `
    <div class="page-head" id="vm-head"></div>
    ${vm.os === 'macos' && vm.status?.install === 'creating' ? `<div class="info u-mb16">macOS is being installed. Progress is shown in the log below.</div>` : ''}
    ${vm.status?.noAddress ? `<div class="warn u-mb16">${esc(noAddressHint(vm))}</div>` : ''}
    ${vm.os === 'macos' && vm.status?.install === 'error' ? `<div class="warn u-mb16">Install failed: ${esc(vm.status.installError)}. Delete this VM and try again.</div>` : ''}
    ${vm.status?.pending && vm.status.pending.stage !== 'error' ? `<div class="info u-mb16">Setting up: ${esc(statusOf(vm).label)}. This page updates automatically.</div>` : ''}
    ${vm.status?.pending?.stage === 'error' ? `<div class="warn u-mb16">Setup failed: ${esc(vm.status.pending.error)}</div>` : ''}
    ${vm.status?.startError ? `<div class="warn u-mb16">The last start failed: ${esc(vm.status.startError)}</div>` : ''}
    ${vm.rosetta ? `<div class="info u-mb16"><b>x86 apps (Rosetta).</b> This ARM64 Linux VM runs x86_64 programs and <span class="mono">linux/amd64</span> containers (for example <span class="mono">docker run --platform linux/amd64 …</span>) through Apple's Rosetta, at close to native speed.
      It runs on Virtualization.framework, so it has no snapshots while running, USB, shared folders, port forwards, extra disks or network cards, file copy, sound or 3D. SSH to it from this Mac at its own address${vm.status?.ip ? ` (<span class="mono">${esc(vm.status.ip)}</span>)` : ''}. A VPN app on the Mac can keep it off the network (NAT); bridged networking avoids that.</div>` : ''}
    ${vm.template ? `<div class="info u-mb16"><b>This is a template.</b> It can't be started; deploy new VMs from it instead. Its disk is locked read-only so linked VMs stay valid.
      <div class="btn-row u-mt10"><button class="btn small primary" id="tpl-deploy">Deploy</button><button class="btn small" id="tpl-off">Convert back to a VM</button></div></div>` : ''}
    ${vm.baseTemplate ? `<div class="hint u-linked">Linked to template <a href="#/vm/${vm.baseTemplate}">${esc(state.tplName || 'template')}</a>: its disk only stores changes on top of it.</div>` : ''}
    ${sshCommand(vm) ? `<div class="card ssh-card"><div><b>Connect over SSH</b><div class="hint">${vm.network?.mode === 'bridged' || (vm.engine === 'tart' && vm.os === 'linux') ? 'At the VM\u2019s own address' : 'Forwarded from the host'}${vm.cloudInit ? `; logs in as <code>${esc(vm.cloudInit.username)}</code>` : ''}. Give cloud-init ~30s after first boot.</div></div>
      <div class="ssh-line"><code>${esc(sshCommand(vm))}</code><button class="btn small" id="copy-ssh">Copy</button></div></div>` : ''}
    <div class="grid2 u-items-start">
      <form class="card stack" id="settings">
        <h2 class="u-h2">Settings</h2>
        <label>Name<input name="name" value="${esc(vm.name)}" maxlength="64"></label>
        ${vm.os === 'windows' && vm.arch === 'x86_64' ? `<label>Windows version<select name="winVersion">${opt(...WIN_VERSIONS, vm.winVersion || '11')}</select>
          <span class="hint">Windows 7 and older get older PC hardware that they have drivers for (an IDE disk, for example).</span></label>` : ''}
        ${hardwareFields(vm, { isNew: false })}
        <label class="check"><input type="checkbox" name="autostart" ${vm.autostart ? 'checked' : ''}> Start automatically when the Mac boots</label>
        <label>Notes<textarea name="notes" rows="3" maxlength="10000" placeholder="Password hints, IPs, what this VM is for…">${esc(vm.notes || '')}</textarea></label>
        <label>Tags<input name="tags" value="${esc((vm.tags || []).join(', '))}" placeholder="e.g. dev, games, test" autocomplete="off">
          <span class="hint">Separate with commas. Click a tag on the Machines page to show only those VMs.</span></label>
        <div class="hint">Hardware changes apply the next time the VM starts and require it to be stopped. Disks can grow but not shrink (grow the partition inside the guest afterwards).</div>
        <div class="btn-row"><button class="btn primary" type="submit">Save changes</button></div>
      </form>
      <div class="stack">
        <div class="card stack">
          <h2 class="u-h2">Logs</h2>
          <div class="btn-row" id="log-tabs"></div>
          <pre class="log" id="log">Loading…</pre>
        </div>
        <div class="card stack">
          <div class="u-between u-gap8">
            <h2 class="u-h2">Snapshots</h2>
            <div class="btn-row">${vm.template ? '' : '<button class="btn small" id="make-tpl">Make template…</button>'}<button class="btn small" id="clone">Clone…</button><button class="btn small primary" id="snap-take">Take snapshot</button></div>
          </div>
          <div class="hint" id="snap-hint">${vm.engine === 'qemu' ? 'Snapshots save the disks (and UEFI settings) so you can roll back. Taken while the VM runs, a snapshot also saves its memory: restoring it puts the VM back exactly where it was, running.' : 'Snapshots save the disk so you can roll back. Shut the VM down to take, restore or delete them.'}</div>
          <div id="snap-list"></div>
        </div>
        <div class="card stack" id="backup-card">
          <div class="u-between u-gap8">
            <h2 class="u-h2">Backups</h2>
            <button class="btn small primary" id="backup-now">Back up now</button>
          </div>
          <div class="hint">Saved to <code id="backup-dest">…</code> (change it in Settings). Running VMs are backed up live without pausing them.</div>
          ${vm.template ? '' : `<div class="grid3 backup-policy">
            <label>Schedule<select name="bschedule">${opt(['off', 'Off'], ['daily', 'Daily'], ['weekly', 'Weekly'], vm.backup?.schedule || 'off')}</select></label>
            <label class="b-time">At<input type="time" name="btime" value="${esc(vm.backup?.time || '03:00')}"></label>
            <label class="b-keep">Keep last<input type="number" name="bkeep" min="1" max="365" value="${vm.backup?.keep || 7}"></label>
            <label class="b-day">On<select name="bweekday">${WEEKDAYS.map((d, i) => `<option value="${i}" ${(vm.backup?.weekday ?? 0) === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
          </div>
          <div class="btn-row"><button class="btn small" id="backup-save">Save schedule</button><span class="hint" id="backup-last"></span></div>`}
          <div id="backup-list"></div>
        </div>
        ${vm.engine === 'qemu' && !vm.template ? '<div class="card stack" id="drives-card"></div>' : ''}
        ${vm.template ? '' : sharesCard(vm)}
        ${vm.template ? '' : '<div class="card stack" id="links-card"></div>'}
        ${usbCard(vm)}
        ${rdpCard(vm)}
        ${gpuDriverCard(vm)}
        ${vm.engine === 'qemu' ? '<div class="card stack" id="storage-card"></div>' : ''}
        <div class="card stack">
          <h2 class="u-h2">Danger zone</h2>
          <div class="hint">${vm.engine === 'tart' ? 'Deleting removes the VM and its disk permanently.' : 'Deleted machines stay in <a href="#/settings">Settings → Recently deleted</a> for 7 days, where you can restore them, unless you choose to delete permanently.'} ISOs in the library are kept.</div>
          <div><button class="btn danger" id="delete">Delete machine…</button></div>
        </div>
      </div>
    </div>`;
  drawHead();
  setupPortForwards(v, vm.portForwards);
  setupNics(v, vm.nics);
  setupNetworkToggle(v);
  const hwRoot = $('[name=gpu3d]', v)?.closest('form, .card, details') || v;
  hwRoot.dataset.os = vm.os;
  hwRoot.dataset.arch = vm.arch;
  bindGpu3d(hwRoot);

  if ($('#copy-ssh')) $('#copy-ssh').onclick = (e) => copyText(sshCommand(vm), e.target);
  if (vm.baseTemplate) api('GET', `/api/vms/${vm.baseTemplate}`).then((t) => { state.tplName = t.name; const a = $(`a[href="#/vm/${vm.baseTemplate}"]`); if (a) a.textContent = t.name; }).catch(() => {});
  if ($('#tpl-deploy')) $('#tpl-deploy').onclick = () => deployModal(vm);
  if ($('#tpl-off')) $('#tpl-off').onclick = async (e) => {
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/template`, { on: false }), 'Converted back to a VM');
    if (r) viewVm(id);
  };
  if ($('#make-tpl')) $('#make-tpl').onclick = async (e) => {
    if (!confirm(`Turn "${vm.name}" into a template?\n\nIts disk becomes read-only and it can no longer be started; you deploy new VMs from it instead. Shut it down first.${vm.os === 'windows' ? '\n\nFor Windows, run sysprep /generalize /oobe /shutdown first.' : ''}`)) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/template`, { on: true }), 'Now a template');
    if (r) viewVm(id);
  };

  // ---- discs and extra disks ----
  const drawDrives = () => {
    const box = $('#drives-card');
    if (!box) return;
    const st = vm.status || {};
    const running = !!st.running;
    const locked = running || !!st.suspended || !!st.pending;
    const slot = (key, label) => `<div class="drive-row" data-slot="${key}">
        <div><b>${label}</b><div class="hint">${vm[key] ? `💿 ${esc(vm[key])}` : 'Empty'}</div></div>
        <div class="btn-row"><select data-iso aria-label="Disc for the ${label.toLowerCase()}">${isoOptions('', { none: 'Choose a disc…' })}</select>
          <button class="btn small" data-insert ${st.suspended ? 'disabled' : ''}>${vm[key] ? 'Change' : 'Insert'}</button>
          <button class="btn small" data-eject ${vm[key] && !st.suspended ? '' : 'disabled'}>Eject</button></div></div>`;
    const disks = vm.disks || [];
    box.innerHTML = `<h2 class="u-h2">Drives &amp; disks</h2>
      <div class="hint">${running ? 'Discs change right away, like opening the tray. Disks can be added or removed while the VM is shut down.' : 'Discs and disks you add here are used the next time the VM starts.'}</div>
      ${slot('iso', 'CD drive 1 (installer)')}
      ${slot('extraIso', 'CD drive 2')}
      <div class="drive-row"><div><b>Boot disk</b><div class="hint">${vm.diskGB} GB · disk.qcow2 (change its size in Settings)</div></div></div>
      ${disks.map((d) => `<div class="drive-row" data-disk="${d.id}">
        <div><b>Disk ${esc(d.id.slice(1))}</b><div class="hint">${d.sizeGB} GB${d.source ? ` · copied from ${esc(d.source)}` : ''} · disk-${esc(d.id)}.qcow2</div></div>
        <div class="btn-row"><button class="btn small" data-grow ${locked ? 'disabled' : ''}>Grow…</button>
          <button class="btn small danger" data-rmdisk ${locked ? 'disabled' : ''}>Remove…</button></div></div>`).join('')}
      ${disks.length < 8 ? `<details class="add-disk"><summary>+ Add a disk</summary><div class="stack u-mt8">
        <div class="grid2"><label>Size (GB)<input type="number" name="newDiskGB" min="1" max="4096" value="16"></label>
          <label>Start from<select name="newDiskSource">${isoOptions('', { none: 'An empty disk', kind: 'disk' })}</select></label></div>
        <div class="hint">An image from the ISO library is copied, so the original stays untouched, and enlarged to this size if it's smaller. Linux sees the disk as <code>/dev/vdb</code> (or <code>nvme1n1</code>); format it before use. In Windows, set it up in Disk Management.</div>
        <div><button class="btn small primary" id="add-disk" ${locked ? 'disabled' : ''}>Add disk</button>${locked ? ' <span class="hint">Shut the VM down first.</span>' : ''}</div></div></details>` : ''}`;
    const update = (r) => {
      if (!r) return;
      vm = r;
      // keep the Settings form in step, so saving it doesn't put the old disc back
      for (const k of ['iso', 'extraIso']) {
        const sel = $(`#settings [name=${k}]`);
        if (sel) sel.value = vm[k] || '';
      }
      drawDrives();
    };
    $$('[data-slot]', box).forEach((row) => {
      const key = row.dataset.slot;
      $('[data-insert]', row).onclick = async (e) => {
        const iso = $('[data-iso]', row).value;
        if (!iso) return toast('Choose a disc first', 'err');
        update(await act(e.target, () => api('PATCH', `/api/vms/${id}`, { [key]: iso }), running ? `Inserted ${iso}` : `${iso} will be in the drive at the next start`));
      };
      $('[data-eject]', row).onclick = async (e) => update(await act(e.target, () => api('PATCH', `/api/vms/${id}`, { [key]: null }), 'Ejected'));
    });
    $$('[data-disk]', box).forEach((row) => {
      const d = disks.find((x) => x.id === row.dataset.disk);
      $('[data-grow]', row).onclick = async (e) => {
        const size = prompt(`New size for disk ${d.id.slice(1)} in GB (now ${d.sizeGB} GB; disks can only grow):`, String(d.sizeGB * 2));
        if (!size) return;
        update(await act(e.target, () => api('PATCH', `/api/vms/${id}/disks/${d.id}`, { sizeGB: parseInt(size, 10) }), 'Disk grown. Extend the partition inside the guest.'));
      };
      $('[data-rmdisk]', row).onclick = async (e) => {
        if (!confirm(`Remove disk ${d.id.slice(1)} (${d.sizeGB} GB) from "${vm.name}"?\n\nIts contents are deleted permanently.`)) return;
        update(await act(e.target, () => api('DELETE', `/api/vms/${id}/disks/${d.id}`), 'Disk removed'));
      };
    });
    if ($('#add-disk', box)) $('#add-disk', box).onclick = async (e) => {
      const source = $('[name=newDiskSource]', box).value || null;
      e.target.textContent = source ? 'Copying…' : 'Adding…';
      update(await act(e.target, () => api('POST', `/api/vms/${id}/disks`, { sizeGB: parseInt($('[name=newDiskGB]', box).value, 10), source }), 'Disk added'));
    };
  };
  drawDrives();

  // ---- storage: where the VM lives, move, compact, export ----
  const drawStorage = () => {
    const box = $('#storage-card');
    if (!box) return;
    const st = vm.status || {};
    const loc = st.location;
    const busy = !!st.running || !!st.pending || !!st.suspended;
    const ex = vm.exportJob;
    const enc = st.encryption || { encrypted: false };
    const mig = vm.migration;
    box.innerHTML = `<h2 class="u-h2">Storage &amp; export</h2>
      <div class="drive-row"><div class="u-minw0"><b>Folder</b><div class="hint mono u-break-all">${loc ? esc(loc.path) : '…'}</div>
        ${loc && !loc.available ? '<div class="error">Not available. Is its drive connected?</div>' : ''}</div>
        <div class="btn-row"><button class="btn small" id="vm-move" ${busy ? 'disabled' : ''}>Move…</button></div></div>
      ${vm.lastMove && !vm.lastMove.ok ? `<div class="error">Moving failed: ${esc(vm.lastMove.error)}</div>` : ''}
      <div class="drive-row"><div><b>Compact disks</b><div class="hint">Gives back the space of files deleted in the VM. Run <code>sudo fstrim -av</code> (Linux) or Optimize Drives (Windows) in the VM first. Disks with snapshots are skipped.</div></div>
        <div class="btn-row"><button class="btn small" id="vm-compact" ${busy || vm.template ? 'disabled' : ''}>Compact</button></div></div>
      <div class="drive-row"><div><b>Export appliance</b><div class="hint">Saves the VM as an <code>.ova</code> file in the image library, which VirtualBox, VMware and StackMini can import.</div>
        ${ex?.state === 'running' ? `<div class="hint">Exporting ${esc(ex.file)}…</div>` : ''}
        ${ex?.state === 'done' ? `<div class="hint">Exported <a href="/api/isos/${encodeURIComponent(ex.file)}/download">${esc(ex.file)}</a> (${fmtBytes(ex.size)})</div>` : ''}
        ${ex?.state === 'error' ? `<div class="error">Export failed: ${esc(ex.error)}</div>` : ''}</div>
        <div class="btn-row"><button class="btn small" id="vm-export" ${busy || ex?.state === 'running' ? 'disabled' : ''}>Export…</button></div></div>
      <div class="drive-row"><div><b>Encryption</b><div class="hint">${!enc.encrypted
        ? 'Off. Encrypting protects the disks and TPM with a password (AES-256), like VMware and VirtualBox. Without the password the VM can\'t be opened, so keep it safe.'
        : `On (AES-256). ${enc.locked ? '🔒 Locked: you\'ll be asked for the password when the VM starts.' : '🔓 Unlocked until you lock it or the runner restarts.'} Encrypted VMs can't be suspended or take live snapshots.`}</div></div>
        <div class="btn-row">${!enc.encrypted
          ? `<button class="btn small" id="vm-encrypt" ${busy || vm.template ? 'disabled' : ''}>Encrypt…</button>`
          : `${enc.locked ? '<button class="btn small" id="vm-unlock">Unlock…</button>' : '<button class="btn small" id="vm-lock">Lock</button>'}
             <button class="btn small" id="vm-pw" ${busy ? 'disabled' : ''}>Change password…</button>
             <button class="btn small" id="vm-decrypt" ${busy ? 'disabled' : ''}>Remove encryption…</button>`}</div></div>
      <div class="drive-row"><div><b>Live migration</b> <span class="tag warn-tag">Experimental</span><div class="hint">Tested between two StackMinis on one Mac, not yet between two real Macs: keep a backup first. Moves the running VM to another Mac running StackMini (like vMotion), with a short pause while its memory is copied. The other Mac needs the same kind of chip and QEMU version.</div>
        ${mig?.state === 'running' ? `<div class="hint">Migrating to ${esc(mig.to)}: ${esc(st.migration?.phase || mig.phase || 'starting')}${st.migration?.pct ? ` (${st.migration.pct}%)` : ''}…</div>` : ''}
        ${mig?.state === 'done' ? `<div class="hint">Moved to <a href="${esc(mig.to)}" target="_blank" rel="noopener">${esc(mig.to)}</a> on ${new Date(mig.at).toLocaleString()}. This copy is out of date: don't start it, delete it when you've checked the VM there.</div>` : ''}
        ${mig?.state === 'error' ? `<div class="error">Migration failed: ${esc(mig.error)}</div>` : ''}</div>
        <div class="btn-row"><button class="btn small" id="vm-migrate" ${!st.running || mig?.state === 'running' ? 'disabled' : ''}>Migrate…</button></div></div>
      ${busy && !st.pending ? '<div class="hint">Shut the VM down to move, compact, export or change its encryption.</div>' : ''}`;
    $('#vm-migrate', box).onclick = () => {
      const m = modal(`Migrate ${vm.name} to another Mac`, `<form class="stack" id="mig-form">
        <p class="hint u-m0">The VM keeps running while its disks and memory are copied (encrypted) to the other Mac, then continues there after a pause of well under a second. If anything fails, it keeps running here.</p>
        <label>Other Mac's StackMini address<input name="url" placeholder="http://mac-mini.local:8080" required value="${esc(localStorage.getItem('vmm-migrate-url') || '')}"></label>
        <label>API token made on the other Mac <span class="hint">(Settings → API tokens there)</span><input name="token" type="password" autocomplete="off" placeholder="vmm_…" required></label>
        <label class="check"><input type="checkbox" name="deleteSource"> Delete the copy on this Mac when the move succeeds</label>
        <div class="hint">Both Macs must reach each other on the network. If the Mac's firewall asks whether QEMU may accept incoming connections on the other Mac, allow it.</div>
        <div class="error" id="mig-err"></div></form>`,
        '<button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="mig-go">Migrate</button>');
      $('#mig-go', $('#modal-root')).onclick = async (e) => {
        const f = $('#mig-form', m.root);
        const body = { url: f.url.value.trim(), token: f.token.value.trim(), deleteSource: f.deleteSource.checked };
        e.target.disabled = true;
        try {
          vm = await api('POST', `/api/vms/${id}/migrate`, body);
          localStorage.setItem('vmm-migrate-url', body.url);
          m.close();
          toast('Migration started', 'ok');
          drawHead(); drawStorage();
        } catch (err) {
          $('#mig-err', m.root).textContent = err.message;
          e.target.disabled = false;
        }
      };
    };
    const refreshVm = async () => { vm = await api('GET', `/api/vms/${id}`); drawHead(); drawStorage(); };
    if ($('#vm-encrypt', box)) $('#vm-encrypt', box).onclick = async () => {
      if (await passwordModal(`Encrypt ${vm.name}`, 'Every disk and the TPM are encrypted with this password. <b>If you forget it, the VM can\'t be recovered.</b> Snapshots must be deleted first. This rewrites the disks, so it can take a while for big VMs.',
        [{ name: 'password', label: 'Password (at least 8 characters)', autocomplete: 'new-password', min: 8 }, { name: 'confirm', label: 'Repeat password', autocomplete: 'new-password', min: 8 }], 'Encrypt',
        (x) => api('POST', `/api/vms/${id}/encrypt`, x))) { toast('Encrypted', 'ok'); await refreshVm(); }
    };
    if ($('#vm-unlock', box)) $('#vm-unlock', box).onclick = async () => { if (await unlockVm(id)) await refreshVm(); };
    if ($('#vm-lock', box)) $('#vm-lock', box).onclick = async (e) => {
      if (await act(e.target, () => api('POST', `/api/vms/${id}/lock`), st.running ? 'Locked. The running VM keeps running; it needs the password next time it starts.' : 'Locked')) await refreshVm();
    };
    if ($('#vm-pw', box)) $('#vm-pw', box).onclick = async () => {
      if (await passwordModal(`Change password of ${vm.name}`, '',
        [{ name: 'oldPassword', label: 'Current password', autocomplete: 'current-password' }, { name: 'newPassword', label: 'New password (at least 8 characters)', autocomplete: 'new-password', min: 8 }, { name: 'confirm', label: 'Repeat new password', autocomplete: 'new-password', min: 8 }], 'Change password',
        (x) => api('POST', `/api/vms/${id}/password`, x))) toast('Password changed', 'ok');
    };
    if ($('#vm-decrypt', box)) $('#vm-decrypt', box).onclick = async () => {
      if (await passwordModal(`Remove encryption of ${vm.name}`, 'The disks and TPM are rewritten unencrypted. Snapshots must be deleted first.',
        [{ name: 'password', label: 'Password', autocomplete: 'current-password' }], 'Remove encryption',
        (x) => api('POST', `/api/vms/${id}/decrypt`, x))) { toast('Encryption removed', 'ok'); await refreshVm(); }
    };
    $('#vm-move', box).onclick = async (e) => {
      const def = state.host?.storage?.vmsDir || '';
      const to = await pickPath({ start: loc?.external ? loc.path.replace(/\/[^/]*$/, '') : '/Volumes', title: `Move "${vm.name}" to… (it gets its own subfolder there)`,
        extra: { label: 'Default VM folder', value: '' } });
      if (to === null) return;
      if (!confirm(`Move "${vm.name}" ${to ? `into ${to}` : `back to the default VM folder${def ? ` (${def})` : ''}`}?\n\nNow in: ${loc?.path || '?'}`)) return;
      const r = await act(e.target, () => api('POST', `/api/vms/${id}/move`, { location: to.trim() || null }), 'Moving… This page updates when it is done.');
      if (r) { vm = r; drawHead(); drawStorage(); }
    };
    $('#vm-compact', box).onclick = async (e) => {
      e.target.textContent = 'Compacting…';
      const r = await act(e.target, () => api('POST', `/api/vms/${id}/compact`));
      if (r) toast(`Compacted: ${fmtBytes(r.compact.savedBytes)} freed${r.compact.disks.some((d) => d.skipped) ? ' (disks with snapshots were skipped)' : ''}`, 'ok');
      drawStorage();
    };
    $('#vm-export', box).onclick = async (e) => {
      const def = `${vm.name.replace(/[^\w.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || vm.id}.ova`;
      const name = prompt('File name for the appliance (saved in the image library)', def);
      if (!name) return;
      const r = await act(e.target, () => api('POST', `/api/vms/${id}/export`, { fileName: name.trim() }), 'Exporting… This can take a few minutes.');
      if (r) { vm = r; drawStorage(); }
    };
  };
  drawStorage();
  drawShareLinks($('#links-card'), vm);

  bindShares(v, vm, id);
  bindUsb(v, vm, id);
  bindRdp(v, vm, id);
  bindGpuDriver(v, vm, id);

  // backups
  const policyUi = () => {
    const sched = $('[name=bschedule]', v)?.value;
    if (!sched) return;
    $$('.b-time, .b-keep', v).forEach((el) => el.classList.toggle('hidden', sched === 'off'));
    $$('.b-day', v).forEach((el) => el.classList.toggle('hidden', sched !== 'weekly'));
  };
  if ($('[name=bschedule]', v)) { $('[name=bschedule]', v).onchange = policyUi; policyUi(); }
  const lastLine = () => {
    const lb = vm.lastBackup;
    const el = $('#backup-last');
    if (!el) return;
    el.innerHTML = !lb ? 'No backup yet.' : lb.ok ? `Last backup ${new Date(lb.at).toLocaleString()} (${fmtBytes(lb.sizeBytes)})` : `<span class="error">Last backup failed: ${esc(lb.error)}</span>`;
  };
  lastLine();
  const loadBackups = async () => {
    const data = await api('GET', '/api/backups').catch((e) => ({ error: e.message }));
    if (!$('#backup-list')) return;
    if (data.error) { $('#backup-list').innerHTML = `<div class="error">${esc(data.error)}</div>`; return; }
    $('#backup-dest').textContent = data.dest;
    $('#backup-list').innerHTML = backupRows(data.backups.filter((b) => b.vmId === id));
    bindBackupRows($('#backup-list'), loadBackups);
  };
  loadBackups();
  $('#backup-now').onclick = (e) => act(e.target, () => api('POST', `/api/vms/${id}/backup`), 'Backup started');
  if ($('#backup-save')) $('#backup-save').onclick = async (e) => {
    const body = { backup: { schedule: $('[name=bschedule]', v).value, time: $('[name=btime]', v).value, keep: parseInt($('[name=bkeep]', v).value, 10), weekday: parseInt($('[name=bweekday]', v).value, 10) } };
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, body), 'Backup schedule saved');
    if (r) vm = r;
  };

  const loadSnaps = async () => {
    const box = $('#snap-list');
    if (!box) return;
    const snaps = await api('GET', `/api/vms/${id}/snapshots`).catch((e) => ({ error: e.message }));
    if (snaps.error) { box.innerHTML = `<div class="error">${esc(snaps.error)}</div>`; return; }
    const running = !!vm.status?.running;
    const live = vm.engine === 'qemu';
    box.innerHTML = snaps.length ? `<table><tbody>${snaps.map((sn) => `<tr><td class="mono">${esc(sn.name)} ${sn.live ? `<span class="tag accent" title="Includes the VM's memory (${fmtBytes(sn.memoryBytes)}): restoring it resumes the VM where it was">with memory</span>` : ''}</td><td class="hint">${new Date(sn.created).toLocaleString()}</td>
      <td class="u-right u-nowrap"><button class="btn small" data-restore="${esc(sn.name)}" data-live="${sn.live ? 1 : 0}" ${running && !(live && sn.live) ? 'disabled title="Shut the VM down to restore a snapshot taken while it was off"' : ''}>Restore</button>
      <button class="btn small danger" data-dsnap="${esc(sn.name)}" ${running && !live ? 'disabled' : ''}>Delete</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="hint">No snapshots yet.</div>';
    $$('[data-restore]', box).forEach((b) => (b.onclick = async () => {
      const isLive = b.dataset.live === '1';
      if (!confirm(`Roll "${vm.name}" back to snapshot "${b.dataset.restore}"? Changes since then will be lost.${isLive && !running ? '\n\nThis snapshot includes memory, so the VM starts and carries on from that moment.' : ''}`)) return;
      const r = await act(b, () => api('POST', `/api/vms/${id}/snapshots/${encodeURIComponent(b.dataset.restore)}/restore`), 'Snapshot restored');
      if (r?.warning) toast(r.warning, 'err');
      if (r?.started) setTimeout(() => openConsole(id), 600);
      refresh();
    }));
    $$('[data-dsnap]', box).forEach((b) => (b.onclick = async () => {
      if (!confirm(`Delete snapshot "${b.dataset.dsnap}"?`)) return;
      await act(b, () => api('DELETE', `/api/vms/${id}/snapshots/${encodeURIComponent(b.dataset.dsnap)}`), 'Snapshot deleted');
      loadSnaps();
    }));
    $('#snap-take').disabled = (running && !live) || !!vm.status?.pending || !!vm.status?.suspended;
    $('#snap-take').textContent = running && live ? 'Take live snapshot' : 'Take snapshot';
    $('#clone').disabled = running || !!vm.status?.pending;
  };
  $('#snap-take').onclick = async (e) => {
    const name = prompt('Snapshot name (letters, numbers, . _ -)', `before-${new Date().toISOString().slice(0, 10)}`);
    if (!name) return;
    const running = !!vm.status?.running;
    if (running) e.target.textContent = 'Saving memory…';
    await act(e.target, () => api('POST', `/api/vms/${id}/snapshots`, { name: name.trim() }), running ? 'Live snapshot saved (with memory)' : 'Snapshot saved');
    loadSnaps();
  };
  $('#clone').onclick = () => {
    const cm = modal(`Clone ${vm.name}`, `<div class="stack">
        <label>Name for the copy<input name="cname" value="${esc(`${vm.name} copy`)}" maxlength="64"></label>
        ${vm.engine === 'qemu' ? locationField() : ''}
        <div class="hint">A full, independent copy. The copy gets its own forwarded ports, hostname and SSH host keys.</div></div>`,
      '<button class="btn" data-close>Cancel</button><button class="btn primary" id="clone-go">Clone</button>');
    $('#clone-go', cm.root).onclick = async (e) => {
      const name = $('[name=cname]', cm.root).value.trim();
      if (!name) return;
      const r = await act(e.target, () => api('POST', `/api/vms/${id}/clone`, { name, location: $('[name=location]', cm.root)?.value.trim() || undefined }), 'Cloning…');
      if (r) { cm.close(); location.hash = `#/vm/${r.id}`; }
    };
  };
  loadSnaps();

  $('#settings').onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: $('[name=name]', e.target).value.trim(), notes: $('[name=notes]', e.target).value, autostart: $('[name=autostart]', e.target).checked,
      tags: $('[name=tags]', e.target).value.split(',').map((t) => t.trim()).filter(Boolean), ...readHardware(e.target) };
    // only when it was changed: older VMs have none saved, and it counts as new hardware
    const ver = $('[name=winVersion]', e.target)?.value;
    if (ver && ver !== (vm.winVersion || '11')) body.winVersion = ver;
    delete body.arch;
    const r = await act($('button[type=submit]', e.target), () => api('PATCH', `/api/vms/${id}`, body), 'Saved');
    if (r) { vm = r; drawHead(); }
  };
  $('#delete').onclick = () => {
    const tart = vm.engine === 'tart';
    const m = modal(`Delete ${vm.name}`, `<div class="stack">
      <div class="hint" id="del-hint"></div>
      <label class="check"><input type="checkbox" name="permanent" ${tart ? 'checked disabled' : ''}> Delete permanently (can't be undone)</label>
      <label>Type the machine name to confirm<input name="confirmName" autocomplete="off" spellcheck="false" placeholder="${esc(vm.name)}"></label>
    </div>`, '<button class="btn" data-close>Cancel</button><button class="btn danger" id="del-go" disabled>Delete</button>');
    const perm = $('[name=permanent]', m.root), typed = $('[name=confirmName]', m.root), go = $('#del-go', m.root);
    const sync = () => {
      $('#del-hint', m.root).textContent = perm.checked
        ? `${vm.name} and its disk are erased right away.${tart ? ' macOS machines live in Tart\'s own storage, so they can\'t go to Recently deleted.' : ''}`
        : `${vm.name} goes to Settings → Recently deleted. You can restore it for 7 days; after that it is erased.`;
      go.textContent = perm.checked ? 'Delete permanently' : 'Delete';
      go.disabled = typed.value !== vm.name;
    };
    perm.onchange = sync;
    typed.oninput = sync;
    sync();
    typed.focus();
    go.onclick = async () => {
      if (typed.value !== vm.name) return;
      const r = await act(go, () => api('DELETE', `/api/vms/${id}${perm.checked ? '?permanent=1' : ''}`), perm.checked ? 'Deleted permanently' : 'Moved to Recently deleted (Settings) for 7 days');
      if (r) { m.close(); location.hash = '#/'; }
    };
  };

  let logKey = null;
  const loadLog = async () => {
    const log = await api('GET', `/api/vms/${id}/log`).catch((err) => ({ error: err.message }));
    if (!$('#log-tabs')) return; // left the page meanwhile
    const keys = Object.keys(log).filter((k) => k !== 'error');
    if (!logKey || !keys.includes(logKey)) logKey = keys.find((k) => log[k]) || keys[0];
    const names = { serial: 'Serial console', command: 'QEMU command', install: 'Install', run: 'Run' };
    $('#log-tabs').innerHTML = keys.map((k) => `<button class="btn small ${k === logKey ? 'primary' : ''}" data-k="${k}">${names[k] || k}</button>`).join('');
    $$('#log-tabs button').forEach((b) => (b.onclick = () => { logKey = b.dataset.k; loadLog(); }));
    const pre = $('#log');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = log.error || log[logKey] || '(empty)';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  loadLog();
  poll(() => { refresh(); loadLog(); }, 4000);
}

// ---------------- sandbox ----------------
const RUN_STATE = {
  queued: ['installing', 'Queued'], preparing: ['installing', 'Packing project'], creating: ['installing', 'Creating VM'],
  booting: ['installing', 'Booting'], copying: ['installing', 'Copying project'], running: ['installing', 'Running'],
  passed: ['running', 'Passed'], failed: ['error', 'Failed'], error: ['error', 'Error'], timeout: ['error', 'Timed out'], cancelled: ['stopped', 'Cancelled'],
};
const fmtDur = (s) => (s == null ? '' : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);

// The fake internet helper (web/src/fakenet.js): isolated VMs on the "fakenet" internal network
// get fake DNS, web and mail answers, and every connection they try is logged.
async function drawFakenet() {
  const box = $('#sbx-fakenet');
  if (!box) return;
  const f = await api('GET', '/api/fake-internet').catch((e) => ({ error: e.message }));
  const intro = `<h2 class="u-h2">Fake internet</h2>
    <div class="hint">For isolated VMs that run files you don't trust. A small helper VM pretends to be the internet: every name resolves, web and mail servers answer with fake replies, and every connection is logged. Nothing reaches the real internet, your Mac or your home network.</div>`;
  const body = f.error ? `<div class="hint">${esc(f.error)}</div>`
    : f.state === 'none' ? `<div class="btn-row"><button class="btn" id="fn-setup">Set up fake internet</button></div>
      <div class="hint">Creates an Ubuntu VM named <b>fake-internet</b>, which needs the internet once to install its tools (a few minutes), then shuts itself down.</div>`
    : f.state === 'setting-up' ? `<div class="hint">⏳ <b>${esc(f.vm.name)}</b> is setting itself up. It shuts down by itself when done; then come back here.</div>`
    : f.state === 'setup-done' ? `<div class="btn-row"><button class="btn primary" id="fn-finish">Finish setup</button></div>
      <div class="hint">Moves <b>${esc(f.vm.name)}</b> to the internal network <code>${esc(f.network)}</code> and isolates it, for good.</div>`
    : `<div class="hint">✅ Ready. To use it: start <b>${esc(f.vm.name)}</b>, and set an isolated VM's network to the internal network <code>${esc(f.network)}</code>. The VM gets an address by DHCP; the helper is <code>${esc(f.address)}</code>.</div>`;
  box.innerHTML = intro + body;
  if ($('#fn-setup')) $('#fn-setup').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet'), 'Setting up the fake internet helper')) drawFakenet(); };
  if ($('#fn-finish')) $('#fn-finish').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet/finish'), 'Fake internet is ready')) drawFakenet(); };
}

async function viewSandbox() {
  const v = $('#view');
  v.innerHTML = '<div class="hint">Loading…</div>';
  const tpls = await api('GET', '/api/sandbox/templates').catch(() => []);
  const last = JSON.parse(localStorage.getItem('vmm-sandbox-form') || '{}');
  const origin = location.origin;
  v.innerHTML = `
    <div class="page-head"><div><h1>Sandbox</h1>
      <div class="sub">Test code in a throwaway VM, so mistakes (yours or an AI assistant's) can't touch your Mac. Each run copies the project into a fresh copy of a template, runs your command, reports pass or fail, and deletes the VM.</div></div></div>
    ${tpls.length ? '' : `<div class="info u-mb16"><b>First, make a sandbox template</b> (once):
      <ol class="u-ol"><li><b>⚡ Quick create</b> an Ubuntu or Debian VM (they come with the guest agent).</li>
      <li>Install what your projects need inside it, e.g. <code>sudo apt install -y git build-essential python3-pip nodejs npm</code>.</li>
      <li>Shut it down, open it and click <b>Make template…</b>. It then appears here.</li></ol></div>`}
    <div class="grid2 u-items-start">
      <form class="card stack" id="sbx-form">
        <h2 class="u-h2">New run</h2>
        <label>Template<select name="template" ${tpls.length ? '' : 'disabled'}>${tpls.map((t) => `<option value="${t.id}" ${t.id === (last.template || tpls.find((x) => x.default)?.id) ? 'selected' : ''}>${esc(t.name)}${t.default ? ' (default)' : ''} · runs as ${esc(t.user)}</option>`).join('') || '<option>No Linux templates yet</option>'}</select></label>
        <div class="grid2">
          <label>Project<select name="srcType">${opt(['folder', 'A folder on this Mac'], ['git', 'A git repository'], last.srcType || 'folder')}</select></label>
          <label class="src-folder">Folder<input name="path" placeholder="/Users/you/code/my-app" value="${esc(last.path || '')}" autocomplete="off" data-browse="dir" data-browse-title="Project folder"></label>
          <label class="src-git">Repository URL<input name="url" placeholder="https://github.com/you/app.git" value="${esc(last.url || '')}" autocomplete="off"></label>
        </div>
        <label class="src-git">Branch, tag or commit (optional)<input name="ref" value="${esc(last.ref || '')}" autocomplete="off"></label>
        <div class="hint src-folder">The folder is copied in; your files on the Mac are never changed. <code>node_modules</code>, <code>.venv</code>, <code>target</code> and caches are skipped, so install dependencies in the command.</div>
        <label>Command<textarea name="command" rows="3" placeholder="npm ci && npm test" spellcheck="false">${esc(last.command || '')}</textarea>
          <span class="hint">Runs with bash in <code>/work</code> as the template's user. Exit code 0 means passed.</span></label>
        <div class="grid3">
          <label>Time limit (min)<input type="number" name="timeoutMin" min="1" max="360" value="${last.timeoutMin || 15}"></label>
          <label>Keep the VM<select name="keep">${opt(['never', 'Never'], ['on-failure', 'If it fails'], ['always', 'Always'], last.keep || 'never')}</select></label>
          <label class="check u-mt22" title="Off: the VM can't reach the internet or your Mac"><input type="checkbox" name="internet" ${last.internet === false ? '' : 'checked'}> Internet</label>
        </div>
        <div class="btn-row"><button class="btn primary" type="submit" ${tpls.length ? '' : 'disabled'}>▶ Run in sandbox</button>
          ${tpls.length > 1 ? '<button class="btn small ghost" type="button" id="sbx-default">Make this template the default</button>' : ''}</div>
      </form>
      <div class="card stack">
        <h2 class="u-h2">Use it from your AI coding tool</h2>
        <div class="hint">Give your assistant this as its test command. It runs the current folder in a sandbox, prints the output and exits with the command's exit code, so the assistant sees failures and fixes them. Create a token under <a href="#/settings">Settings &amp; API</a>.</div>
        <pre class="log u-log-full">export VMM_URL=${esc(origin)}
export VMM_TOKEN=vmm_…   # your API token
node ~/vm-manager/scripts/vmm-sandbox.mjs -- npm test</pre>
        <div class="hint"><b>Aider:</b> <code>aider --auto-test --test-cmd "node ~/vm-manager/scripts/vmm-sandbox.mjs -- pytest -q"</code><br>
          <b>Other tools</b> (Continue, Cline, Open Interpreter…): tell the assistant to run tests only through that command.<br>
          Options: <code>--no-internet</code>, <code>--timeout 600</code>, <code>--template NAME</code>, <code>--keep on-failure</code>, <code>--git URL --ref main</code>. ${origin.startsWith('https') ? 'With a self-signed certificate add <code>VMM_INSECURE=1</code>.' : ''}</div>
      </div>
    </div>
    <div class="card stack u-mt16" id="sbx-fakenet"><h2 class="u-h2">Fake internet</h2><div class="hint">Loading…</div></div>
    <div class="section"><h2>Runs</h2><div class="card" id="sbx-runs"><div class="hint">Loading…</div></div></div>
    <div class="card stack hidden u-mt16" id="sbx-log-card">
      <div class="u-between u-gap8"><h2 class="u-h2" id="sbx-log-title">Log</h2>
        <button class="btn small ghost" id="sbx-log-close">Close</button></div>
      <pre class="log u-mh480" id="sbx-log"></pre>
    </div>`;

  const form = $('#sbx-form');
  const srcUi = () => {
    const git = $('[name=srcType]', form).value === 'git';
    $$('.src-git', form).forEach((el) => el.classList.toggle('hidden', !git));
    $$('.src-folder', form).forEach((el) => el.classList.toggle('hidden', git));
  };
  $('[name=srcType]', form).onchange = srcUi;
  srcUi();
  drawFakenet();
  if ($('#sbx-default')) $('#sbx-default').onclick = (e) => act(e.target, () => api('PUT', '/api/sandbox/settings', { template: $('[name=template]', form).value }), 'Default template saved');

  let logRun = null;
  let logFrom = 0;
  const showLog = (run) => {
    logRun = run.id;
    logFrom = 0;
    $('#sbx-log').textContent = '';
    $('#sbx-log-card').classList.remove('hidden');
    $('#sbx-log-title').textContent = `Log · ${run.label || run.command}`;
    tailLog();
    $('#sbx-log-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  const tailLog = async () => {
    if (!logRun) return;
    const id = logRun;
    const r = await api('GET', `/api/sandbox/runs/${id}/log?from=${logFrom}`).catch(() => null);
    if (!r || id !== logRun || !r.text) return;
    const pre = $('#sbx-log');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent += r.text;
    logFrom = r.next;
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  $('#sbx-log-close').onclick = () => { logRun = null; $('#sbx-log-card').classList.add('hidden'); };

  let runs = [];
  const drawRuns = async () => {
    runs = await api('GET', '/api/sandbox/runs').catch((e) => ({ error: e.message }));
    const box = $('#sbx-runs');
    if (!box) return;
    if (runs.error) { box.innerHTML = `<div class="error">${esc(runs.error)}</div>`; return; }
    if (!runs.length) { box.innerHTML = '<div class="hint">No runs yet.</div>'; return; }
    box.innerHTML = `<table class="runs"><thead><tr><th>Result</th><th>Project and command</th><th>Template</th><th>Started</th><th>Took</th><th></th></tr></thead><tbody>${runs.map((r) => {
      const [cls, label] = RUN_STATE[r.state] || ['stopped', r.state];
      const src = r.source.type === 'git' ? `${r.source.url}${r.source.ref ? ` @ ${r.source.ref}` : ''}` : r.source.path;
      return `<tr data-run="${r.id}">
        <td class="u-nowrap"><span class="status ${cls} u-m0"><span class="dot"></span>${label}</span>${r.exitCode != null && r.state === 'failed' ? `<div class="hint">exit ${r.exitCode}</div>` : ''}
          ${r.network === 'none' ? '<div class="hint">no internet</div>' : ''}</td>
        <td class="run-main"><div class="mono run-src" title="${esc(src)}">${esc(src)}</div><div class="mono run-cmd" title="${esc(r.command)}">$ ${esc(r.command)}</div>
          ${r.error ? `<div class="error u-mt4">${esc(r.error)}</div>` : ''}
          ${r.keptVm ? `<div class="hint">VM kept: <a href="#/vm/${r.keptVm.id}">${esc(r.keptVm.name)}</a></div>` : ''}</td>
        <td class="u-nowrap">${esc(r.template.name)}</td>
        <td class="hint u-nowrap">${new Date(r.createdAt).toLocaleString()}</td>
        <td class="hint u-nowrap">${fmtDur(r.durationSec)}</td>
        <td class="u-right u-nowrap"><button class="btn small" data-log>Log</button>
          ${r.final ? '<button class="btn small" data-rerun>Re-run</button><button class="btn small danger" data-del aria-label="Delete run">✕</button>' : '<button class="btn small danger" data-cancel>Cancel</button>'}</td></tr>`;
    }).join('')}</tbody></table>`;
    $$('tr[data-run]', box).forEach((row) => {
      const run = runs.find((x) => x.id === row.dataset.run);
      $('[data-log]', row).onclick = () => showLog(run);
      if ($('[data-rerun]', row)) $('[data-rerun]', row).onclick = async (e) => { const r = await act(e.target, () => api('POST', `/api/sandbox/runs/${run.id}/rerun`), 'Started again'); if (r) { await drawRuns(); showLog(r); } };
      if ($('[data-del]', row)) $('[data-del]', row).onclick = async (e) => { await act(e.target, () => api('DELETE', `/api/sandbox/runs/${run.id}`), 'Run deleted'); drawRuns(); };
      if ($('[data-cancel]', row)) $('[data-cancel]', row).onclick = async (e) => { await act(e.target, () => api('POST', `/api/sandbox/runs/${run.id}/cancel`), 'Cancelling…'); drawRuns(); };
    });
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = (n) => $(`[name=${n}]`, form);
    const vals = { template: f('template').value, srcType: f('srcType').value, path: f('path').value.trim(), url: f('url').value.trim(), ref: f('ref').value.trim(),
      command: f('command').value.trim(), timeoutMin: parseInt(f('timeoutMin').value, 10) || 15, keep: f('keep').value, internet: f('internet').checked };
    localStorage.setItem('vmm-sandbox-form', JSON.stringify(vals));
    const body = {
      template: vals.template, command: vals.command, timeoutSec: vals.timeoutMin * 60, keep: vals.keep, network: vals.internet ? 'internet' : 'none',
      source: vals.srcType === 'git' ? { type: 'git', url: vals.url, ref: vals.ref } : { type: 'folder', path: vals.path },
    };
    const r = await act($('button[type=submit]', form), () => api('POST', '/api/sandbox/runs', body), 'Sandbox run started');
    if (r) { await drawRuns(); showLog(r); }
  };

  await drawRuns();
  poll(() => { drawRuns(); tailLog(); }, 2000);
}

// ---------------- ISO library ----------------
async function viewIsos() {
  const v = $('#view');
  const arch = state.host?.hostArch;
  v.innerHTML = `
    <div class="page-head">
      <div><h1>Image library</h1><div class="sub">Installer ISOs, cloud images, disk images and appliances (.ova) shared by all machines. Stored in <code id="lib-dir">…</code> (<a href="#/settings">change</a>).</div></div>
      <div class="btn-row">
        <label class="btn u-row u-text">Upload file<input type="file" id="upload" accept=".iso,.img,.qcow2,.vmdk,.vdi,.vhdx,.raw,.ova" hidden></label>
      </div>
    </div>
    <div class="card hidden u-mb16" id="upload-box"></div>
    <div class="card"><table><thead><tr><th>Name</th><th>Size</th><th>Used by</th><th></th></tr></thead><tbody id="iso-rows"></tbody></table></div>
    <div class="section"><h2>Download from a URL</h2>
      <form class="card url-form" id="url-form">
        <label>ISO, disk image or .ova URL<input name="url" type="url" placeholder="https://…/installer.iso" required></label>
        <label>Save as (optional)<input name="filename" placeholder="name.iso"></label>
        <button class="btn primary" type="submit">Download</button>
      </form>
    </div>
    <div class="section"><h2>Popular images ${arch ? `<span class="tag">your Mac: ${ARCH_LABEL[arch] || arch}</span>` : ''}</h2>
      <div class="catalog" id="catalog"></div>
    </div>`;

  const items = [...state.catalog.catalog].sort((a, b) => (b.arch === arch || b.arch === 'any') - (a.arch === arch || a.arch === 'any'));
  $('#catalog').innerHTML = items.map((c) => `
    <div class="card cat-item">
      <div class="row"><b>${esc(c.name)}</b><span class="tag">${c.arch === 'any' ? 'any' : ARCH_LABEL[c.arch]}${c.arch !== 'any' && arch && c.arch !== arch ? ' · emulated' : ''}</span></div>
      ${c.note ? `<div class="hint">${esc(c.note)}</div>` : ''}
      <div>${c.manual ? `<a class="btn small" href="${esc(c.page)}" target="_blank" rel="noopener">Open Microsoft download page ↗</a>`
        : `<button class="btn small" data-cat="${c.id}">Download latest</button>`}</div>
    </div>`).join('');
  $$('[data-cat]').forEach((b) => (b.onclick = () => act(b, () => api('POST', '/api/isos/download', { catalogId: b.dataset.cat }).then(render), 'Download started')));

  $('#url-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const r = await act($('button', e.target), () => api('POST', '/api/isos/download', { url: f.get('url'), filename: f.get('filename') || undefined }), 'Download started');
    if (r) { e.target.reset(); render(); }
  };

  $('#upload').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const box = $('#upload-box');
    box.classList.remove('hidden');
    box.innerHTML = `<div class="stack"><div><b>Uploading ${esc(file.name)}</b> <span class="hint" id="up-pct"></span></div><div class="progress"><div id="up-bar" data-pct="0"></div></div></div>`;
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/isos/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('x-vmm', '1');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !$('#up-bar')) return;
      $('#up-bar').dataset.pct = (ev.loaded / ev.total) * 100; fillBars();
      $('#up-pct').textContent = `${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}`;
    };
    xhr.onload = () => {
      box.classList.add('hidden');
      if (xhr.status === 200) toast(`Uploaded ${file.name}`, 'ok');
      else if (xhr.status === 401) showLogin();
      else toast(JSON.parse(xhr.responseText || '{}').error || 'Upload failed', 'err');
      render();
    };
    xhr.onerror = () => { box.classList.add('hidden'); toast('Upload failed', 'err'); };
    xhr.send(file);
  };

  const render = async () => {
    const data = await api('GET', '/api/isos').catch(() => null);
    if (!data || !$('#iso-rows')) return;
    state.isos = data.isos;
    $('#lib-dir').textContent = data.dir || 'isos/';
    const dl = data.downloads.filter((d) => d.state === 'downloading' || d.state === 'error');
    const rows = dl.map((d) => {
      const pct = d.total ? (d.received / d.total) * 100 : 0;
      return `<tr><td class="mono">${esc(d.name)}</td><td colspan="2">${d.state === 'error'
        ? `<span class="error">Failed: ${esc(d.error)}</span>`
        : `<div class="progress"><div data-pct="${pct}"></div></div><div class="hint u-mt4">${fmtBytes(d.received)}${d.total ? ` of ${fmtBytes(d.total)}` : ''}</div>`}</td>
        <td class="u-right">${d.state === 'downloading' ? `<button class="btn small" data-cancel="${d.id}">Cancel</button>` : ''}</td></tr>`;
    }).concat(data.isos.map((i) => `<tr><td class="mono">${esc(i.name)} ${i.kind === 'disk' ? '<span class="tag">disk image</span>' : i.kind === 'appliance' ? '<span class="tag accent">appliance</span>' : ''}</td><td>${fmtBytes(i.size)}</td>
      <td>${i.usedBy.length ? esc(i.usedBy.join(', ')) : '<span class="hint">—</span>'}</td>
      <td class="u-right u-nowrap">${i.kind === 'appliance' ? `<button class="btn small primary" data-import="${esc(i.name)}">Import…</button> ` : ''}<a class="btn small" href="/api/isos/${encodeURIComponent(i.name)}/download" download title="Download to this computer">⬇</a>
        <button class="btn small danger" data-del="${esc(i.name)}" ${i.usedBy.length ? 'disabled title="Detach it from its machines first"' : ''}>Delete</button></td></tr>`));
    $('#iso-rows').innerHTML = (data.available === false ? `<tr><td colspan="4"><div class="warn">The library folder <code>${esc(data.dir)}</code> isn't available. Connect its drive, or change the folder in Settings.</div></td></tr>` : '')
      + (rows.join('') || '<tr><td colspan="4" class="hint">No images yet. Download one below or upload your own.</td></tr>');
    $$('[data-import]').forEach((b) => (b.onclick = () => importApplianceModal(b.dataset.import)));
    $$('[data-cancel]').forEach((b) => (b.onclick = () => act(b, () => api('DELETE', `/api/isos/downloads/${b.dataset.cancel}`).then(render))));
    $$('[data-del]').forEach((b) => (b.onclick = () => {
      if (confirm(`Delete ${b.dataset.del}?`)) act(b, () => api('DELETE', `/api/isos/${encodeURIComponent(b.dataset.del)}`).then(render), 'Deleted');
    }));
  };
  await render();
  poll(render, 1500);
}


// ---------------- share links: let someone use one machine for a limited time ----------------
const SHARE_PERMS = { view: 'View only', use: 'Use the console', power: 'Console + start, shut down, restart' };
function timeLeft(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return 'ended';
  const m = Math.ceil(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d} d ${h % 24} h` : h ? `${h} h ${m % 60} min` : `${m} min`;
}
function shareRows(list, { showVm = false, onChange }) {
  const box = document.createElement('div');
  box.innerHTML = list.length ? `<table><thead><tr>${showVm ? '<th>Machine</th>' : ''}<th>Link</th><th>Allows</th><th>Time left</th><th>Opens</th><th></th></tr></thead><tbody>${list.map((s) => `<tr>
    ${showVm ? `<td>${esc(s.vmName || s.vmId)}</td>` : ''}<td>${esc(s.label || 'Unnamed link')}${s.live ? ` <span class="tag accent">${s.live} connected</span>` : ''}</td>
    <td class="hint">${esc(SHARE_PERMS[s.perm] || s.perm)}${s.files ? ' + files' : ''}</td><td class="hint">${timeLeft(s.expiresAt)}</td>
    <td class="hint">${s.opens}${s.maxOpens ? ` of ${s.maxOpens}` : ''}</td>
    <td class="u-right"><button class="btn small danger" data-share-revoke="${esc(s.id)}">Revoke</button></td></tr>`).join('')}</tbody></table>`
    : '<div class="hint">No active links.</div>';
  $$('[data-share-revoke]', box).forEach((b) => (b.onclick = async () => {
    if (!confirm('Turn this link off? Anyone using it is disconnected right away.')) return;
    if (await act(b, () => api('DELETE', `/api/shares/${b.dataset.shareRevoke}`), 'Link turned off') !== undefined) onChange();
  }));
  return box;
}
function drawShareLinks(box, vm) {
  if (!box) return;
  box.innerHTML = `<div class="u-between u-gap10 u-wrap">
      <div><h2 class="u-h2">Share links</h2><div class="hint">Let someone use this machine's screen from a link, without your login, until the time runs out.</div></div>
      <div class="btn-row"><button class="btn small" id="share-new">Share…</button><button class="btn small danger" id="share-revoke-all">Revoke all</button></div></div>
    <div id="share-rows"></div>`;
  const load = async () => {
    const list = await api('GET', `/api/shares?vm=${encodeURIComponent(vm.id)}`).catch(() => []);
    if (!box.isConnected) return;
    $('#share-rows', box).replaceChildren(shareRows(list, { onChange: load }));
    $('#share-revoke-all', box).disabled = !list.length;
  };
  $('#share-revoke-all', box).onclick = async (e) => {
    if (!confirm(`Turn off every link to "${vm.name}"? Anyone using one is disconnected right away.`)) return;
    if (await act(e.target, () => api('POST', '/api/shares/revoke-all', { vmId: vm.id }), 'Links turned off') !== undefined) load();
  };
  $('#share-new', box).onclick = () => {
    const m = modal(`Share ${vm.name}`, `<form class="stack" id="share-form">
        <label>Works for<select name="minutes">
          <option value="30">30 minutes</option><option value="60" selected>1 hour</option><option value="240">4 hours</option>
          <option value="1440">1 day</option><option value="custom">Custom…</option></select></label>
        <label class="hidden" id="share-custom">Minutes<input name="customMinutes" type="number" min="1" max="43200" value="90"></label>
        <label>The person can<select name="perm">
          <option value="view">${SHARE_PERMS.view}</option><option value="use" selected>${SHARE_PERMS.use}</option><option value="power">${SHARE_PERMS.power}</option></select></label>
        <label class="check" id="share-files-row"><input type="checkbox" name="files"> Allow file transfer <span class="hint">(copy files into and out of the machine)</span></label>
        <label>Max opens <span class="hint">(optional; each new browser that opens the link counts)</span><input name="maxOpens" type="number" min="1" max="1000" placeholder="No limit"></label>
        <label>Label <span class="hint">(optional, e.g. who it's for)</span><input name="label" maxlength="60" autocomplete="off"></label>
        <div class="hint">The link only works where this StackMini page can be reached: on your own network, or from outside through HTTPS or Tailscale. Anyone with the link can use it until it ends, so send it privately.</div>
        <div id="share-made"></div>
      </form>`, '<button class="btn ghost" data-close>Close</button><button class="btn primary" id="share-go">Create link</button>');
    const f = $('#share-form', m.root);
    f.minutes.onchange = () => $('#share-custom', m.root).classList.toggle('hidden', f.minutes.value !== 'custom');
    // file copy needs the guest agent (QEMU) and a link that can use the console
    const filesOk = () => vm.engine !== 'tart' && f.perm.value !== 'view';
    const syncFiles = () => { f.files.disabled = !filesOk(); if (!filesOk()) f.files.checked = false; };
    $('#share-files-row', m.root).classList.toggle('hidden', vm.engine === 'tart');
    f.perm.onchange = syncFiles;
    syncFiles();
    $('#share-go', m.root).onclick = async (e) => {
      const minutes = f.minutes.value === 'custom' ? Number(f.customMinutes.value) : Number(f.minutes.value);
      const made = await act(e.target, () => api('POST', `/api/vms/${vm.id}/shares`, {
        minutes, perm: f.perm.value, maxOpens: f.maxOpens.value || null, label: f.label.value, files: f.files.checked }));
      if (!made) return;
      const url = `${location.origin}${made.path}`;
      let qr = '';
      try { qr = qrSvg(url); } catch { /* too long for a QR code */ }
      $('#share-made', m.root).innerHTML = `<div class="share-made">
        <label>Link <span class="hint">(shown only now)</span><div class="btn-row u-nowrap-flex"><input readonly class="mono" value="${esc(url)}"><button type="button" class="btn" id="share-copy">Copy</button></div></label>
        ${qr ? `<div class="share-qr">${qr}</div>` : ''}
        <div class="hint">Ends ${esc(new Date(made.expiresAt).toLocaleString())}.${/^(localhost|127\.)/.test(location.hostname) ? ' This address only works on this Mac: open StackMini by its network address to share it.' : ''}</div></div>`;
      $('#share-copy', m.root).onclick = async () => {
        const input = $('#share-made input', m.root);
        try { await navigator.clipboard.writeText(url); } catch { input.select(); document.execCommand('copy'); }
        toast('Link copied', 'ok');
      };
      e.target.classList.add('hidden');
      load();
    };
  };
  load();
}

// ---------------- settings: API tokens ----------------
async function viewSettings() {
  const v = $('#view');
  const origin = location.origin;
  const examples = [
    `export VMM=${origin} TOKEN=vmm_…`,
    '',
    '# list machines (with live status)',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/vms',
    '',
    '# ready-to-SSH Ubuntu with your GitHub keys',
    'KEYS=$(curl -s https://github.com/YOUR_GITHUB_USER.keys | jq -R . | jq -s .)',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \\`,
    `  -d "{\\"image\\":\\"ubuntu-24.04\\",\\"name\\":\\"ci-runner\\",\\"cloudInit\\":{\\"username\\":\\"dev\\",\\"sshKeys\\":$KEYS}}" \\`,
    '  $VMM/api/vms/quick',
    '',
    '# power: start | stop | kill | reset',
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/start',
    '',
    '# snapshots & clones',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"clean"}' $VMM/api/vms/<id>/snapshots`,
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/snapshots/clean/restore',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"copy"}' $VMM/api/vms/<id>/clone`,
    '',
    '# templates: lock a VM as a template, then stamp out linked clones',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"on":true}' $VMM/api/vms/<id>/template`,
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"web2","linked":true}' $VMM/api/vms/<id>/deploy`,
    '',
    '# back up now (live if running), then list backups',
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/backup',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/backups',
    '',
    '# host + per-VM CPU/RAM',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/stats',
  ].join('\n');
  v.innerHTML = `<div class="page-head"><div><h1>Settings &amp; API</h1><div class="sub">Automate StackMini from scripts, CI jobs, Home Assistant, or anything that speaks HTTP.</div></div></div>
    <div class="card stack">
      <div class="u-between u-gap10 u-wrap">
        <h2 class="u-h2">API tokens</h2>
        <form id="tok-form" class="btn-row"><input name="name" placeholder="Token name, e.g. laptop-cli" class="u-w240"><button class="btn primary">Create token</button></form>
      </div>
      <div id="new-token"></div>
      <table><thead><tr><th>Name</th><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody id="tok-rows"></tbody></table>
    </div>
    <div class="section"><h2>Share links</h2>
      <div class="card stack">
        <div class="u-between u-gap10 u-wrap">
          <div class="hint">Links that let someone use one machine without your login. Make them on a machine's page.</div>
          <button class="btn danger small" id="links-revoke-all" disabled>Revoke all…</button>
        </div>
        <div id="links-rows"></div>
      </div>
    </div>
    <div class="section"><h2>Recently deleted</h2>
      <div class="card stack" id="trash-card">
        <div class="u-between u-gap10 u-wrap">
          <div class="hint" id="trash-sum">Loading…</div>
          <button class="btn danger small" id="trash-empty" disabled>Empty Recently deleted…</button>
        </div>
        <table><thead><tr><th>Machine</th><th>Deleted</th><th>Erased on</th><th>Size</th><th></th></tr></thead><tbody id="trash-rows"></tbody></table>
      </div>
    </div>
    <div class="section"><h2>Storage locations</h2>
      <div class="card stack">
        <form id="st-form" class="stack">
          <label>Default folder for new machines
            <div class="btn-row u-nowrap-flex"><input name="vmsDir" placeholder="/Volumes/External/VMs" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-title="Default folder for new machines"><button type="button" class="btn" data-test="vmsDir">Test</button></div>
            <span class="hint">New, cloned, imported and restored machines go here unless you pick another folder for them. Existing machines stay where they are; use <b>Move…</b> on a machine's page to move one.</span></label>
          <label>Image library folder (ISO downloads, uploads, exported appliances)
            <div class="btn-row u-nowrap-flex"><input name="isoDir" placeholder="/Volumes/External/ISOs" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-title="Image library folder (ISO downloads)"><button type="button" class="btn" data-test="isoDir">Test</button></div></label>
          <label class="check"><input type="checkbox" name="moveIsos" checked> Move the files already in the library to the new folder</label>
          <div class="hint">Paths are on the Mac that runs your VMs. Leave a field empty to go back to the default in the data folder. A folder that doesn't exist yet is created.</div>
          <div class="btn-row"><button class="btn primary">Save storage locations</button><span class="hint" id="st-msg"></span></div>
        </form>
      </div>
    </div>
    <div class="section"><h2>Backups</h2>
      <div class="card stack">
        <form id="bk-form" class="stack">
          <label>Backup folder on the host (an external drive like <code>/Volumes/Backup/VMs</code> or a mounted network share)
            <div class="btn-row u-nowrap-flex"><input name="dir" placeholder="/Volumes/Backup/VMs" data-browse="dir" data-browse-title="Backup folder"><button type="button" class="btn" id="bk-test">Test</button><button class="btn primary">Save</button></div></label>
          <label class="check"><input type="checkbox" name="compress"> Compress backups (smaller, slower)</label>
          <div class="hint" id="bk-msg"></div>
        </form>
        <div id="all-backups"></div>
      </div>
    </div>
    <div class="section"><h2>REST API quick reference</h2>
      <div class="card stack">
        <div class="hint">Send <code>Authorization: Bearer &lt;token&gt;</code>. Request bodies are JSON.</div>
        <pre class="log">${esc(examples)}</pre>
        <div class="hint">All endpoints: <code>GET/POST /api/vms</code>, <code>POST /api/vms/quick</code>, <code>GET/PATCH/DELETE /api/vms/:id</code>, <code>POST /api/vms/:id/{start,stop,kill,reset,clone}</code>, <code>POST /api/vms/:id/{template,deploy,backup}</code>, <code>GET/DELETE /api/backups</code>, <code>POST /api/backups/restore</code>, <code>GET/PUT /api/settings</code>, <code>GET/POST /api/vms/:id/snapshots</code>, <code>POST /api/vms/:id/snapshots/:name/restore</code>, <code>DELETE /api/vms/:id/snapshots/:name</code>, <code>GET /api/vms/:id/{log,screenshot}</code>, <code>GET /api/isos</code>, <code>POST /api/isos/download</code>, <code>PUT /api/isos/upload?name=</code>, <code>GET /api/host</code>, <code>GET /api/stats</code>, <code>GET /api/catalog</code>.</div>
      </div>
    </div>`;
  const render = async () => {
    const list = await api('GET', '/api/tokens');
    $('#tok-rows').innerHTML = list.map((t) => `<tr><td>${esc(t.name)}</td><td class="mono">${esc(t.prefix)}…</td>
      <td class="hint">${new Date(t.createdAt).toLocaleDateString()}</td><td class="hint">${t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'}</td>
      <td class="u-right"><button class="btn small danger" data-revoke="${t.id}">Revoke</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="hint">No tokens yet.</td></tr>';
    $$('[data-revoke]').forEach((b) => (b.onclick = async () => {
      if (!confirm('Revoke this token? Scripts using it will stop working.')) return;
      await act(b, () => api('DELETE', `/api/tokens/${b.dataset.revoke}`), 'Token revoked');
      render();
    }));
  };
  const loadAll = async () => {
    const data = await api('GET', '/api/backups').catch((e) => ({ error: e.message, backups: [] }));
    if (!$('#all-backups')) return;
    $('#all-backups').innerHTML = data.error ? `<div class="error">${esc(data.error)}</div>` : `<h3 class="u-h3">All backups</h3>${backupRows(data.backups, { showVm: true })}`;
    bindBackupRows($('#all-backups'), loadAll);
  };
  api('GET', '/api/settings').then((st) => {
    $('[name=dir]').value = st.backupDir || '';
    $('[name=compress]').checked = st.compress;
    $('#bk-msg').textContent = `Schedules use the ${st.timezone} time zone (set TZ in .env to change it).`;
  });
  loadAll();
  // storage locations
  let storage = null;
  const showStorage = (st) => {
    storage = st;
    $('[name=vmsDir]').value = st.custom.vmsDir ? st.vmsDir : '';
    $('[name=isoDir]').value = st.custom.isoDir ? st.isoDir : '';
    $('[name=vmsDir]').placeholder = st.defaults.vmsDir;
    $('[name=isoDir]').placeholder = st.defaults.isoDir;
    const free = (k) => (st.freeBytes[k] != null ? `${fmtBytes(st.freeBytes[k])} free` : '');
    $('#st-msg').innerHTML = `Machines: <code>${esc(st.vmsDir)}</code> ${st.available.vmsDir ? free('vmsDir') : '<span class="error">not available</span>'} · Library: <code>${esc(st.isoDir)}</code> ${st.available.isoDir ? free('isoDir') : '<span class="error">not available</span>'}`;
    if (state.host) state.host.storage = st;
  };
  api('GET', '/api/storage').then(showStorage).catch((e) => ($('#st-msg').textContent = e.message));

  // Recently deleted
  const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const loadLinks = async () => {
    const list = await api('GET', '/api/shares').catch(() => []);
    if (!$('#links-rows')) return;
    $('#links-rows').replaceChildren(shareRows(list, { showVm: true, onChange: loadLinks }));
    $('#links-revoke-all').disabled = !list.length;
  };
  $('#links-revoke-all').onclick = async (e) => {
    if (!confirm('Turn off every share link? Anyone using one is disconnected right away.')) return;
    if (await act(e.target, () => api('POST', '/api/shares/revoke-all', {}), 'Links turned off') !== undefined) loadLinks();
  };
  loadLinks();
  const loadTrash = async () => {
    let t;
    try { t = await api('GET', '/api/trash'); } catch (e) { $('#trash-sum').textContent = e.message; return; }
    $('#trash-sum').textContent = t.items.length
      ? `${t.items.length} deleted machine${t.items.length === 1 ? '' : 's'}, using ${fmtBytes(t.totalBytes)}. Each is erased ${t.days} days after it was deleted.`
      : `Nothing here. Deleted machines stay here for ${t.days} days so you can restore them.`;
    $('#trash-empty').disabled = !t.items.length;
    $('#trash-rows').innerHTML = t.items.map((i) => `<tr><td>${esc(i.name || i.id)}${i.available ? '' : ' <span class="hint">(drive not connected)</span>'}</td>
      <td>${esc(when(i.deletedAt))}</td><td>${esc(when(i.purgeAt))}</td><td>${i.available ? fmtBytes(i.bytes) : '–'}</td>
      <td class="btn-row"><button class="btn small" data-restore="${esc(i.key)}" ${i.available ? '' : 'disabled'}>Restore</button><button class="btn small danger" data-purge="${esc(i.key)}" data-name="${esc(i.name || i.id)}">Delete permanently</button></td></tr>`).join('');
    $$('[data-restore]').forEach((b) => (b.onclick = async () => {
      const vm = await act(b, () => api('POST', `/api/trash/${b.dataset.restore}/restore`), 'Restored');
      if (vm) loadTrash();
    }));
    $$('[data-purge]').forEach((b) => (b.onclick = async () => {
      if (!confirm(`Erase "${b.dataset.name}" and its disk now?\n\nThis can't be undone.`)) return;
      if (await act(b, () => api('DELETE', `/api/trash/${b.dataset.purge}`), 'Deleted permanently')) loadTrash();
    }));
  };
  $('#trash-empty').onclick = async (e) => {
    if (!confirm('Erase every machine in Recently deleted, with their disks?\n\nThis can\'t be undone.')) return;
    const r = await act(e.target, () => api('DELETE', '/api/trash'));
    if (r) toast(r.errors.length ? `Erased ${r.erased}; not erased: ${r.errors.join('; ')}` : `Erased ${r.erased} machine${r.erased === 1 ? '' : 's'}`, r.errors.length ? 'err' : 'ok');
    loadTrash();
  };
  loadTrash();
  $$('[data-test]').forEach((b) => (b.onclick = (e) => act(e.target, async () => {
    const p = $(`[name=${b.dataset.test}]`).value.trim();
    if (!p) throw new Error('Type a folder path first');
    const r = await api('POST', '/api/storage/check', { path: p });
    toast(`✓ ${r.path} is writable${r.freeBytes != null ? `, ${fmtBytes(r.freeBytes)} free` : ''}`, 'ok');
  })));
  $('#st-form').onsubmit = async (e) => {
    e.preventDefault();
    const vmsDir = $('[name=vmsDir]').value.trim() || null;
    const isoDir = $('[name=isoDir]').value.trim() || null;
    const body = { vmsDir };
    const isoChanged = storage && (isoDir || storage.defaults.isoDir) !== storage.isoDir;
    if (isoChanged) {
      body.isoDir = isoDir;
      body.moveIsos = $('[name=moveIsos]').checked;
    }
    const btn = $('button.primary', e.target);
    if (body.moveIsos) btn.textContent = 'Moving images…';
    const r = await act(btn, () => api('PUT', '/api/storage', body), 'Storage locations saved');
    btn.textContent = 'Save storage locations';
    if (r) showStorage(r);
  };
  $('#bk-test').onclick = (e) => act(e.target, async () => {
    const r = await api('POST', '/api/settings/check-backup-dir', { dest: $('[name=dir]').value.trim() });
    $('#bk-msg').textContent = `✓ Writable${r.freeBytes != null ? `, ${fmtBytes(r.freeBytes)} free` : ''}`;
  });
  $('#bk-form').onsubmit = async (e) => {
    e.preventDefault();
    const r = await act($('button.primary', e.target), () => api('PUT', '/api/settings', { backupDir: $('[name=dir]').value.trim(), compress: $('[name=compress]').checked }), 'Backup settings saved');
    if (r) { $('[name=dir]').value = r.backupDir; loadAll(); }
  };
  $('#tok-form').onsubmit = async (e) => {
    e.preventDefault();
    const t = await act($('button', e.target), () => api('POST', '/api/tokens', { name: e.target.name.value }));
    if (!t) return;
    e.target.reset();
    $('#new-token').innerHTML = `<div class="info stack u-gap8"><div><b>Copy your new token now.</b> It won't be shown again.</div>
      <div class="ssh-line"><code>${esc(t.token)}</code><button class="btn small" id="copy-tok">Copy</button></div></div>`;
    $('#copy-tok').onclick = (ev) => copyText(t.token, ev.target);
    render();
  };
  render();
  const first = $('.card', v);
  if (first) {
    first.insertAdjacentHTML('beforebegin', deviceLoginCard());
    bindDeviceLogin(v);
  }
}

// ---------------- host ----------------
async function viewHost() {
  const visit = state.visit;
  await refreshHost();
  if (visit !== state.visit) return;
  const h = state.host;
  const v = $('#view');
  if (!h.connected) {
    v.innerHTML = `<div class="page-head"><div><h1>Host</h1></div></div>
      <div class="card stack"><div class="warn">Can't reach the runner at <code>${esc(h.runnerUrl)}</code>: ${esc(h.error)}</div>
      <div class="hint">The runner is the small native service on your Mac that actually starts VMs (Docker on macOS can't use Apple's hypervisor).
      On the Mac, run <code>./runner/scripts/install-macos.sh</code> from the project folder, and make sure <code>RUNNER_TOKEN</code> in <code>.env</code> matches.</div>
      <div><button class="btn" id="host-retry">Retry</button></div></div>`;
    $('#host-retry').addEventListener('click', () => location.reload());
    return;
  }
  const q = h.engines.qemu, t = h.engines.tart;
  const accelLabel = (a) => ({ hvf: 'Apple Hypervisor (fast)', kvm: 'KVM (fast)', tcg: 'Emulation (slow)' }[a] || a);
  v.innerHTML = `<div class="page-head"><div><h1>Host</h1><div class="sub">The machine your VMs run on.</div></div></div>
    <div class="card kv">
      <div>Hostname</div><div>${esc(h.hostname)}</div>
      <div>Platform</div><div>${esc(h.platform)} / ${ARCH_LABEL[h.hostArch] || esc(h.hostArch)}</div>
      <div>CPU cores</div><div>${h.cpus}</div>
      <div>Memory</div><div>${(h.memoryMB / 1024).toFixed(1)} GB (${(h.freeMemoryMB / 1024).toFixed(1)} GB available${h.cachedMemoryMB != null ? `, ${(h.cachedMemoryMB / 1024).toFixed(1)} GB of it cached files` : ''}${h.memoryPressure ? `; pressure ${esc(h.memoryPressure)}` : ''})</div>
      <div>Data folder</div><div class="mono">${esc(h.dataDir)}</div>
      ${h.storage ? `<div>Machines folder</div><div class="mono">${esc(h.storage.vmsDir)}</div><div>Image library</div><div class="mono">${esc(h.storage.isoDir)}</div>` : ''}
      <div>Runner URL</div><div class="mono">${esc(h.runnerUrl)}</div>
    </div>
    <div class="section"><h2>Engines</h2><div class="card kv">
      <div>QEMU (Linux, Windows, other)</div><div>${q.available ? Object.entries(q.binaries).map(([a, p]) => `<div><b>${ARCH_LABEL[a]}</b>: ${accelLabel(h.accel[a])} <span class="hint mono">${esc(p)}</span></div>`).join('') : '<span class="error">Not installed. Run: brew install qemu</span>'}</div>
      <div>swtpm (TPM for Windows 11)</div><div>${q.swtpm ? 'Installed' : '<span class="hint">Not installed (optional): brew install swtpm</span>'}</div>
      <div>Tart (macOS guests)</div><div>${t.available ? 'Installed' : `<span class="hint">${h.platform === 'darwin' && h.hostArch === 'aarch64' ? 'Not installed (optional): brew install openai/tools/tart' : 'Needs an Apple Silicon Mac'}</span>`}</div>
    </div></div>`;
}

boot();
