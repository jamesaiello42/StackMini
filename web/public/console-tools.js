// Console extras: shared clipboard, file transfer (drag & drop, paste, Files panel).
//
// Clipboard: QEMU relays the guest clipboard (spice-vdagent in the guest) over VNC; noVNC
// surfaces it as "clipboard" events and clipboardPasteFrom(). Files go through the QEMU
// guest agent via the web app (PUT/GET /api/vms/:id/files).
//
// apiBase is /api/vms/<id> for the owner and /api/share/<token> on a share link's page, where
// the server only allows what the link permits (info.clipboard / info.files say what's on).
import { sendKeys, typeInto, LET_GO_OF_META } from '/typekeys.js';
import { attachedAs } from '/usb-match.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);

const GUEST_TOOLS = {
  windows: 'Install the <a href="https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/latest-virtio/virtio-win-guest-tools.exe" target="_blank" rel="noopener">virtio-win guest tools</a> in Windows (one installer: guest agent + clipboard agent), then restart the VM.',
  linux: 'In the VM run <code>sudo apt install qemu-guest-agent spice-vdagent</code> (Fedora: <code>sudo dnf install qemu-guest-agent spice-vdagent</code>), then restart the VM. The clipboard needs a desktop session; files work on servers too.',
};

/** What this VM needs for copying files, or (clipboard) for the shared clipboard. */
export function guestToolsHint({ os, arch, winVersion } = {}, clipboard = false) {
  if (os !== 'windows') return GUEST_TOOLS.linux;
  const byTyping = 'so turn on <b>Paste by typing</b> instead.';
  if (['7', 'xp', '9x'].includes(winVersion)) {
    return clipboard ? `The installer for it is for Windows 10 and later, ${byTyping}`
      : "Its installer is for Windows 10 and later. To bring files into an older Windows, put them on a disc image (.iso), add that to the Image library and put it in the VM's CD drive, under <b>Drives &amp; disks</b> on its page.";
  }
  // the disc has no agents for ARM, and its x64 installer fails there
  if (arch === 'aarch64') {
    return clipboard ? `Its installer doesn't work on Windows on ARM, ${byTyping}`
      : 'The virtio-win installer doesn\'t work on Windows on ARM. A new VM with a local account installs the agent by itself at its first sign-in. For another one, follow "Guest agent on Windows 11 ARM64" in the README.';
  }
  return GUEST_TOOLS.windows;
}

