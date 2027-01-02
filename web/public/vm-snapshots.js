// The Snapshots card on a VM's page, and its Clone button.
import { $, $$, esc, fmtBytes, api, toast, act, modal, nameFor, stamp } from '/common.js';
import { autoSnapForm } from '/auto-snap.js';
import { locationField } from '/folder-picker.js';
import { openConsole } from '/vm-info.js';

export const snapshotsCard = (vm) => `
        <div class="card stack">
          <div class="u-between u-gap8">
            <h2 class="u-h2">Snapshots</h2>
            <div class="btn-row">${vm.template ? '' : '<button class="btn small" id="make-tpl">Make template…</button>'}<button class="btn small" id="clone">Clone…</button><button class="btn small primary" id="snap-take">Take snapshot</button></div>
          </div>
          <div class="hint" id="snap-hint">${vm.template && vm.engine === 'qemu' ? "A template's disk is locked. Convert it back to a VM to take, restore or delete snapshots." : vm.engine === 'qemu' ? 'Snapshots save the disks (and UEFI settings) so you can roll back. Taken while the VM runs, a snapshot also saves its memory: restoring it puts the VM back exactly where it was, running.' : 'Snapshots save the disk so you can roll back. Shut the VM down to take, restore or delete them.'}</div>
          <div id="snap-list"></div>
          ${autoSnapForm(vm)}
        </div>`;

export async function loadSnaps(page) {
  const { id } = page;
  const box = $('#snap-list');
  if (!box) return;
  const snaps = await api('GET', `/api/vms/${id}/snapshots`).catch((e) => ({ error: e.message }));
  if (snaps.error) { box.innerHTML = `<div class="error">${esc(snaps.error)}</div>`; return; }
  page.snapNames = snaps.map((s) => s.name);
  const { vm } = page;
  const running = !!vm.status?.running;
  const live = vm.engine === 'qemu';
  const locked = !!vm.template && live; // its disk is read-only
  const stay = locked ? 'disabled title="Convert the template back to a VM first"' : vm.protected ? 'disabled title="This machine is protected (see Danger zone)"'
    : 'disabled title="Shut the VM down to restore a snapshot taken while it was off"';
  box.innerHTML = snaps.map((sn) => `<div class="drive-row"><div class="u-minw0"><span class="mono u-break-word">${esc(sn.name)}</span>
      ${sn.live ? `<span class="tag accent" title="Includes the VM's memory (${fmtBytes(sn.memoryBytes)}): restoring it resumes the VM where it was">with memory</span>` : ''}
      ${sn.note ? `<div class="u-break-word snap-note">${esc(sn.note)}</div>` : ''}<div class="hint">${new Date(sn.created).toLocaleString()}</div></div>
    <div class="btn-row"><button class="btn small" data-restore="${esc(sn.name)}" data-live="${sn.live ? 1 : 0}" ${locked || vm.protected || (running && !(live && sn.live)) ? stay : ''}>Restore</button>
      <button class="btn small" data-snote="${esc(sn.name)}">Note…</button>
      <button class="btn small danger" data-dsnap="${esc(sn.name)}" ${locked || (running && !live) ? 'disabled' : ''}>Delete</button></div></div>`).join('')
    || '<div class="hint">No snapshots yet.</div>';
  $$('[data-restore]', box).forEach((b) => (b.onclick = async () => {
    const isLive = b.dataset.live === '1';
    if (!confirm(`Roll "${page.vm.name}" back to snapshot "${b.dataset.restore}"? Changes since then will be lost.${isLive && !running ? '\n\nThis snapshot includes memory, so the VM starts and carries on from that moment.' : ''}`)) return;
    const restore = (body) => api('POST', `/api/vms/${id}/snapshots/${encodeURIComponent(b.dataset.restore)}/restore`, body);
    const r = await act(b, () => restore().catch((e) => {
      // its memory may never load again, after an update of QEMU for example: what is on its disks is still there
      if (!isLive || running || !/memory|can't be loaded/.test(e.message)
        || !confirm(`${e.message}\n\nPut back only the disks of this snapshot? The VM stays off, and its next start is a fresh one, like after a power cut.`)) throw e;
      return restore({ disksOnly: true });
    }), 'Snapshot restored');
    if (r?.warning) toast(r.warning, 'err');
    if (r?.started) setTimeout(() => openConsole(id), 600);
    page.refresh();
  }));
  $$('[data-snote]', box).forEach((b) => (b.onclick = async () => {
    const name = b.dataset.snote;
    const note = prompt(`Note about "${name}" (leave it empty for none)`, snaps.find((s) => s.name === name)?.note || '');
    if (note === null) return;
    await act(b, () => api('PUT', `/api/vms/${id}/snapshots/${encodeURIComponent(name)}/note`, { note }), 'Note saved');
    loadSnaps(page);
  }));
  $$('[data-dsnap]', box).forEach((b) => (b.onclick = async () => {
    if (!confirm(`Delete snapshot "${b.dataset.dsnap}"?`)) return;
    await act(b, () => api('DELETE', `/api/vms/${id}/snapshots/${encodeURIComponent(b.dataset.dsnap)}`), 'Snapshot deleted');
    loadSnaps(page);
  }));
  $('#snap-take').disabled = locked || (running && !live) || !!vm.status?.pending || !!vm.status?.suspended;
  $('#snap-take').textContent = running && live ? 'Take live snapshot' : 'Take snapshot';
  $('#clone').disabled = running || !!vm.status?.pending;
}

