// The list of backups, on a VM's page and in Settings.
import { $$, esc, fmtBytes, api, act, nameFor } from '/common.js';

export function backupRows(list, { showVm = false } = {}) {
  if (!list.length) return '<div class="hint">No backups yet.</div>';
  return `<table><tbody>${list.map((b) => `<tr>
    ${showVm ? `<td class="name"><b>${esc(b.vmName)}</b>${b.vmExists ? '' : ' <span class="tag">VM deleted</span>'}</td>` : ''}
    <td>${new Date(b.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}<div class="hint">${fmtBytes(b.sizeBytes)}${b.live ? ' · live' : ''}${b.compressed ? ' · compressed' : ''}</div></td>
    <td class="u-right u-nowrap"><button class="btn small" data-brestore="${esc(b.path)}" data-bname="${esc(b.vmName)}" title="Creates a new VM; the original is not touched">Restore as new VM</button>
    <button class="btn small danger" data-bdel="${esc(b.path)}">Delete</button></td></tr>`).join('')}</tbody></table>`;
}

export function bindBackupRows(root, reload) {
  $$('[data-brestore]', root).forEach((b) => (b.onclick = async () => {
    const name = prompt('Name for the restored VM (your existing VM is not touched)', nameFor(b.dataset.bname, '(restored)'));
    if (!name) return;
    const r = await act(b, () => api('POST', '/api/backups/restore', { path: b.dataset.brestore, name }), 'Restoring…');
    if (r) location.hash = `#/vm/${r.id}`;
  }));
  $$('[data-bdel]', root).forEach((b) => (b.onclick = async () => {
    if (!confirm('Delete this backup permanently?')) return;
    await act(b, () => api('DELETE', `/api/backups?path=${encodeURIComponent(b.dataset.bdel)}`), 'Backup deleted');
    reload();
  }));
}
