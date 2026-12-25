// A Linux machine's updates: a card on its page that looks for them and installs them.
import { $, esc, api, act } from '/common.js';

const DOING = { checking: 'Looking for updates…', snapshot: 'Taking a snapshot first…', installing: 'Installing updates… It goes on if you leave.' };

export const updatesCard = (vm) => (vm.os === 'linux' && vm.engine === 'qemu' && !vm.template && !vm.isolated
  ? '<div class="card stack" id="updates-card"><h2 class="u-h2">Updates</h2><div class="stack" id="updates-now"></div></div>' : '');

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function body(vm, { updates: u, job }) {
  const busy = !!DOING[job?.state];
  const on = !!vm.status?.running && !vm.status.paused;
  const found = !u ? '' : `<div>${u.count ? `<b>${plural(u.count, 'update')} waiting</b>${u.security ? `, ${u.security} for security` : ''}` : '<b>Up to date</b>'} <span class="hint">${esc(new Date(u.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}</span></div>
    ${u.stale ? '<div class="hint">Some of its package lists couldn\'t be fetched, so there may be more. Check the machine\'s network.</div>' : ''}
    ${u.reboot ? '<div class="hint">It needs a restart to finish earlier updates.</div>' : ''}`;
  const result = busy ? `<div class="hint" role="status">${DOING[job.state]}</div>` : job?.state === 'failed' ? `<div class="error u-break-word">${esc(job.error)}</div>` : job?.did ? `<div class="hint" role="status">${esc(job.did)}.</div>` : '';
  const canSnap = !vm.status?.encryption?.encrypted;
  return `<div class="hint">For systems with apt or dnf that have the guest agent, such as Ubuntu and Debian. Nothing is restarted for you.</div>
    ${found}${result}
    ${job?.log && (busy || job.state === 'failed') ? '<pre class="log" id="updates-log"></pre>' : ''}
    ${busy ? '' : !on ? `<div class="hint">${vm.status?.paused ? 'Resume' : 'Start'} the machine to look for updates.</div>` : `${u?.count ? `<label class="check"><input type="checkbox" id="updates-snap" ${canSnap ? 'checked' : 'disabled'}> Take a snapshot first</label>
      ${canSnap ? '' : '<div class="hint">This machine can\'t take a snapshot while it is on. Back it up first if it matters.</div>'}` : ''}
    <div class="btn-row"><button class="btn small${u?.count ? '' : ' primary'}" id="updates-check">${u ? 'Look again' : 'Look for updates'}</button>${u?.count ? `<button class="btn small primary" id="updates-install">Install ${plural(u.count, 'update')}</button>` : ''}</div>`}`;
}

export async function drawUpdates(vm) {
  const box = $('#updates-now');
  if (!box) return;
  const turn = (box.dataset.turn = String(Number(box.dataset.turn || 0) + 1)); // the last call draws
  const url = `/api/vms/${vm.id}/updates`;
  const draw = (now) => {
    box.innerHTML = body(vm, now);
    const log = $('#updates-log', box);
    if (log) { log.textContent = now.job.log; log.scrollTop = log.scrollHeight; }
    const go = (what, send) => async (e) => { if (await act(e.target, () => api('POST', `${url}/${what}`, send()))) drawUpdates(vm); };
    if ($('#updates-check', box)) $('#updates-check', box).onclick = go('check', () => ({}));
    if ($('#updates-install', box)) $('#updates-install', box).onclick = go('install', () => ({ snapshot: $('#updates-snap', box).checked }));
  };
  for (;;) {
    let now;
    try { now = await api('GET', url); } catch (e) {
      if (!e.offline) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
    }
    if (!box.isConnected || box.dataset.turn !== turn) return;
    if (now) {
      draw(now);
      if (!DOING[now.job?.state]) return;
    }
    await new Promise((r) => setTimeout(r, 2000));
    if (!box.isConnected || box.dataset.turn !== turn) return;
  }
}