export function initConsoleTools({ id, apiBase = `/api/vms/${id}`, getRfb, info }) {
  const state = {
    guest: null, // { agent, os, user, downloads } once loaded
    dir: null,
    panel: null,
    pasteMode: localStorage.getItem('vmm-paste-mode') || 'sync',
  };

  // ---------- UI scaffolding ----------
  const anchor = $('#cad');
  const mkBtn = (idAttr, label, title) => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.id = idAttr;
    b.textContent = label;
    b.title = title;
    anchor.before(b);
    return b;
  };
  const clipBtn = mkBtn('clip-btn', '📋 Clipboard', 'Shared clipboard between this computer and the VM');
  const filesBtn = mkBtn('files-btn', '📁 Files', 'Copy files into and out of the VM (or drag & drop onto the screen)');
  const usbBtn = mkBtn('usb-btn', '🔌 USB', 'Plug a USB device from the host into the VM');

  const drawer = document.createElement('aside');
  drawer.id = 'drawer';
  drawer.className = 'hidden';
  document.body.append(drawer);

  const catcher = document.createElement('textarea'); // receives real paste events (works without HTTPS)
  catcher.id = 'paste-catcher';
  catcher.setAttribute('aria-hidden', 'true');
  catcher.tabIndex = -1;
  document.body.append(catcher);

  const dropZone = document.createElement('div');
  dropZone.id = 'drop-zone';
  dropZone.className = 'hidden';
  dropZone.innerHTML = '<div><div class="u-fs40">📥</div><b>Drop to copy into the VM</b><div class="hint" id="drop-dest"></div></div>';
  document.body.append(dropZone);

  const transfers = document.createElement('div');
  transfers.id = 'transfers';
  document.body.append(transfers);

  function toast(html, cls = '', ms = 4000) {
    const t = document.createElement('div');
    t.className = `xfer ${cls}`;
    t.innerHTML = html;
    transfers.append(t);
    if (ms) setTimeout(() => t.remove(), ms);
    return t;
  }

  function setEnabled(c) {
    clipBtn.classList.toggle('hidden', !c.clipboard);
    filesBtn.classList.toggle('hidden', !c.files);
    usbBtn.classList.toggle('hidden', !c.usb);
  }
  setEnabled(info);

  function openPanel(name) {
    if (state.panel === name) return closePanel();
    state.panel = name;
    drawer.classList.remove('hidden');
    if (name === 'clipboard') renderClipboard();
    else if (name === 'usb') renderUsb();
    else renderFiles();
  }
  function closePanel() {
    state.panel = null;
    drawer.classList.add('hidden');
    getRfb()?.focus();
  }
  clipBtn.onclick = () => openPanel('clipboard');
  filesBtn.onclick = () => openPanel('files');
  usbBtn.onclick = () => openPanel('usb');

  // ---------- USB passthrough ----------
  async function renderUsb() {
    drawer.innerHTML = `
      <div class="drawer-head"><b>🔌 USB devices</b><button class="btn small ghost" data-close>✕</button></div>
      <p class="hint">Plug a device from the host into the VM. While attached, the host can't use it.
        Devices macOS itself is using can't be handed over: drives (even ejected ones), keyboards, mice, built-in devices and wired game controllers.</p>
      <div class="row u-gap6"><button class="btn small" id="usb-refresh">Refresh</button></div>
      <div id="usb-list" class="files-list"><p class="hint u-p8">Looking for devices…</p></div>
      <p class="hint">To attach a device every time the VM starts, use the USB card on the VM's page.</p>`;
    $('[data-close]', drawer).onclick = closePanel;
    $('#usb-refresh', drawer).onclick = renderUsb;
    const list = $('#usb-list', drawer);
    try {
      const [host, attached] = await Promise.all([api('GET', '/api/usb/devices'), api('GET', `${apiBase}/usb`)]);
      if (state.panel !== 'usb') return;
      const isOn = (d) => attachedAs(d, host.devices, attached);
      list.innerHTML = host.devices.length ? host.devices.map((d, i) => {
        const on = isOn(d);
        return `<div class="file-row u-usb-row">
          <span>${on ? '🟢' : '⚪'}</span>
          <span class="file-name" title="${esc(d.vendor || '')} ${esc(d.name)}">${d.kind ? '🎮 ' : ''}${esc(d.name)}<div class="hint">${esc(d.vendor || '')} ${d.vendorId}:${d.productId}${d.macosDriver && !on ? ' · used by macOS' : ''}</div></span>
          <button class="btn small ${on ? '' : 'primary'}" data-usb="${i}">${on ? 'Detach' : 'Attach'}</button></div>`;
      }).join('') : `<p class="hint u-p8">${esc(host.hint || 'No USB devices found on the host.')}</p>`;
      list.querySelectorAll('[data-usb]').forEach((b) => (b.onclick = async () => {
        const d = host.devices[+b.dataset.usb];
        const on = isOn(d);
        b.disabled = true;
        b.textContent = on ? 'Detaching…' : 'Attaching…';
        try {
          if (on) await api('POST', `${apiBase}/usb/detach`, { id: on.id });
          else await api('POST', `${apiBase}/usb/attach`, { vendorId: d.vendorId, productId: d.productId, bus: d.bus, addr: d.addr });
          toast(on ? `🔌 ${esc(d.name)} detached` : `🔌 ${esc(d.name)} is now in the VM`, 'ok', 3000);
        } catch (e) {
          toast(`❌ ${esc(d.name)}: ${esc(e.message)}`, 'err', 10000);
        }
        setTimeout(renderUsb, on ? 700 : 0);
      }));
    } catch (e) {
      list.innerHTML = `<p class="hint err u-p8">${esc(e.message)}</p>`;
    }
  }

  async function api(method, url, body) {
    const json = body && { 'content-type': 'application/json' };
    const r = await fetch(url, { method, headers: { 'x-vmm': '1', ...json }, body: body && JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }

  async function loadGuest() {
    if (state.guest?.agent) return state.guest; // one that didn't answer may do so now: the VM was still starting
    state.guest = await api('GET', `${apiBase}/guest`).catch((e) => ({ agent: false, reason: e.message }));
    if (state.guest.agent && !state.dir) state.dir = state.guest.downloads;
    return state.guest;
  }

  const noAgentHtml = (g) => `<div class="hint u-mt8">
    <b>The guest agent isn't answering.</b> ${guestToolsHint(info)}
    ${g?.reason && !/not answering/.test(g.reason) ? `<div class="u-mt6">${esc(g.reason)}</div>` : ''}</div>`;

  // ---------- clipboard ----------
  let lastFromVm = '';
  let reconnected = false; // a new connection starts with what the VM's clipboard had: that was copied before
  function renderClipboard() {
    drawer.innerHTML = `
      <div class="drawer-head"><b>📋 Shared clipboard</b><button class="btn small ghost" data-close>✕</button></div>
      <p class="hint">Copy in the VM and it shows up here${window.isSecureContext ? ' and on your clipboard' : ''}.
        Press <kbd>${navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'}+V</kbd> on the console to paste your clipboard into the VM.</p>
      <label>From the VM<textarea id="clip-from" rows="5" readonly placeholder="Nothing copied in the VM yet">${esc(lastFromVm)}</textarea></label>
      <button class="btn small" id="clip-copy">Copy to this computer</button>
      <label class="u-mt14">To the VM<textarea id="clip-to" rows="5" placeholder="Paste or type text here"></textarea></label>
      <div class="row u-gap8 u-wrap">
        <button class="btn small primary" id="clip-send">Send to VM clipboard</button>
        <button class="btn small" id="clip-type" title="Types the text as keystrokes: works without guest tools">Type it into the VM</button>
      </div>
      <label class="check u-mt14"><input type="checkbox" id="clip-mode" ${state.pasteMode === 'type' ? 'checked' : ''}>
        Paste by typing (use this if the VM has no guest tools)</label>
      <p class="hint u-mt12">Clipboard sync needs the SPICE agent in the VM. ${guestToolsHint(info, true)}</p>`;
    $('[data-close]', drawer).onclick = closePanel;
    $('#clip-copy', drawer).onclick = () => copyText($('#clip-from', drawer).value);
    $('#clip-send', drawer).onclick = () => {
      getRfb()?.clipboardPasteFrom($('#clip-to', drawer).value);
      toast('Sent to the VM clipboard. Paste it in the VM.', 'ok');
    };
    $('#clip-type', drawer).onclick = async (e) => {
      const b = e.currentTarget;
      b.disabled = true; // a double click would type it twice
      try { await typeText($('#clip-to', drawer).value); } finally { b.disabled = false; }
    };
    $('#clip-mode', drawer).onchange = (e) => {
      state.pasteMode = e.target.checked ? 'type' : 'sync';
      localStorage.setItem('vmm-paste-mode', state.pasteMode);
    };
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // plain http: fall back to the classic copy command (works inside a click)
      const t = document.createElement('textarea');
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    toast('Copied to this computer', 'ok', 2000);
  }

  async function typeText(text) {
    const rfb = getRfb();
    if (!text || !rfb) return;
    await typeInto(rfb, text, { slow: !!info?.emulated });
  }

  // guest -> host
  function onRfbClipboard(e) {
    const text = e.detail?.text ?? '';
    const old = reconnected && text === lastFromVm;
    reconnected = false;
    if (old) return;
    lastFromVm = text;
    const box = $('#clip-from', drawer);
    if (box) box.value = text;
    if (window.isSecureContext && navigator.clipboard?.writeText && document.hasFocus()) {
      navigator.clipboard.writeText(text).then(() => toast('📋 Copied from the VM', 'ok', 1500), () => flagClipboard());
    } else {
      flagClipboard();
    }
  }
  function flagClipboard() {
    clipBtn.textContent = '📋 Clipboard •';
    clipBtn.classList.add('primary');
    setTimeout(() => { clipBtn.textContent = '📋 Clipboard'; clipBtn.classList.remove('primary'); }, 4000);
  }

  // host -> guest: intercept Cmd/Ctrl+V before noVNC sees it, let the browser paste into a
  // hidden textarea (works over plain http), then sync the clipboard and press Ctrl+V in the VM
  let pasteShift = false;
  let metaUp = null; // done when the VM has let go of ⌘: a letter typed before that is a shortcut
  window.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.code !== 'KeyV') return;
    if (e.target.closest?.('#drawer, input, textarea, select')) return;
    if (!getRfb() || getRfb().viewOnly) return;
    e.stopPropagation(); // noVNC listens on the canvas; keep the key from reaching the VM
    pasteShift = e.shiftKey;
    // before the ⌘ key can come up by itself, which may be any moment
    metaUp = e.metaKey ? sendKeys(getRfb(), LET_GO_OF_META, { slow: !!info?.emulated }).catch(() => {}) : null;
    catcher.value = '';
    catcher.focus();
  }, true);

  catcher.addEventListener('paste', async (e) => {
    e.preventDefault();
    const rfb = getRfb();
    const files = [...(e.clipboardData?.files || [])];
    const text = e.clipboardData?.getData('text/plain') || '';
    rfb?.focus();
    if (files.length) return info.files ? uploadFiles(files) : toast('Copying files into this machine isn\'t allowed here.', 'err');
    if (!text || !rfb) return;
    await metaUp;
    if (state.pasteMode === 'type' || !info.clipboard) return typeText(text);
    rfb.clipboardPasteFrom(text);
    await new Promise((r) => setTimeout(r, 150)); // let the agent update the guest clipboard first
    const ctrl = [0xffe3, 'ControlLeft'];
    const shift = [0xffe1, 'ShiftLeft'];
    rfb.sendKey(...ctrl, true);
    if (pasteShift) rfb.sendKey(...shift, true);
    rfb.sendKey(0x0076, 'KeyV');
    if (pasteShift) rfb.sendKey(...shift, false);
    rfb.sendKey(...ctrl, false);
  });

  // ---------- files ----------
  async function renderFiles() {
    drawer.innerHTML = `
      <div class="drawer-head"><b>📁 Files in the VM</b><button class="btn small ghost" data-close>✕</button></div>
      <div id="files-body"><p class="hint">Connecting to the guest agent…</p></div>`;
    $('[data-close]', drawer).onclick = closePanel;
    const g = await loadGuest();
    if (state.panel !== 'files') return;
    if (!g.agent) {
      $('#files-body', drawer).innerHTML = `${noAgentHtml(g)}<button class="btn small u-mt10" id="files-retry">Try again</button>`;
      $('#files-retry', drawer).onclick = renderFiles;
      return;
    }
    $('#files-body', drawer).innerHTML = `
      <div class="row u-gap6">
        <button class="btn small" id="files-up" title="Up one folder">↑</button>
        <input id="files-path" spellcheck="false" class="u-flex1 u-minw0">
        <button class="btn small" id="files-go">Go</button>
      </div>
      <div class="row u-gap6 u-my8">
        <button class="btn small primary" id="files-upload">⬆ Upload here</button>
        <button class="btn small" id="files-home" title="${esc(g.downloads)}">${/downloads$/i.test(g.downloads || '') ? 'Downloads' : 'Home'}</button>
        <button class="btn small" id="files-refresh">Refresh</button>
        <input type="file" id="files-input" multiple class="hidden">
      </div>
      <div id="files-list" class="files-list"></div>
      <p class="hint u-mt8">Tip: drag files onto the VM screen, or copy files on your computer and press
        <kbd>${navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'}+V</kbd> on the console. They go to the folder shown above.</p>`;
    const go = (dir) => listDir(dir);
    $('#files-go', drawer).onclick = () => go($('#files-path', drawer).value.trim());
    $('#files-path', drawer).onkeydown = (e) => e.key === 'Enter' && go(e.target.value.trim());
    $('#files-home', drawer).onclick = () => go(g.downloads);
    $('#files-refresh', drawer).onclick = () => go(state.dir);
    $('#files-up', drawer).onclick = () => go(parentOf(state.dir));
    $('#files-upload', drawer).onclick = () => $('#files-input', drawer).click();
    $('#files-input', drawer).onchange = (e) => {
      const files = [...e.target.files];
      e.target.value = ''; // so the same file can be picked again
      uploadFiles(files);
    };
    go(state.dir || g.downloads);
  }

  function parentOf(dir) {
    if (!dir) return dir;
    const win = state.guest?.os === 'windows';
    const parts = dir.replace(/[\\/]+$/, '').split(win ? /[\\/]/ : '/');
    if (parts.length <= 1) return win ? `${parts[0]}\\` : '/';
    parts.pop();
    const up = parts.join(win ? '\\' : '/');
    return win && /^[a-z]:$/i.test(up) ? `${up}\\` : up || '/'; // C: alone is wherever Windows is on that drive
  }

  async function listDir(dir) {
    const list = $('#files-list', drawer);
    if (!list) return;
    $('#files-path', drawer).value = dir;
    list.innerHTML = '<p class="hint">Loading…</p>';
    try {
      const r = await api('GET', `${apiBase}/files?path=${encodeURIComponent(dir)}`);
      state.dir = r.dir;
      const join = (name) => `${r.dir.replace(/[\\/]+$/, '')}${r.sep}${name}`;
      list.innerHTML = r.entries.length ? r.entries.map((x, i) => `
        <div class="file-row" data-i="${i}" title="${esc(x.name)}">
          <span>${x.type === 'dir' ? '📁' : x.type === 'link' ? '🔗' : '📄'}</span>
          <span class="file-name">${esc(x.name)}</span>
          <span class="hint">${x.type === 'dir' ? '' : fmtBytes(x.size)}</span>
        </div>`).join('') : '<p class="hint">This folder is empty.</p>';
      list.querySelectorAll('.file-row').forEach((row) => {
        const x = r.entries[+row.dataset.i];
        row.onclick = () => {
          if (x.type === 'dir' || (x.type === 'link' && !x.toFile)) return listDir(join(x.name));
          const a = document.createElement('a');
          a.href = `${apiBase}/files/download?path=${encodeURIComponent(join(x.name))}`;
          a.download = x.name;
          document.body.append(a);
          a.click();
          a.remove();
          toast(`⬇ Downloading ${esc(x.name)}…`, '', 3000);
        };
      });
    } catch (e) {
      list.innerHTML = `<p class="hint err">${esc(e.message)}</p>`;
    }
  }

  // uploads run one at a time
  const queue = [];
  let busy = false;
  async function uploadFiles(files) {
    files = files.filter((f) => f && f.size !== undefined);
    if (!files.length) return;
    const g = await loadGuest();
    if (!g.agent) {
      toast(`Can't copy files: ${noAgentHtml(g)}`, 'err', 12000);
      return;
    }
    const dir = state.dir || g.downloads;
    for (const f of files) queue.push({ f, dir });
    pump();
  }
  async function pump() {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    const t = toast(`<div>⬆ ${esc(job.f.name)}</div><div class="bar-track"><div class="bar-fill"></div></div><div class="hint">Starting…</div>`, '', 0);
    try {
      const res = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', `${apiBase}/files?dir=${encodeURIComponent(job.dir)}&name=${encodeURIComponent(job.f.name)}`);
        xhr.setRequestHeader('x-vmm', '1');
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => {
          if (!e.lengthComputable) return;
          const pct = Math.round((e.loaded / e.total) * 100);
          t.querySelector('.bar-fill').style.width = `${pct}%`;
          t.querySelector('.hint').textContent = pct < 100 ? `${fmtBytes(e.loaded)} of ${fmtBytes(e.total)}` : 'Writing it in the VM…';
        };
        xhr.onload = () => {
          let d = {};
          try { d = JSON.parse(xhr.responseText); } catch {}
          xhr.status < 300 ? resolve(d) : reject(new Error(d.error || `HTTP ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error('network error'));
        xhr.send(job.f);
      });
      t.className = 'xfer ok';
      t.innerHTML = `✅ ${esc(job.f.name)} → <code>${esc(res.path)}</code>`;
      setTimeout(() => t.remove(), 6000);
      if (state.panel === 'files' && job.dir === state.dir) listDir(state.dir);
    } catch (e) {
      t.className = 'xfer err';
      t.innerHTML = `❌ ${esc(job.f.name)}: ${esc(e.message)} <button class="btn small ghost">✕</button>`;
      t.querySelector('button').onclick = () => t.remove();
    } finally {
      busy = false;
      pump();
    }
  }

  // drag & drop anywhere on the page
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !info.files) return;
    e.preventDefault();
    dragDepth++;
    dropZone.classList.remove('hidden');
    $('#drop-dest').textContent = state.dir || state.guest?.downloads || "the VM user's Downloads folder";
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; dropZone.classList.add('hidden'); } });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    dropZone.classList.add('hidden');
    if (!info.files) return;
    const items = [...(e.dataTransfer.items || [])];
    const folders = items.filter((it) => it.webkitGetAsEntry?.()?.isDirectory).length;
    if (folders) toast('Folders aren\'t copied: drop the files inside, or zip the folder first.', 'err', 6000);
    uploadFiles([...e.dataTransfer.files].filter((f, i) => !items[i]?.webkitGetAsEntry?.()?.isDirectory));
  });

  return {
    attach(rfb) {
      reconnected = true;
      if (!rfb.viewOnly) rfb.addEventListener('clipboard', onRfbClipboard);
    },
    update(c) {
      Object.assign(info, c);
      setEnabled(info);
    },
  };
}