/** A name that isn't taken yet: before-2026-03-01, and before-2026-03-01-2 for the second one that day. */
function freeSnapName(taken, day = stamp().slice(0, 10)) {
  const name = `before-${day}`;
  if (!taken.includes(name)) return name;
  let n = 2;
  while (taken.includes(`${name}-${n}`)) n++;
  return `${name}-${n}`;
}

function takeSnapshot(page) {
  const { id, vm } = page;
  const running = !!vm.status?.running;
  const sm = modal(`Snapshot of ${vm.name}`, `<form class="stack" id="snap-form">
      <label>Name<input name="snapName" value="${freeSnapName(page.snapNames || [])}" maxlength="40" pattern="[A-Za-z0-9_.\\-]+" title="Letters, numbers, . _ and -" autocomplete="off" autocapitalize="none" spellcheck="false" required></label>
      <label>Note <span class="hint">(optional)</span><input name="snapNote" maxlength="300" placeholder="e.g. before the big update" autocomplete="off"></label>
      ${running ? '<div class="hint">The VM is on, so its memory is saved too. That can take a moment.</div>' : ''}</form>`,
    '<button class="btn" data-close>Cancel</button><button class="btn primary" id="snap-go" type="submit" form="snap-form">Take snapshot</button>');
  $('#snap-form', sm.root).onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: $('[name=snapName]', sm.root).value.trim(), note: $('[name=snapNote]', sm.root).value };
    const r = await act($('#snap-go', sm.root), () => api('POST', `/api/vms/${id}/snapshots`, body), running ? 'Live snapshot saved (with memory)' : 'Snapshot saved');
    if (r) { sm.close(); loadSnaps(page); }
  };
}

function cloneVm({ id, vm }) {
  const cm = modal(`Clone ${vm.name}`, `<div class="stack">
      <label>Name for the copy<input name="cname" value="${esc(nameFor(vm.name, 'copy'))}" maxlength="64"></label>
      ${vm.engine === 'qemu' ? locationField() : ''}
      <div class="hint">A full, independent copy. The copy gets its own forwarded ports, hostname and SSH host keys.</div></div>`,
    '<button class="btn" data-close>Cancel</button><button class="btn primary" id="clone-go">Clone</button>');
  $('#clone-go', cm.root).onclick = async (e) => {
    const name = $('[name=cname]', cm.root).value.trim();
    if (!name) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/clone`, { name, location: $('[name=location]', cm.root)?.value.trim() || undefined }), 'Cloning…');
    if (r) { cm.close(); location.hash = `#/vm/${r.id}`; }
  };
}

export function bindSnapshots(page) {
  $('#snap-take').onclick = () => takeSnapshot(page);
  $('#clone').onclick = () => cloneVm(page);
  loadSnaps(page);
}
