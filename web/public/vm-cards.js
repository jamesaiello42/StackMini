// Cards on a VM's page: shared folders, USB, Remote Desktop and the 3D driver.
import { $, $$, esc, state, api, toast, act } from '/common.js';
import { GPU3D_LABEL } from '/vm-hardware.js';

// ---------- shared folders ----------
export function sharesCard(vm) {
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

/** redraw: draws the VM's page again */
export function bindShares(v, vm, id, redraw) {
  const card = $('#shares-card', v);
  if (!card) return;
  const running = !!vm.status?.running;
  const save = async (btn, shares, msg) => {
    const r = await act(btn, () => api('PATCH', `/api/vms/${id}`, { shares }), null);
    if (!r) return redraw();
    const live = r.sharesLive;
    if (live?.warning) toast(live.warning, 'err');
    else if (live) {
      const added = (live.added || []).map((a) => (a.error ? `${a.tag}: ${a.error}` : `${a.tag} at ${a.mountpoint}`));
      toast(`${added.length ? `Mounted ${added.join(', ')}` : 'Shared folder removed'} (VM paused ${live.seconds} s)`, added.some((x) => /: /.test(x)) ? 'err' : 'ok');
    } else toast(msg, 'ok');
    redraw();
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

export function usbCard(vm) {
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

export async function bindUsb(v, vm, id) {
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
export function rdpCard(vm) {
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

export function bindRdp(v, vm, id, redraw) {
  const card = $('#rdp-card', v);
  if (!card) return;
  // on a phone, stay in the same tab: from the Home Screen app, Remote Desktop then fills the screen
  if (matchMedia('(pointer: coarse)').matches) $('a[href^="/rdp.html"]', card)?.removeAttribute('target');
  const toggle = (enabled) => async (e) => {
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, { rdp: { enabled } }), enabled ? 'Remote Desktop forward added' : 'Remote Desktop turned off');
    if (r) redraw();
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
    redraw();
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
export function gpuDriverCard(vm) {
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

export async function bindGpuDriver(v, vm, id) {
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
