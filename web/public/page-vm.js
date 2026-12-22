// A VM's own page.
import {
  $, $$, esc, fmtBytes, OS_LABEL, OS_ICON, ARCH_LABEL, state, copyText, REFRESH_TIMEOUT, api, passwordModal,
  unlockVm, toast, act, poll, modal, opt, WEEKDAYS,
} from '/common.js';
import { pickPath, locationField } from '/folder-picker.js';
import { backupRows, bindBackupRows } from '/backups.js';
import { usageCard, bindUsage, CPU, DISK, NET, ram, drawSpace } from '/usage.js';
import { powerCard, bindPower, drawPowerLast, drawTimer } from '/power.js';
import { drawShareLinks } from '/shares.js';
import { autoSnapForm, bindAutoSnap, drawAutoSnapLast } from '/auto-snap.js';
import { healthCard, bindHealth, drawHealthNow } from '/health.js';
import { activityCard, drawActivity } from '/activity.js';
import { jumpBar, trackChanges } from '/jump.js';
import {
  addressUnseenHint, noAddressHint, diskErrorHint, sshCommand, checkRunner, statusOf, vmActions, bindVmActions, openConsole,
} from '/vm-info.js';
import {
  setupNetworkToggle, isoOptions, hardwareFields, setupPortForwards, setupNics, bindGpu3d, readHardware,
  WIN_VERSIONS,
} from '/vm-hardware.js';
import { drawWebLinks } from '/links.js';
import { appsCard, drawApps } from '/apps-card.js';
import { updatesCard, drawUpdates } from '/updates.js';
import { deployModal } from '/new-vm.js';
import { sharesCard, bindShares, usbCard, bindUsb, rdpCard, bindRdp, gpuDriverCard, bindGpuDriver } from '/vm-cards.js';

