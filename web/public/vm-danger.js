// The Danger zone card on a VM's page: protecting and deleting it.
import { $, esc, api, act, modal } from '/common.js';
import { drawDrives } from '/vm-drives.js';
import { loadSnaps } from '/vm-snapshots.js';

export const dangerCard = (vm) => `
        <div class="card stack">
          <h2 class="u-h2">Danger zone</h2>
          <div class="hint">${vm.engine === 'tart' ? 'Deleting removes the VM and its disk permanently.' : 'Deleted machines stay in <a href="#/settings">Settings → Recently deleted</a> for 7 days, where you can restore them, unless you choose to delete permanently.'} ISOs in the library are kept.</div>
          <label class="check"><input type="checkbox" id="protect" ${vm.protected ? 'checked' : ''}> Protect this machine</label>
          <div class="hint">A protected machine can't be deleted, forced off, reset or put back to a snapshot, and its disks can't be removed. Shutting down and suspending still work.</div>
          <div><button class="btn danger" id="delete" ${vm.protected ? 'disabled' : ''}>Delete machine…</button></div>
        </div>`;

function deleteModal(page) {
  const { id, vm } = page;
  const tart = vm.engine === 'tart';
  const m = modal(`Delete ${vm.name}`, `<div class="stack">
    <div class="hint" id="del-hint"></div>
    <label class="check"><input type="checkbox" name="permanent" ${tart ? 'checked disabled' : ''}> Delete permanently (can't be undone)</label>
    <label>Type the machine name to confirm<input name="confirmName" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(vm.name)}"></label>
  </div>`, '<button class="btn" data-close>Cancel</button><button class="btn danger" id="del-go" disabled>Delete</button>');
  const perm = $('[name=permanent]', m.root), typed = $('[name=confirmName]', m.root), go = $('#del-go', m.root);
  const sync = () => {
    $('#del-hint', m.root).textContent = perm.checked
      ? `${page.vm.name} and its disk are erased right away.${tart ? ' macOS machines live in Tart\'s own storage, so they can\'t go to Recently deleted.' : ''}`
      : `${page.vm.name} goes to Settings → Recently deleted. You can restore it for 7 days; after that it is erased.`;
    go.textContent = perm.checked ? 'Delete permanently' : 'Delete';
    go.disabled = typed.value !== page.vm.name;
  };
  perm.onchange = sync;
  typed.oninput = sync;
  sync();
  typed.focus();
  go.onclick = async () => {
    if (typed.value !== page.vm.name) return;
    const r = await act(go, () => api('DELETE', `/api/vms/${id}${perm.checked ? '?permanent=1' : ''}`), perm.checked ? 'Deleted permanently' : 'Moved to Recently deleted (Settings) for 7 days');
    if (r) { m.close(); location.hash = '#/'; }
  };
}

export function bindDanger(page) {
  const { id } = page;
  $('#protect').onchange = async (e) => {
    const on = e.target.checked;
    const r = await act(null, () => api('PATCH', `/api/vms/${id}`, { protected: on }), on ? 'Protected' : 'Not protected anymore');
    if (!r) { e.target.checked = !on; return; }
    page.vm = r;
    $('#delete').disabled = on;
    page.drawHead(); drawDrives(page); loadSnaps(page);
  };
  $('#delete').onclick = () => deleteModal(page);
}
