// The Drives & disks card on a VM's page: its discs and extra disks.
import { $, $$, esc, api, toast, act } from '/common.js';
import { isoOptions } from '/vm-hardware.js';

export const drivesCard = (vm) => (vm.engine === 'qemu' && !vm.template ? '<div class="card stack" id="drives-card"></div>' : '');

/** Draws the card, and again after every change. */
export function drawDrives(page) {
  const box = $('#drives-card');
  if (!box) return;
  const { id, vm } = page;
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
    page.vm = r;
    // keep the Settings form in step, so saving it doesn't put the old disc back
    for (const k of ['iso', 'extraIso']) {
      const sel = $(`#settings [name=${k}]`);
      if (sel) { sel.value = page.vm[k] || ''; page.saved(sel); }
    }
    drawDrives(page);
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
      if (!confirm(`Remove disk ${d.id.slice(1)} (${d.sizeGB} GB) from "${page.vm.name}"?\n\nIts contents are deleted permanently.`)) return;
      update(await act(e.target, () => api('DELETE', `/api/vms/${id}/disks/${d.id}`), 'Disk removed'));
    };
  });
  if ($('#add-disk', box)) $('#add-disk', box).onclick = async (e) => {
    const source = $('[name=newDiskSource]', box).value || null;
    e.target.textContent = source ? 'Copying…' : 'Adding…';
    update(await act(e.target, () => api('POST', `/api/vms/${id}/disks`, { sizeGB: parseInt($('[name=newDiskGB]', box).value, 10), source }), 'Disk added'));
  };
}
