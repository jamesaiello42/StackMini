// The hardware and network fields of a VM: in New machine, Quick create and Settings.
import { $, $$, esc, fmtBytes, ARCH_LABEL, state, opt } from '/common.js';

export function networkFields(vm) {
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
export function readNetwork(root) {
  const mode = $('[name=netMode]', root)?.value || 'nat';
  return { mode, iface: mode === 'bridged' ? $('[name=netIface]', root)?.value || null : null, ...(mode === 'internal' ? { name: $('[name=netName]', root)?.value.trim() || 'intnet' } : {}) };
}

export function setupNetworkToggle(root) {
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

export function isoOptions(selected, { none = 'None', kind = 'iso' } = {}) {
  const list = state.isos.filter((i) => (kind === 'disk' ? i.kind === 'disk' : i.kind !== 'disk' || /\.img$/i.test(i.name)));
  return `<option value="">${esc(none)}</option>` + list.map((i) =>
    `<option value="${esc(i.name)}" ${i.name === selected ? 'selected' : ''}>${esc(i.name)} (${fmtBytes(i.size)})</option>`).join('');
}

export function hardwareFields(vm, { isNew }) {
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

export function setupPortForwards(root, list) {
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
export function setupNics(root, list) {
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
export const GPU3D_LABEL = {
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

export function bindGpu3d(root) {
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

export function readHardware(root) {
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

// Windows 7 and older: smaller defaults (all are emulated on Apple Silicon; XP and 9x are 32-bit)
export const WIN_LEGACY = {
  7: { cpus: 2, memoryMB: 4096, diskGB: 40 },
  xp: { cpus: 1, memoryMB: 1024, diskGB: 16, audio: 'auto' },
  '9x': { cpus: 1, memoryMB: 512, diskGB: 8, audio: 'auto' },
};
export const WIN_VERSIONS = [['11', 'Windows 11'], ['10', 'Windows 10'], ['7', 'Windows 7 (x86-64, emulated)'], ['xp', 'Windows XP (emulated)'], ['9x', 'Windows 95, 98 or Me (emulated)']];
export const LEGACY_LABEL = { 7: 'Windows 7', xp: 'Windows XP', '9x': 'Windows 98' };
export const LEGACY_HARDWARE = {
  7: 'BIOS, IDE disk, Intel e1000 network and HD Audio, USB 1.1 mouse',
  xp: 'BIOS, IDE disk, RTL8139 network, Cirrus display and AC97 sound, USB 1.1 mouse',
  '9x': 'BIOS, IDE disk, AMD PCnet network, Sound Blaster 16, PS/2 mouse, 1 vCPU and at most 512 MB of memory',
};