// ---------------- VM detail ----------------
export async function viewVm(id) {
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
        ${vm.protected ? '<span class="tag">protected</span>' : ''}
        ${vm.isolated ? '<span class="tag warn-tag" title="Cut off from this Mac, your network and the internet, for files you don\'t trust. It can\'t be turned off.">isolated</span>' : ''}
        ${vm.network?.mode === 'bridged' && vm.status?.running ? `<span class="tag accent">${vm.status.ip ? `IP ${esc(vm.status.ip)}` : vm.status.ipUnconfirmed ? `IP ${esc(vm.status.ipUnconfirmed)} (not answering)` : vm.status.addressUnseen ? 'IP not found' : 'looking for IP…'}</span>` : ''}
        ${vm.status?.backup ? `<span class="tag warn-tag">${esc(vm.status.backup.phase)} ${Math.round(vm.status.backup.progress)}%</span>` : ''}</div></div>
      </div>
      <div class="btn-row">${vm.template ? '<button class="btn small primary" id="head-deploy">Deploy from template</button>' : vmActions(vm, { full: true })}${vm.status?.running && vm.engine === 'qemu' && !vm.protected ? '<button class="btn small" data-act="reset">Reset</button>' : ''}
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
    drawPowerLast(vm);
    drawTimer(vm, powerSaved);
    drawAutoSnapLast(vm);
    drawWebLinks($('#weblinks-card'), vm, linksSaved);
    if (vm.health) drawHealthNow(id);
    drawSpace(vm);
    if (wasBackingUp && !vm.status?.backup) { loadBackups(); lastLine(); }
    if ($('#vm-head')) drawHead();
    if (wasRunning !== !!vm.status?.running) { drawApps(vm); drawUpdates(vm); loadSnaps(); drawDrives(); }
  };

  v.innerHTML = `
    <div class="page-head" id="vm-head"></div>
    ${vm.os === 'macos' && vm.status?.install === 'creating' ? `<div class="info u-mb16">macOS is being installed. Progress is shown in the log below.</div>` : ''}
    ${vm.status?.diskError ? `<div class="warn u-mb16">${esc(diskErrorHint(vm.status))}</div>` : ''}
    ${vm.status?.noAddress ? `<div class="warn u-mb16">${esc(noAddressHint(vm))}</div>` : ''}
    ${vm.os === 'macos' && vm.status?.install === 'error' ? `<div class="warn u-mb16">Install failed: ${esc(vm.status.installError)}. Delete this VM and try again.</div>` : ''}
    ${vm.status?.pending?.stage === 'migrating' ? `<div class="info u-mb16">This VM is arriving from another Mac. That goes by itself. Only if the other Mac says that the move was interrupted:
      <div class="btn-row u-mt10"><button class="btn small" id="mig-arrived">It has arrived</button><button class="btn small" id="mig-stop">Stop waiting</button></div></div>` : ''}
    ${vm.status?.pending && !['error', 'migrating'].includes(vm.status.pending.stage) ? `<div class="info u-mb16">Setting up: ${esc(statusOf(vm).label)}. This page updates automatically.</div>` : ''}
    ${vm.status?.pending?.stage === 'error' ? `<div class="warn u-mb16">Setup failed: ${esc(vm.status.pending.error)}</div>` : ''}
    ${vm.status?.startError ? `<div class="warn u-mb16">The last start failed: ${esc(vm.status.startError)}</div>` : ''}
    ${vm.rosetta ? `<div class="info u-mb16"><b>x86 apps (Rosetta).</b> This ARM64 Linux VM runs x86_64 programs and <span class="mono">linux/amd64</span> containers (for example <span class="mono">docker run --platform linux/amd64 …</span>) through Apple's Rosetta, at close to native speed.
      It runs on Virtualization.framework, so it has no snapshots while running, USB, shared folders, port forwards, extra disks or network cards, file copy, sound or 3D. SSH to it from this Mac at its own address${vm.status?.ip ? ` (<span class="mono">${esc(vm.status.ip)}</span>)` : ''}. A VPN app on the Mac can keep it off the network (NAT); bridged networking avoids that.</div>` : ''}
    ${vm.template ? `<div class="info u-mb16"><b>This is a template.</b> It can't be started; deploy new VMs from it instead. Its disk is locked read-only so linked VMs stay valid.
      <div class="btn-row u-mt10"><button class="btn small primary" id="tpl-deploy">Deploy</button><button class="btn small" id="tpl-off">Convert back to a VM</button></div></div>` : ''}
    ${vm.baseTemplate ? `<div class="hint u-linked">Linked to template <a href="#/vm/${vm.baseTemplate}">${esc(state.tplName || 'template')}</a>: its disk only stores changes on top of it.</div>` : ''}
    ${sshCommand(vm) ? `<div class="card ssh-card"><div><b>Connect over SSH</b><div class="hint">${vm.network?.mode === 'bridged' || (vm.engine === 'tart' && vm.os === 'linux') ? 'At the VM\u2019s own address' : 'Forwarded from the host'}${vm.cloudInit ? `; logs in as <code>${esc(vm.cloudInit.username)}</code>` : ''}. Give cloud-init ~30s after first boot.</div></div>
      <div class="ssh-line"><code>${esc(sshCommand(vm))}</code><button class="btn small" id="copy-ssh">Copy</button></div></div>` : ''}
    <div class="jump" role="navigation" aria-label="On this page"></div>
    <div class="grid2 u-items-start">
      <form class="card stack" id="settings">
        <h2 class="u-h2">Settings</h2>
        <label>Name<input name="name" value="${esc(vm.name)}" maxlength="64"></label>
        ${vm.os === 'windows' && vm.arch === 'x86_64' ? `<label>Windows version<select name="winVersion">${opt(...WIN_VERSIONS, vm.winVersion || '11')}</select>
          <span class="hint">Windows 7 and older get older PC hardware that they have drivers for (an IDE disk, for example).</span></label>` : ''}
        ${hardwareFields(vm, { isNew: false })}
        <label class="check"><input type="checkbox" name="autostart" ${vm.autostart ? 'checked' : ''}> Start automatically when the Mac boots</label>
        ${vm.engine === 'qemu' && !vm.template ? `<label class="check"><input type="checkbox" name="restartOnCrash" ${vm.restartOnCrash ? 'checked' : ''}> Start again by itself if it crashes</label>` : ''}
        ${vm.template ? '' : `<div class="grid2"><label>Start order<input type="number" name="startOrder" min="1" max="99" value="${vm.order?.n || ''}" placeholder="None"></label>
          <label>Then wait (seconds)<input type="number" name="startWait" min="0" max="600" value="${vm.order?.wait || 0}"></label></div>
        <div class="hint">When several machines start together, with the Mac or as a tag, 1 goes first and those without a number go last. They shut down the other way round, each after the one before is off.</div>`}
        <label>Notes<textarea name="notes" rows="3" maxlength="10000" placeholder="Password hints, IPs, what this VM is for…">${esc(vm.notes || '')}</textarea></label>
        <label>Tags<input name="tags" value="${esc((vm.tags || []).join(', '))}" placeholder="e.g. dev, games, test" autocomplete="off">
          <span class="hint">Separate with commas. Click a tag on the Machines page to show only those VMs.</span></label>
        <div class="hint">Hardware changes apply the next time the VM starts and require it to be stopped. Disks can grow but not shrink (grow the partition inside the guest afterwards).</div>
        <div class="btn-row save-row"><button class="btn primary" type="submit">Save changes</button><button class="btn" type="button" id="discard">Discard</button><span class="hint">Not saved yet</span></div>
      </form>
      <div class="stack">
        ${appsCard(vm)}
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
          ${autoSnapForm(vm)}
        </div>
        ${vm.template ? '' : usageCard(vm.engine === 'tart' ? 'Only the disk is measured for this kind of VM.' : '')}
        ${powerCard(vm)}
        ${healthCard(vm)}
        ${updatesCard(vm)}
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
        ${vm.template ? '' : '<div class="card stack" id="weblinks-card"></div><div class="card stack" id="links-card"></div>'}
        ${usbCard(vm)}
        ${rdpCard(vm)}
        ${gpuDriverCard(vm)}
        ${vm.engine === 'qemu' ? '<div class="card stack" id="storage-card"></div>' : ''}
        ${activityCard()}
        <div class="card stack">
          <h2 class="u-h2">Danger zone</h2>
          <div class="hint">${vm.engine === 'tart' ? 'Deleting removes the VM and its disk permanently.' : 'Deleted machines stay in <a href="#/settings">Settings → Recently deleted</a> for 7 days, where you can restore them, unless you choose to delete permanently.'} ISOs in the library are kept.</div>
          <label class="check"><input type="checkbox" id="protect" ${vm.protected ? 'checked' : ''}> Protect this machine</label>
          <div class="hint">A protected machine can't be deleted, forced off, reset or put back to a snapshot, and its disks can't be removed. Shutting down and suspending still work.</div>
          <div><button class="btn danger" id="delete" ${vm.protected ? 'disabled' : ''}>Delete machine…</button></div>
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
  const saved = trackChanges($('#settings'));
  jumpBar($('.jump', v), v);
  bindHealth(v, id);
  drawApps(vm);
  drawUpdates(vm);
  drawSpace(vm);
  bindUsage(v, id, vm.engine === 'tart' ? [DISK] : [CPU, ram(vm.memoryMB), DISK, NET]);

  if ($('#copy-ssh')) $('#copy-ssh').onclick = (e) => copyText(sshCommand(vm), e.target);
  if (vm.baseTemplate) api('GET', `/api/vms/${vm.baseTemplate}`).then((t) => { state.tplName = t.name; const a = $(`a[href="#/vm/${vm.baseTemplate}"]`); if (a) a.textContent = t.name; }).catch(() => {});
  if ($('#tpl-deploy')) $('#tpl-deploy').onclick = () => deployModal(vm);
  if ($('#mig-arrived')) $('#mig-arrived').onclick = async (e) => {
    if (!confirm(`Use "${vm.name}" here from now on?\n\nDo this only when it's off on the other Mac. Otherwise it would run on both.`)) return;
    const r = await act(e.target, () => api('POST', `/api/migrations/${id}/finish`, {}), 'The VM runs here now');
    if (r) viewVm(id);
  };
  if ($('#mig-stop')) $('#mig-stop').onclick = async (e) => {
    if (!confirm(`Stop waiting for "${vm.name}"?\n\nWhat was copied here so far is deleted. The VM stays on the other Mac.`)) return;
    const r = await act(e.target, () => api('POST', `/api/migrations/${id}/abort`, { onlyWaiting: true }), 'Stopped waiting');
    if (r) location.hash = '#/';
  };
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
          <button class="btn small danger" data-rmdisk ${locked || vm.protected ? 'disabled' : ''}>Remove…</button></div></div>`).join('')}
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
        if (sel) { sel.value = vm[k] || ''; saved(sel); }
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
  drawActivity($('#activity-card'), id);
  drawShareLinks($('#links-card'), vm);
  const linksSaved = (r) => { vm = r; drawWebLinks($('#weblinks-card'), vm, linksSaved); };
  linksSaved(vm);

  bindShares(v, vm, id, () => viewVm(id));
  bindUsb(v, vm, id);
  bindRdp(v, vm, id, () => viewVm(id));
  bindGpuDriver(v, vm, id);

  const powerSaved = (r) => { vm = r; drawPowerLast(vm); drawTimer(vm, powerSaved); };
  bindPower(v, vm, powerSaved);
  bindAutoSnap(v, id, (r) => { vm = r; });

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
    const stay = vm.protected ? 'disabled title="This machine is protected (see Danger zone)"'
      : 'disabled title="Shut the VM down to restore a snapshot taken while it was off"';
    box.innerHTML = snaps.map((sn) => `<div class="drive-row"><div class="u-minw0"><span class="mono u-break-word">${esc(sn.name)}</span>
        ${sn.live ? `<span class="tag accent" title="Includes the VM's memory (${fmtBytes(sn.memoryBytes)}): restoring it resumes the VM where it was">with memory</span>` : ''}
        ${sn.note ? `<div class="u-break-word snap-note">${esc(sn.note)}</div>` : ''}<div class="hint">${new Date(sn.created).toLocaleString()}</div></div>
      <div class="btn-row"><button class="btn small" data-restore="${esc(sn.name)}" data-live="${sn.live ? 1 : 0}" ${vm.protected || (running && !(live && sn.live)) ? stay : ''}>Restore</button>
        <button class="btn small" data-snote="${esc(sn.name)}">Note…</button>
        <button class="btn small danger" data-dsnap="${esc(sn.name)}" ${running && !live ? 'disabled' : ''}>Delete</button></div></div>`).join('')
      || '<div class="hint">No snapshots yet.</div>';
    $$('[data-restore]', box).forEach((b) => (b.onclick = async () => {
      const isLive = b.dataset.live === '1';
      if (!confirm(`Roll "${vm.name}" back to snapshot "${b.dataset.restore}"? Changes since then will be lost.${isLive && !running ? '\n\nThis snapshot includes memory, so the VM starts and carries on from that moment.' : ''}`)) return;
      const r = await act(b, () => api('POST', `/api/vms/${id}/snapshots/${encodeURIComponent(b.dataset.restore)}/restore`), 'Snapshot restored');
      if (r?.warning) toast(r.warning, 'err');
      if (r?.started) setTimeout(() => openConsole(id), 600);
      refresh();
    }));
    $$('[data-snote]', box).forEach((b) => (b.onclick = async () => {
      const name = b.dataset.snote;
      const note = prompt(`Note about "${name}" (leave it empty for none)`, snaps.find((s) => s.name === name)?.note || '');
      if (note === null) return;
      await act(b, () => api('PUT', `/api/vms/${id}/snapshots/${encodeURIComponent(name)}/note`, { note }), 'Note saved');
      loadSnaps();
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
  $('#snap-take').onclick = () => {
    const running = !!vm.status?.running;
    const sm = modal(`Snapshot of ${vm.name}`, `<form class="stack" id="snap-form">
        <label>Name<input name="snapName" value="before-${new Date().toISOString().slice(0, 10)}" maxlength="40" pattern="[A-Za-z0-9_.\\-]+" title="Letters, numbers, . _ and -" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
        <label>Note <span class="hint">(optional)</span><input name="snapNote" maxlength="300" placeholder="e.g. before the big update" autocomplete="off"></label>
        ${running ? '<div class="hint">The VM is on, so its memory is saved too. That can take a moment.</div>' : ''}</form>`,
      '<button class="btn" data-close>Cancel</button><button class="btn primary" id="snap-go" type="submit" form="snap-form">Take snapshot</button>');
    $('#snap-form', sm.root).onsubmit = async (e) => {
      e.preventDefault();
      const body = { name: $('[name=snapName]', sm.root).value.trim(), note: $('[name=snapNote]', sm.root).value };
      const r = await act($('#snap-go', sm.root), () => api('POST', `/api/vms/${id}/snapshots`, body), running ? 'Live snapshot saved (with memory)' : 'Snapshot saved');
      if (r) { sm.close(); loadSnaps(); }
    };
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
      ...($('[name=restartOnCrash]', e.target) ? { restartOnCrash: $('[name=restartOnCrash]', e.target).checked } : {}),
      ...($('[name=startOrder]', e.target) ? { order: $('[name=startOrder]', e.target).value ? { n: Number($('[name=startOrder]', e.target).value), wait: Number($('[name=startWait]', e.target).value) } : null } : {}),
      tags: $('[name=tags]', e.target).value.split(',').map((t) => t.trim()).filter(Boolean), ...readHardware(e.target) };
    // only when it was changed: older VMs have none saved, and it counts as new hardware
    const ver = $('[name=winVersion]', e.target)?.value;
    if (ver && ver !== (vm.winVersion || '11')) body.winVersion = ver;
    delete body.arch;
    const r = await act($('button[type=submit]', e.target), () => api('PATCH', `/api/vms/${id}`, body), 'Saved');
    if (r) { vm = r; saved(); drawHead(); }
  };
  $('#protect').onchange = async (e) => {
    const on = e.target.checked;
    const r = await act(null, () => api('PATCH', `/api/vms/${id}`, { protected: on }), on ? 'Protected' : 'Not protected anymore');
    if (!r) { e.target.checked = !on; return; }
    vm = r;
    $('#delete').disabled = on;
    drawHead(); drawDrives(); loadSnaps();
  };
  $('#discard').onclick = () => viewVm(id);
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
    const names = { serial: 'Serial console', command: 'QEMU command', install: 'Install', run: 'Run', previous: 'Run before' };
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
