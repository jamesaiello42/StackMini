// The Storage & export card on a VM's page: where it lives, compact, export and encryption.
import { $, esc, fmtBytes, state, api, passwordModal, unlockVm, toast, act } from '/common.js';
import { pickPath } from '/folder-picker.js';

export const storageCard = (vm) => (vm.engine === 'qemu' ? '<div class="card stack" id="storage-card"></div>' : '');

/** Draws the card, and again after every change. */
export function drawStorage(page) {
  const box = $('#storage-card');
  if (!box) return;
  const { id, vm } = page;
  const st = vm.status || {};
  const loc = st.location;
  const busy = !!st.running || !!st.pending || !!st.suspended;
  const ex = vm.exportJob;
  const enc = st.encryption || { encrypted: false };
  const html = `<h2 class="u-h2">Storage &amp; export</h2>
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
    ${busy && !st.pending ? '<div class="hint">Shut the VM down to move, compact, export or change its encryption.</div>' : ''}`;
  if (box.dataset.html === html) return; // the page refreshes itself: a button that is working stays as it is
  box.dataset.html = html;
  box.innerHTML = html;
  const refreshVm = async () => { page.vm = await api('GET', `/api/vms/${id}`); page.drawHead(); drawStorage(page); };
  if ($('#vm-encrypt', box)) $('#vm-encrypt', box).onclick = async () => {
    if (await passwordModal(`Encrypt ${page.vm.name}`, 'Every disk and the TPM are encrypted with this password. <b>If you forget it, the VM can\'t be recovered.</b> Snapshots must be deleted first. This rewrites the disks, so it can take a while for big VMs.',
      [{ name: 'password', label: 'Password (at least 8 characters)', autocomplete: 'new-password', min: 8 }, { name: 'confirm', label: 'Repeat password', autocomplete: 'new-password', min: 8 }], 'Encrypt',
      (x) => api('POST', `/api/vms/${id}/encrypt`, x))) { toast('Encrypted', 'ok'); await refreshVm(); }
  };
  if ($('#vm-unlock', box)) $('#vm-unlock', box).onclick = async () => { if (await unlockVm(id)) await refreshVm(); };
  if ($('#vm-lock', box)) $('#vm-lock', box).onclick = async (e) => {
    if (await act(e.target, () => api('POST', `/api/vms/${id}/lock`), st.running ? 'Locked. The running VM keeps running; it needs the password next time it starts.' : 'Locked')) await refreshVm();
  };
  if ($('#vm-pw', box)) $('#vm-pw', box).onclick = async () => {
    if (await passwordModal(`Change password of ${page.vm.name}`, '',
      [{ name: 'oldPassword', label: 'Current password', autocomplete: 'current-password' }, { name: 'newPassword', label: 'New password (at least 8 characters)', autocomplete: 'new-password', min: 8 }, { name: 'confirm', label: 'Repeat new password', autocomplete: 'new-password', min: 8 }], 'Change password',
      (x) => api('POST', `/api/vms/${id}/password`, x))) toast('Password changed', 'ok');
  };
  if ($('#vm-decrypt', box)) $('#vm-decrypt', box).onclick = async () => {
    if (await passwordModal(`Remove encryption of ${page.vm.name}`, 'The disks and TPM are rewritten unencrypted. Snapshots must be deleted first.',
      [{ name: 'password', label: 'Password', autocomplete: 'current-password' }], 'Remove encryption',
      (x) => api('POST', `/api/vms/${id}/decrypt`, x))) { toast('Encryption removed', 'ok'); await refreshVm(); }
  };
  $('#vm-move', box).onclick = async (e) => {
    const def = state.host?.storage?.vmsDir || '';
    const to = await pickPath({ start: loc?.external ? loc.path.replace(/\/[^/]*$/, '') : '/Volumes', title: `Move "${page.vm.name}" to… (it gets its own subfolder there)`,
      extra: { label: 'Default VM folder', value: '' } });
    if (to === null) return;
    if (!confirm(`Move "${page.vm.name}" ${to ? `into ${to}` : `back to the default VM folder${def ? ` (${def})` : ''}`}?\n\nNow in: ${loc?.path || '?'}`)) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/move`, { location: to.trim() || null }), 'Moving… This page updates when it is done.');
    if (r) { page.vm = r; page.drawHead(); drawStorage(page); }
  };
  $('#vm-compact', box).onclick = async (e) => {
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/compact`));
    if (r) toast(`Compacted: ${fmtBytes(r.compact.savedBytes)} freed${r.compact.disks.some((d) => d.skipped) ? ' (disks with snapshots were skipped)' : ''}`, 'ok');
    drawStorage(page);
  };
  $('#vm-export', box).onclick = async (e) => {
    const def = `${page.vm.name.replace(/[^\w.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || id}.ova`;
    const name = prompt('File name for the appliance (saved in the image library)', def);
    if (!name) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/export`, { fileName: name.trim() }), 'Exporting… This can take a few minutes.');
    if (r) { page.vm = r; drawStorage(page); }
  };
}
