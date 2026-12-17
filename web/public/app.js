// VM Manager frontend: plain ES modules, no build step.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${u[i]}`;
};
const OS_LABEL = { linux: 'Linux', windows: 'Windows', macos: 'macOS', other: 'Other' };
const OS_ICON = { linux: 'L', windows: 'W', macos: '⌘', other: '?' };
const ARCH_LABEL = { aarch64: 'ARM64', x86_64: 'x86-64' };

const state = { host: null, catalog: null, isos: [], timer: null };

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-vmm': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && !url.endsWith('/login')) {
    showLogin();
    throw new Error('Please sign in');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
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
    await api('GET', '/api/me');
  } catch {
    return showLogin();
  }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  state.catalog = await api('GET', '/api/catalog');
  await refreshHost();
  route();
}

async function refreshHost() {
  state.host = await api('GET', '/api/host').catch(() => ({ connected: false }));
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
function route() {
  clearInterval(state.timer);
  $('#modal-root').innerHTML = '';
  const h = location.hash.replace(/^#/, '') || '/';
  const [, page, arg] = h.split('/');
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === (page === 'vm' ? 'machines' : page || 'machines')));
  if (!page) return viewMachines();
  if (page === 'vm' && arg) return viewVm(arg);
  if (page === 'isos') return viewIsos();
  if (page === 'host') return viewHost();
  viewMachines();
}
function poll(fn, ms = 3000) {
  clearInterval(state.timer);
  state.timer = setInterval(() => { if (!document.hidden && !$('.modal-backdrop')) fn(); }, ms);
}

// ---------------- machines ----------------
function statusOf(vm) {
  const s = vm.status || {};
  if (s.error) return { cls: 'error', label: 'Runner offline' };
  if (s.install === 'creating') return { cls: 'installing', label: 'Installing macOS' };
  if (s.install === 'error') return { cls: 'error', label: 'Install failed' };
  if (s.running) return { cls: 'running', label: 'Running' };
  return { cls: 'stopped', label: 'Stopped' };
}

function vmActions(vm) {
  const s = vm.status || {};
  const busy = s.install === 'creating' || s.install === 'error' || s.error;
  if (s.running) {
    return `<button class="btn small primary" data-act="console">Console</button>
      <button class="btn small" data-act="stop" title="Send ACPI shutdown">Shut down</button>
      <button class="btn small danger" data-act="kill" title="Pull the plug">Force off</button>`;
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
    const msg = { start: 'Starting…', stop: 'Shutdown signal sent', kill: 'Powered off', reset: 'Reset' }[a];
    const r = await act(b, () => api('POST', `/api/vms/${vm.id}/${a}`), msg);
    if (r && a === 'start') setTimeout(() => openConsole(vm.id), 600);
    after();
  }));
}

function openConsole(id) {
  window.open(`/console.html?id=${encodeURIComponent(id)}`, `console-${id}`);
}

async function viewMachines() {
  const v = $('#view');
  v.innerHTML = `
    <div class="page-head">
      <div><h1>Machines</h1><div class="sub">Create, start and connect to your virtual machines.</div></div>
      <button class="btn primary" id="new-vm">+ New machine</button>
    </div>
    <div id="vm-list"><div class="hint">Loading…</div></div>`;
  $('#new-vm').onclick = () => newVmModal();
  const render = async () => {
    let vms;
    try { vms = await api('GET', '/api/vms'); } catch (e) { $('#vm-list').innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    const list = $('#vm-list');
    if (!list) return;
    if (!vms.length) {
      list.innerHTML = `<div class="card empty"><h2>No machines yet</h2>
        <p>Get an installer ISO from the ISO library, then create your first VM.</p>
        <div class="btn-row" style="justify-content:center"><a class="btn" href="#/isos">Open ISO library</a>
        <button class="btn primary" id="empty-new">+ New machine</button></div></div>`;
      $('#empty-new').onclick = () => newVmModal();
      return;
    }
    list.innerHTML = `<div class="vm-grid">${vms.map((vm) => {
      const st = statusOf(vm);
      return `<div class="card vm-card" data-id="${vm.id}">
        <div class="vm-top">
          <div class="os-badge os-${vm.os}">${OS_ICON[vm.os] || '?'}</div>
          <div style="min-width:0"><div class="vm-name"><a href="#/vm/${vm.id}" style="color:inherit">${esc(vm.name)}</a></div>
          <div class="vm-meta">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch] || vm.arch}${vm.iso && vm.bootFromCd ? ' · boots from ISO' : ''}</div></div>
          <span class="status ${st.cls}"><span class="dot"></span>${st.label}</span>
        </div>
        <div class="specs"><span><b>${vm.cpus}</b> vCPU</span><span><b>${(vm.memoryMB / 1024).toFixed(vm.memoryMB % 1024 ? 1 : 0)}</b> GB RAM</span><span><b>${vm.diskGB}</b> GB disk</span></div>
        <div class="btn-row">${vmActions(vm)}<a class="btn small ghost" href="#/vm/${vm.id}" style="margin-left:auto">Details</a></div>
      </div>`;
    }).join('')}</div>`;
    vms.forEach((vm) => bindVmActions($(`[data-id="${vm.id}"]`, list), vm, render));
  };
  await render();
  poll(render);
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

