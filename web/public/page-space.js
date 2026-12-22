// What takes up space: machines, snapshots, backups, images and Recently deleted.
import { $, esc, fmtBytes, api } from '/common.js';

const row = (name, bytes, of, more = '') => `<div class="space-row"><div class="u-between u-gap8"><span class="u-break-word u-minw0">${name}</span><b class="u-nowrap">${bytes == null ? '–' : fmtBytes(bytes)}</b></div>
  ${more ? `<div class="hint">${more}</div>` : ''}${bytes == null ? '' : `<div class="progress"><div data-pct="${of ? Math.max(bytes ? 1 : 0, Math.round((bytes / of) * 100)) : 0}"></div></div>`}</div>`;
const biggest = (items) => Math.max(0, ...items.map((i) => i.bytes || 0));
const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function list(part, none, draw) {
  if (part.error) return `<div class="error">${esc(part.error)}</div>`;
  const most = biggest(part.items);
  const all = part.items.map((i) => draw(i, most));
  // the ten biggest are what matters; the rest is one tap away
  return !all.length ? `<div class="hint">${none}</div>` : all.slice(0, 10).join('') + (all.length > 10 ? `<details><summary>${all.length - 10} smaller</summary>${all.slice(10).join('')}</details>` : '');
}

export async function viewSpace() {
  const v = $('#view');
  v.innerHTML = '<div class="page-head"><div><h1>Storage</h1><div class="sub">What takes up space, biggest first.</div></div></div><div id="space"><div class="hint">Adding it up…</div></div>';
  let s;
  try { s = await api('GET', '/api/space'); } catch (e) { $('#space').innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const total = s.machines.bytes + s.images.bytes + s.backups.bytes + s.trash.bytes;
  const machine = (m, most) => row(`<a href="#/vm/${esc(m.id)}">${esc(m.name)}</a>${m.template ? ' <span class="tag">template</span>' : ''}`, m.bytes, most,
    [m.bytes == null ? 'not measured for this kind of VM' : `of ${m.diskGB} GB at most`, m.snapshots ? `${many(m.snapshots, 'snapshot')}${m.snapshotMemoryBytes ? ` with ${fmtBytes(m.snapshotMemoryBytes)} of saved memory` : ''}` : ''].filter(Boolean).join(' · '));
  $('#space').innerHTML = `<div class="grid2 u-items-start">
    <div class="card"><h2 class="u-h2">Together</h2><div class="hint u-my8">${fmtBytes(total)} used by StackMini${s.freeBytes == null ? '' : `, ${fmtBytes(s.freeBytes)} free on the drive with your machines`}.</div>
      ${[['Machines and their snapshots', s.machines], ['Backups', s.backups], ['Image library', s.images], ['Recently deleted', s.trash]].map(([name, p]) => row(name, p.error ? null : p.bytes, total)).join('')}</div>
    <div class="card"><h2 class="u-h2">Machines</h2><div class="hint u-my8">Old snapshots keep space in use. Delete ones you don't need, then use <b>Compact</b> on the machine's page.</div>${list(s.machines, 'No machines yet.', machine)}</div>
    <div class="card"><h2 class="u-h2">Backups</h2><div class="hint u-my8 u-break-all">${s.backups.folder ? `In ${esc(s.backups.folder)}. ` : ''}<a href="#/settings">Manage them in Settings</a></div>
      ${list(s.backups, 'No backups yet.', (b, most) => row(b.exists ? `<a href="#/vm/${esc(b.id)}">${esc(b.name)}</a>` : `${esc(b.name)} <span class="tag">machine deleted</span>`, b.bytes, most, many(b.count, 'backup')))}</div>
    <div class="card"><h2 class="u-h2">Image library</h2><div class="hint u-my8"><a href="#/isos">Manage images</a></div>
      ${list(s.images, 'No images.', (i, most) => row(`<span class="u-break-all">${esc(i.name)}</span>`, i.bytes, most, i.usedBy.length ? `In the drive of ${esc(i.usedBy.join(', '))}` : ''))}</div>
    <div class="card"><h2 class="u-h2">Recently deleted</h2><div class="hint u-my8">Erased by itself after 7 days. <a href="#/settings">Restore or erase in Settings</a></div>
      ${list(s.trash, 'Nothing here.', (t, most) => row(esc(t.name), t.bytes, most, `Erased on ${esc(new Date(t.purgeAt).toLocaleDateString())}`))}</div>
  </div>`;
}
