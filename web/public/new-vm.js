// The New machine, Quick create and Deploy dialogs.
import { $, $$, esc, OS_ICON, ARCH_LABEL, state, api, toast, act, modal, opt, plural } from '/common.js';
import { locationField } from '/folder-picker.js';
import { openConsole } from '/vm-info.js';
import {
  networkFields, readNetwork, setupNetworkToggle, isoOptions, hardwareFields, setupPortForwards, setupNics,
  readHardware, WIN_LEGACY, WIN_VERSIONS, LEGACY_LABEL, LEGACY_HARDWARE,
} from '/vm-hardware.js';

export function setupGithubImport(root) {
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
      $('#gh-msg', root).textContent = `Added ${plural(keys.length, 'key')} from @${user}`;
    } catch (e) {
      $('#gh-msg', root).textContent = e.message;
    }
  };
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

// The CPU an installer ISO is for, from its file name (ubuntu-…-desktop-amd64.iso), or null
function isoArchFromName(name) {
  // Microsoft names its ISOs Win10_22H2_English_x64v1.iso: "x64" can end in a version (v1)
  if (/(^|[-_.+])(amd64|x86_64|x64)(v\d+)?([-_.+]|$)/i.test(name || '')) return 'x86_64';
  if (/(^|[-_.+])(arm64|aarch64)([-_.+]|$)/i.test(name || '')) return 'aarch64';
  return null;
}

// The Windows version an ISO is, from its file name (Win11_25H2_…, en_windows_xp_…), or null
function winVersionFromName(name) {
  const m = /win(?:dows)?[ _.-]*((?:11|10|7|95|98)(?!\d)|(?:xp|me)(?![a-z]))/i.exec(name)?.[1].toLowerCase();
  return !m ? null : ['95', '98', 'me'].includes(m) ? '9x' : m;
}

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

/** What an older Windows gets, and what to expect of it. src: 'iso' or 'disk'. */
function legacyHint(winVer, src) {
  const is9x = winVer === '9x';
  return `<div class="hint">${[
    `${is9x ? 'Windows 95, 98 and Me get' : `${LEGACY_LABEL[winVer]} gets`} an older PC it has drivers for: ${LEGACY_HARDWARE[winVer]}. Setup asks for the account itself.`,
    is9x && 'These systems get no security fixes, so choose <b>No network</b> unless you need one.',
    is9x && src === 'disk' && 'An imported Windows 98 first sets up its new hardware by itself: its first starts look like Windows Setup and take a few minutes.',
    'On Apple Silicon it is emulated, so expect it to be slow. <b>Windows 11 on ARM is much faster</b>, and runs most x64 apps itself (its built-in Prism emulation).',
  ].filter(Boolean).join(' ')}</div>`;
}

export async function newVmModal(presetOs = 'linux') {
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
    const typed = $('[name=name]', m.root)?.value || ''; // stays when another system is picked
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
      ${legacyWin ? legacyHint(winVer, src) : ''}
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
    $('[name=name]', m.root).value = typed;
    $$('.os-option', m.root).forEach((el) => {
      el.onclick = () => { if (!el.classList.contains('disabled')) { os = el.dataset.os; draw(); } };
    });
    $$('[data-src]', m.root).forEach((b) => (b.onclick = () => { src = b.dataset.src; draw(); }));
    $('#start-now', m.root).closest('label').classList.toggle('hidden', os === 'macos'); // it is installed first, which takes long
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
    if (legacyWin) $('[name=arch] option[value=aarch64]', m.root).disabled = true; // an ARM ISO doesn't change it
    archHint(m.root, os);
    // pick a matching ISO automatically
    const isoSel = $('[name=iso]', m.root);
    if (isoSel && !isoSel.value && src === 'iso') {
      const fits = state.isos.filter((i) => /\.iso$/i.test(i.name) && /win/i.test(i.name) === (os === 'windows') && !/virtio/i.test(i.name)
        && (os !== 'windows' || [null, winVer].includes(winVersionFromName(i.name))) && !(legacyWin && isoArchFromName(i.name) === 'aarch64'));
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
      // now, not after the wait for the drivers: by then you may be on another page
      location.hash = `#/vm/${vm.id}`;
      window.dispatchEvent(new HashChangeEvent('hashchange')); // open it now; the router answers this
      if (body.sourceImage) {
        toast('Converting the disk image in the background…');
      } else if (startNow && os !== 'macos') {
        if (vm.warning) await waitForVirtioDrivers(); // Windows: Setup needs them for its network
        await api('POST', `/api/vms/${vm.id}/start`).then((r) => { if (r?.start?.warning) toast(r.start.warning, 'err'); openConsole(vm.id); }).catch((err) => toast(err.message, 'err'));
      } else if (os === 'macos') {
        toast('macOS is installing in the background. This can take 20–40 minutes.');
      }
    } catch (err) {
      $('#create-error').textContent = err.message;
      btn.disabled = false;
      btn.textContent = 'Create machine';
    }
  };
}

// ---------------- Quick create (cloud image + cloud-init) ----------------
export async function quickCreateModal() {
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
        <label>Username<input name="username" value="${esc(savedUser)}" autocomplete="off" autocapitalize="none"></label>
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
        ? 'Runs x86_64 Linux programs and <span class="mono">linux/amd64</span> containers at close to native speed. The VM itself stays ARM64 and runs through Virtualization.framework, which has fewer features: no snapshots while running, USB, shared folders, port forwards, extra disks or network cards, file copy or sound. Reach it with SSH at its own address from this Mac.'
        : 'Rosetta isn\u2019t installed on this Mac. Install it in Terminal with <span class="mono">softwareupdate --install-rosetta</span>, then reload this page.'}</div>` : ''}
      <details><summary>Advanced</summary><div class="stack">
        ${networkFields({ os: 'linux', network: { mode: 'nat' } })}
        <div class="grid2">
          <label class="ssh-port-field">SSH port on host<input type="number" name="sshPort" placeholder="auto (2222+)"></label>
          <label>Extra packages<input name="packages" autocapitalize="none" placeholder="git docker.io htop"></label>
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
export function deployModal(tpl) {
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
        <div class="grid2"><label>Username<input name="username" value="${esc(ci.username || 'dev')}" autocomplete="off" autocapitalize="none"></label>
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