function isoOptions(selected, { none = 'None' } = {}) {
  return `<option value="">${esc(none)}</option>` + state.isos.map((i) =>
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
  const isMac = vm.os === 'macos';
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
    ${isMac ? '' : `
    <details ${isNew ? '' : 'open'}><summary>Advanced hardware</summary>
      <div class="stack">
        <div class="grid3">
          <label>Firmware<select name="firmware">${opt(['uefi', 'UEFI'], ['bios', 'BIOS (x86 only)'], vm.firmware)}</select></label>
          <label>Disk bus<select name="diskBus">${opt(['', 'Auto'], ['virtio', 'VirtIO'], ['nvme', 'NVMe'], vm.diskBus || '')}</select></label>
          <label>CD-ROM bus<select name="cdBus">${opt(['', 'Auto'], ['scsi', 'VirtIO SCSI'], ['usb', 'USB'], ['ide', 'IDE/SATA (x86)'], vm.cdBus || '')}</select></label>
          <label>Network card<select name="nic">${opt(['', 'Auto'], ['virtio-net-pci', 'VirtIO'], ['e1000e', 'Intel e1000e'], ['e1000', 'Intel e1000'], ['rtl8139', 'Realtek 8139'], ['usb-net', 'USB network'], vm.nic || '')}</select></label>
          <label>Display<select name="display">${opt(['', 'Auto'], ['virtio', 'VirtIO GPU'], ['ramfb', 'ramfb (Windows ARM)'], ['std', 'Standard VGA'], vm.display || '')}</select></label>
          <label class="check" style="margin-top:22px"><input type="checkbox" name="tpm" ${vm.tpm ? 'checked' : ''}> TPM 2.0</label>
        </div>
        <div>
          <div class="hint" style="margin-bottom:8px">Port forwarding (host → guest), e.g. 2222 → 22 for SSH. Reach it at the Mac's IP.</div>
          <div id="pf-list" class="stack" style="gap:8px"></div>
          <button type="button" class="btn small" id="pf-add" style="margin-top:8px">+ Add forward</button>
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

function readHardware(root) {
  const val = (n) => $(`[name="${n}"]`, root);
  const out = {};
  for (const k of ['iso', 'extraIso', 'firmware', 'diskBus', 'cdBus', 'nic', 'display', 'arch']) {
    const el = val(k);
    if (el && !el.disabled) out[k] = el.value || null;
  }
  for (const k of ['bootFromCd', 'tpm']) if (val(k)) out[k] = val(k).checked;
  out.cpus = parseInt(val('cpus').value, 10);
  out.memoryMB = Math.round(parseFloat(val('memoryGB').value) * 1024);
  out.diskGB = parseInt(val('diskGB').value, 10);
  if ($('#pf-list', root)) {
    out.portForwards = $$('.pf-row', root).map((r) => ({
      proto: $('[data-pf=proto]', r).value, host: $('[data-pf=host]', r).value, guest: $('[data-pf=guest]', r).value,
    })).filter((f) => f.host && f.guest);
  }
  return out;
}

function archHint(root) {
  const el = $('[name=arch]', root), hint = $('#arch-hint', root);
  if (!el || !hint) return;
  const update = () => {
    const native = (state.host?.accel?.[el.value] || 'tcg') !== 'tcg';
    hint.innerHTML = native
      ? 'Runs natively with hardware acceleration. Use installer ISOs built for this architecture.'
      : el.value === state.host?.hostArch
        ? '<span style="color:var(--amber)">No hardware acceleration is available on this host, so the VM will be emulated and slow.</span>'
        : `<span style="color:var(--amber)">This architecture will be fully emulated and will run much slower.</span> Use it only for ISOs that don't exist for ${ARCH_LABEL[state.host?.hostArch] || 'your Mac'}.`;
  };
  el.onchange = update;
  update();
}

async function newVmModal(presetOs = 'linux') {
  state.isos = (await api('GET', '/api/isos').catch(() => ({ isos: [] }))).isos;
  const host = state.host || {};
  const tartOk = host.engines?.tart?.available;
  const qemuOk = host.engines?.qemu?.available;
  let os = presetOs;
  const m = modal('New machine', '<div id="wizard"></div>',
    `<label class="check" style="margin-right:auto"><input type="checkbox" id="start-now" checked> Start after creating</label>
     <button class="btn" data-close>Cancel</button><button class="btn primary" id="create">Create machine</button>`);
  $$('[data-close]', m.root).forEach((b) => (b.onclick = () => ($('#modal-root').innerHTML = '')));

  const draw = () => {
    const p = { ...state.catalog.profiles[os] };
    const vm = { ...p, os, arch: host.hostArch || 'aarch64', bootFromCd: true, portForwards: [] };
    const options = [
      ['linux', 'Linux', 'Ubuntu, Debian, Fedora…', qemuOk],
      ['windows', 'Windows', 'Windows 11 / 10', qemuOk],
      ['macos', 'macOS', 'Apple Silicon only', tartOk],
      ['other', 'Other', 'BSD, any ISO', qemuOk],
    ];
    $('#wizard').innerHTML = `<div class="stack">
      <div class="os-picker">${options.map(([k, l, s, ok]) => `<div class="os-option ${k === os ? 'selected' : ''} ${ok ? '' : 'disabled'}" data-os="${k}" tabindex="0">
        <div class="os-badge os-${k}">${OS_ICON[k]}</div>${l}<small>${s}</small></div>`).join('')}</div>
      ${!host.connected ? `<div class="warn">The runner on your Mac isn't reachable, so machines can't be created yet. See the Host page.</div>` : ''}
      ${os === 'macos' && !tartOk ? `<div class="warn">macOS guests need an Apple Silicon Mac with Tart installed on the host (<code>brew install cirruslabs/cli/tart</code>), then restart the runner.</div>` : ''}
      <label>Name<input name="name" placeholder="${os === 'windows' ? 'Windows 11' : os === 'macos' ? 'macOS Sandbox' : 'ubuntu-server'}" maxlength="64"></label>
      ${os === 'macos' ? `
        <div class="stack">
          <label class="check"><input type="radio" name="tsrc" value="ipsw" checked> Fresh install of the latest macOS (downloads ~15 GB from Apple, takes a while)</label>
          <label class="check"><input type="radio" name="tsrc" value="image"> Prebuilt image from Cirrus Labs (faster; user <code>admin</code> / password <code>admin</code>)</label>
          <label>Image<input name="timage" value="ghcr.io/cirruslabs/macos-sequoia-base:latest"></label>
        </div>` : ''}
      ${os === 'windows' ? `<div class="info">Windows tips: download the ISO from Microsoft and upload it in the ISO library. Add the <b>VirtIO drivers</b> ISO for networking.
        If setup says the PC doesn't meet requirements, press Shift+F10 and run <code>reg add HKLM\\SYSTEM\\Setup\\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1</code> (same for BypassSecureBootCheck and BypassRAMCheck), then go back.
        To skip the online account, press Shift+F10 at the network screen and run <code>OOBE\\BYPASSNRO</code>.</div>` : ''}
      ${hardwareFields(vm, { isNew: true })}
      ${!state.isos.length && os !== 'macos' ? `<div class="hint">No ISOs yet. <a href="#/isos" data-close-link>Get one from the ISO library</a> (you can also create the VM now and attach one later).</div>` : ''}
      <div class="error" id="create-error"></div>
    </div>`;
    $$('.os-option', m.root).forEach((el) => {
      el.onclick = () => { if (!el.classList.contains('disabled')) { os = el.dataset.os; draw(); } };
    });
    $$('[data-close-link]', m.root).forEach((a) => a.addEventListener('click', () => ($('#modal-root').innerHTML = '')));
    setupPortForwards(m.root, vm.portForwards);
    archHint(m.root);
    // pick a matching ISO automatically
    const isoSel = $('[name=iso]', m.root);
    if (isoSel && !isoSel.value) {
      const guess = state.isos.find((i) => /win/i.test(i.name) === (os === 'windows') && !/virtio/i.test(i.name));
      if (guess) isoSel.value = guess.name;
    }
    const drv = $('[name=extraIso]', m.root);
    if (drv) { const v = state.isos.find((i) => /virtio/i.test(i.name)); if (v) drv.value = v.name; }
  };
  draw();

  $('#create', m.root).onclick = async (e) => {
    const name = $('[name=name]', m.root).value.trim() || $('[name=name]', m.root).placeholder;
    const body = { name, os, ...readHardware(m.root) };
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
      if (startNow && os !== 'macos') {
        await api('POST', `/api/vms/${vm.id}/start`).then(() => openConsole(vm.id)).catch((err) => toast(err.message, 'err'));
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
      <div style="display:flex;gap:14px;align-items:center;min-width:0">
        <div class="os-badge os-${vm.os}">${OS_ICON[vm.os]}</div>
        <div style="min-width:0"><h1 style="word-break:break-word">${esc(vm.name)}</h1>
        <div class="sub">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch]} · <span class="status ${st.cls}" style="margin:0"><span class="dot"></span>${st.label}</span>
        ${vm.status?.running && vm.status?.pid ? `<span class="tag">pid ${vm.status.pid}</span>` : ''}</div></div>
      </div>
      <div class="btn-row">${vmActions(vm)}${vm.status?.running && vm.engine === 'qemu' ? '<button class="btn small" data-act="reset">Reset</button>' : ''}</div>`;
    bindVmActions($('#vm-head'), vm, refresh);
  };
  const refresh = async () => {
    try { vm = await api('GET', `/api/vms/${id}`); } catch { return; }
    if ($('#vm-head')) drawHead();
  };

  v.innerHTML = `
    <div class="page-head" id="vm-head"></div>
    ${vm.os === 'macos' && vm.status?.install === 'creating' ? `<div class="info" style="margin-bottom:16px">macOS is being installed. Progress is shown in the log below.</div>` : ''}
    ${vm.os === 'macos' && vm.status?.install === 'error' ? `<div class="warn" style="margin-bottom:16px">Install failed: ${esc(vm.status.installError)}. Delete this VM and try again.</div>` : ''}
    <div class="grid2" style="align-items:start">
      <form class="card stack" id="settings">
        <h2 style="margin:0;font-size:15px">Settings</h2>
        <label>Name<input name="name" value="${esc(vm.name)}" maxlength="64"></label>
        ${hardwareFields(vm, { isNew: false })}
        <label>Notes<textarea name="notes" rows="3" placeholder="Passwords hints, IPs, what this VM is for…">${esc(vm.notes || '')}</textarea></label>
        <div class="hint">Hardware changes apply the next time the VM starts and require it to be stopped. Disks can grow but not shrink (grow the partition inside the guest afterwards).</div>
        <div class="btn-row"><button class="btn primary" type="submit">Save changes</button></div>
      </form>
      <div class="stack">
        <div class="card stack">
          <h2 style="margin:0;font-size:15px">Logs</h2>
          <div class="btn-row" id="log-tabs"></div>
          <pre class="log" id="log">Loading…</pre>
        </div>
        <div class="card stack">
          <h2 style="margin:0;font-size:15px">Danger zone</h2>
          <div class="hint">Deleting removes the VM and its disk permanently. ISOs in the library are kept.</div>
          <div><button class="btn danger" id="delete">Delete machine…</button></div>
        </div>
      </div>
    </div>`;
  drawHead();
  setupPortForwards(v, vm.portForwards);

  $('#settings').onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: $('[name=name]', e.target).value.trim(), notes: $('[name=notes]', e.target).value, ...readHardware(e.target) };
    delete body.arch;
    const r = await act($('button[type=submit]', e.target), () => api('PATCH', `/api/vms/${id}`, body), 'Saved');
    if (r) { vm = r; drawHead(); }
  };
  $('#delete').onclick = async (e) => {
    const typed = prompt(`Type the machine name to permanently delete it and its disk:\n\n${vm.name}`);
    if (typed !== vm.name) return typed != null && toast('Name did not match; nothing deleted', 'err');
    const r = await act(e.target, () => api('DELETE', `/api/vms/${id}`), 'Deleted');
    if (r) location.hash = '#/';
  };

  let logKey = null;
  const loadLog = async () => {
    const log = await api('GET', `/api/vms/${id}/log`).catch((err) => ({ error: err.message }));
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

// ---------------- ISO library ----------------
async function viewIsos() {
  const v = $('#view');
  const arch = state.host?.hostArch;
  v.innerHTML = `
    <div class="page-head">
      <div><h1>ISO library</h1><div class="sub">Installer images shared by all machines. Stored in <code>isos/</code> in your data folder.</div></div>
      <div class="btn-row">
        <label class="btn" style="flex-direction:row;color:var(--text)">Upload ISO<input type="file" id="upload" accept=".iso,.img" hidden></label>
      </div>
    </div>
    <div class="card" id="upload-box" class="hidden" style="display:none;margin-bottom:16px"></div>
    <div class="card"><table><thead><tr><th>Name</th><th>Size</th><th>Used by</th><th></th></tr></thead><tbody id="iso-rows"></tbody></table></div>
    <div class="section"><h2>Download from a URL</h2>
      <form class="card" id="url-form" style="display:grid;grid-template-columns:1fr 240px auto;gap:10px;align-items:end">
        <label>ISO URL<input name="url" type="url" placeholder="https://…/installer.iso" required></label>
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
    box.style.display = 'block';
    box.innerHTML = `<div class="stack"><div><b>Uploading ${esc(file.name)}</b> <span class="hint" id="up-pct"></span></div><div class="progress"><div id="up-bar" style="width:0"></div></div></div>`;
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/isos/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('x-vmm', '1');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !$('#up-bar')) return;
      $('#up-bar').style.width = `${(ev.loaded / ev.total) * 100}%`;
      $('#up-pct').textContent = `${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}`;
    };
    xhr.onload = () => {
      box.style.display = 'none';
      if (xhr.status === 200) toast(`Uploaded ${file.name}`, 'ok');
      else toast(JSON.parse(xhr.responseText || '{}').error || 'Upload failed', 'err');
      render();
    };
    xhr.onerror = () => { box.style.display = 'none'; toast('Upload failed', 'err'); };
    xhr.send(file);
  };

  const render = async () => {
    const data = await api('GET', '/api/isos').catch(() => null);
    if (!data || !$('#iso-rows')) return;
    state.isos = data.isos;
    const dl = data.downloads.filter((d) => d.state === 'downloading' || d.state === 'error');
    const rows = dl.map((d) => {
      const pct = d.total ? (d.received / d.total) * 100 : 0;
      return `<tr><td class="mono">${esc(d.name)}</td><td colspan="2">${d.state === 'error'
        ? `<span class="error">Failed: ${esc(d.error)}</span>`
        : `<div class="progress"><div style="width:${pct}%"></div></div><div class="hint" style="margin-top:4px">${fmtBytes(d.received)}${d.total ? ` of ${fmtBytes(d.total)}` : ''}</div>`}</td>
        <td style="text-align:right">${d.state === 'downloading' ? `<button class="btn small" data-cancel="${d.id}">Cancel</button>` : ''}</td></tr>`;
    }).concat(data.isos.map((i) => `<tr><td class="mono">${esc(i.name)}</td><td>${fmtBytes(i.size)}</td>
      <td>${i.usedBy.length ? esc(i.usedBy.join(', ')) : '<span class="hint">—</span>'}</td>
      <td style="text-align:right"><button class="btn small danger" data-del="${esc(i.name)}" ${i.usedBy.length ? 'disabled title="Detach it from its machines first"' : ''}>Delete</button></td></tr>`));
    $('#iso-rows').innerHTML = rows.join('') || '<tr><td colspan="4" class="hint">No ISOs yet. Download one below or upload your own.</td></tr>';
    $$('[data-cancel]').forEach((b) => (b.onclick = () => act(b, () => api('DELETE', `/api/isos/downloads/${b.dataset.cancel}`).then(render))));
    $$('[data-del]').forEach((b) => (b.onclick = () => {
      if (confirm(`Delete ${b.dataset.del}?`)) act(b, () => api('DELETE', `/api/isos/${encodeURIComponent(b.dataset.del)}`).then(render), 'Deleted');
    }));
  };
  await render();
  poll(render, 1500);
}

