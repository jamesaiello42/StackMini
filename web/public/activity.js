// What happened: a card with the last few things on a VM's page and the Host page, and a page with all of them.
import { $, esc, state, api } from '/common.js';

const TEXT = {
  start: 'Started', stop: 'Asked to shut down', kill: 'Forced off', reset: 'Reset', pause: 'Paused', resume: 'Resumed', suspend: 'Suspended',
  'schedule-start': 'Started on schedule', 'schedule-stop': 'Stopped on schedule', 'timer-start': 'Started by its timer', 'timer-stop': 'Stopped by its timer',
  settings: 'Settings changed', 'idle-suspend': 'Suspended because it was idle', 'updates-install': 'Updates installed', crash: 'Crashed', restarted: 'Restarted', health: "Didn't answer", 'health-on': 'Health check turned on', 'health-off': 'Health check turned off',
  'battery-on': 'Suspending during a power cut turned on', 'battery-off': 'Suspending during a power cut turned off', backup: 'Backed up', 'backup-ask': 'Asked for a backup', 'backup-delete': 'Backup deleted',
  snapshot: 'Snapshot taken', 'snapshot-restore': 'Went back to a snapshot', 'snapshot-delete': 'Snapshot deleted',
  delete: 'Moved to Recently deleted', 'delete-permanent': 'Deleted for good', 'restore-from-trash': 'Restored from Recently deleted',
  'disk-delete': 'Disk removed', encrypt: 'Encrypted', decrypt: 'Decrypted', 'password-change': 'Encryption password changed',
  'run-command': 'Command run', 'container-deploy': 'Container deployed', 'container-remove': 'Container removed', 'app-password': "An app's password shown", filecheck: 'File check', 'shares-live': 'Shared folders changed',
  'alerts-on': 'Alerts turned on', 'alerts-off': 'Alerts turned off', 'token-create': 'API token made', 'token-revoke': 'API token revoked',
  'device-login-on': 'Sign-in with a code turned on', 'device-login-off': 'Sign-in with a code turned off',
  'device-code-create': 'A device asked to sign in', 'device-code-approve': 'Device signed in', 'device-code-deny': 'Device refused', 'device-code-expire': 'Sign-in code ran out',
  'rdp-open': 'Remote Desktop opened', 'rdp-enable': 'Remote Desktop turned on', 'rdp-forget': 'Saved Remote Desktop password removed',
  'rdp-lan-on': 'Remote Desktop opened to the network', 'rdp-lan-off': 'Remote Desktop closed to the network',
  'share-create': 'Share link made', 'share-open': 'Share link opened', 'share-revoke': 'Share link revoked', 'share-expire': 'Share link ran out',
  'share-start': 'Started from a share link', 'share-stop': 'Shut down from a share link', 'share-upload': 'File sent through a share link',
  'share-download': 'File taken through a share link', 'share-rdp-open': 'Remote Desktop opened through a share link',
};
const words = (action) => { const t = String(action).replace(/-/g, ' '); return t[0].toUpperCase() + t.slice(1); };

/** Who did it, when that says something: "web app" is StackMini itself, and its actions say so already. */
const who = (e) => [e.source === 'web app' ? '' : String(e.source || '').replace(/^web session.*/, 'you'), e.source === 'web app' ? '' : e.ip?.replace(/^::ffff:/, '')].filter(Boolean).join(', ');

function rows(list, { names = true } = {}) {
  let day = '';
  return list.map((e) => {
    const d = new Date(e.at);
    const today = d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    const head = today !== day ? `<div class="act-day">${esc(today)}</div>` : '';
    day = today;
    const vm = names && e.vmName ? (state.knownVms?.has(e.vmId) ? `<a href="#/vm/${esc(e.vmId)}">${esc(e.vmName)}</a>` : esc(e.vmName)) : '';
    const more = [e.snapshot, ...(e.changes || []), e.error ? '' : e.did, who(e)].filter(Boolean).map(esc).join(' · ');
    return `${head}<div class="act-row"><time datetime="${esc(e.at)}">${esc(d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</time>
      <div class="u-minw0"><div class="u-break-word">${vm ? `<b>${vm}</b> ` : ''}${esc(TEXT[e.action] || words(e.action))}${e.error ? ' <span class="tag err-tag">failed</span>' : ''}</div>
      ${more ? `<div class="hint u-break-word">${more}</div>` : ''}${e.error ? `<div class="error u-break-word">${esc(e.error)}</div>` : ''}</div></div>`;
  }).join('') || '<div class="hint">Nothing yet.</div>';
}

export const activityCard = () => `<div class="card stack" id="activity-card"><div class="u-between u-gap8"><h2 class="u-h2">Activity</h2><a class="btn small ghost" href="#/activity">See all</a></div><div class="act-list hint">Loading…</div></div>`;

/** Fills an activityCard: of one VM, or of everything. */
export async function drawActivity(card, id = null) {
  if (id) $('a', card).href = `#/activity/${id}`;
  const [list, vms] = await Promise.all([api('GET', `/api/activity?limit=6${id ? `&vm=${id}` : ''}`).catch((e) => ({ error: e.message })), id ? null : api('GET', '/api/vms').catch(() => null)]);
  if (vms) state.knownVms = new Set(vms.map((vm) => vm.id));
  const box = $('.act-list', card);
  box.classList.remove('hint');
  box.innerHTML = list.error ? `<div class="error">${esc(list.error)}</div>` : rows(list, { names: !id });
}

export async function viewActivity(id = null) {
  const v = $('#view');
  v.innerHTML = `<div class="page-head"><div><h1>Activity</h1><div class="sub">What happened to your machines, newest first. Times are in this device's time zone.</div></div></div>
    <div class="vm-filter"><input type="search" id="act-search" placeholder="Search machine, action, snapshot…" aria-label="Search activity"></div>
    <div class="card" id="act-all"><div class="hint">Loading…</div></div>`;
  const [vms, list] = await Promise.all([api('GET', '/api/vms').catch(() => []), api('GET', `/api/activity?limit=200${id ? `&vm=${encodeURIComponent(id)}` : ''}`).catch((e) => ({ error: e.message }))]);
  state.knownVms = new Set(vms.map((vm) => vm.id));
  const box = $('#act-all');
  if (!box) return; // another page was opened meanwhile
  const one = vms.find((vm) => vm.id === id);
  if (one) $('.page-head .sub').innerHTML = `Of <a href="#/vm/${esc(id)}">${esc(one.name)}</a>, newest first. <a href="#/activity">Show all machines</a>`;
  if (list.error) { box.innerHTML = `<div class="error">${esc(list.error)}</div>`; return; }
  const draw = () => {
    const find = $('#act-search').value.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = list.filter((e) => { const text = [e.vmName, TEXT[e.action], e.action, e.snapshot, ...(e.changes || []), e.error, e.source, e.error ? 'failed' : ''].join(' ').toLowerCase(); return find.every((w) => text.includes(w)); });
    box.innerHTML = list.length && !shown.length ? '<div class="hint">Nothing matches.</div>' : rows(shown, { names: !one });
  };
  $('#act-search').oninput = draw;
  draw();
}