// ---------------- host ----------------
async function viewHost() {
  await refreshHost();
  const h = state.host;
  const v = $('#view');
  if (!h.connected) {
    v.innerHTML = `<div class="page-head"><div><h1>Host</h1></div></div>
      <div class="card stack"><div class="warn">Can't reach the runner at <code>${esc(h.runnerUrl)}</code>: ${esc(h.error)}</div>
      <div class="hint">The runner is the small native service on your Mac that actually starts VMs (Docker on macOS can't use Apple's hypervisor).
      On the Mac, run <code>./runner/scripts/install-macos.sh</code> from the project folder, and make sure <code>RUNNER_TOKEN</code> in <code>.env</code> matches.</div>
      <div><button class="btn" onclick="location.reload()">Retry</button></div></div>`;
    return;
  }
  const q = h.engines.qemu, t = h.engines.tart;
  const accelLabel = (a) => ({ hvf: 'Apple Hypervisor (fast)', kvm: 'KVM (fast)', tcg: 'Emulation (slow)' }[a] || a);
  v.innerHTML = `<div class="page-head"><div><h1>Host</h1><div class="sub">The machine your VMs run on.</div></div></div>
    <div class="card kv">
      <div>Hostname</div><div>${esc(h.hostname)}</div>
      <div>Platform</div><div>${esc(h.platform)} / ${ARCH_LABEL[h.hostArch] || esc(h.hostArch)}</div>
      <div>CPU cores</div><div>${h.cpus}</div>
      <div>Memory</div><div>${(h.memoryMB / 1024).toFixed(1)} GB (${(h.freeMemoryMB / 1024).toFixed(1)} GB free)</div>
      <div>Data folder</div><div class="mono">${esc(h.dataDir)}</div>
      <div>Runner URL</div><div class="mono">${esc(h.runnerUrl)}</div>
    </div>
    <div class="section"><h2>Engines</h2><div class="card kv">
      <div>QEMU (Linux, Windows, other)</div><div>${q.available ? Object.entries(q.binaries).map(([a, p]) => `<div><b>${ARCH_LABEL[a]}</b>: ${accelLabel(h.accel[a])} <span class="hint mono">${esc(p)}</span></div>`).join('') : '<span class="error">Not installed. Run: brew install qemu</span>'}</div>
      <div>swtpm (TPM for Windows 11)</div><div>${q.swtpm ? 'Installed' : '<span class="hint">Not installed (optional): brew install swtpm</span>'}</div>
      <div>Tart (macOS guests)</div><div>${t.available ? 'Installed' : `<span class="hint">${h.platform === 'darwin' && h.hostArch === 'aarch64' ? 'Not installed (optional): brew install cirruslabs/cli/tart' : 'Needs an Apple Silicon Mac'}</span>`}</div>
    </div></div>`;
}

boot();
