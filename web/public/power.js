// The power schedule: its card on a VM's page and its tag on the Machines page.
import { $, $$, esc, api, act, opt } from '/common.js';

const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];

const lastLine = (vm) => {
  const l = vm.lastPower;
  if (!l) return '';
  const when = new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return l.ok ? `Last run ${when}: ${esc(l.did)}. ${esc(l.note || '')}`
    : `<span class="error">${when}: couldn't ${l.action === 'start' ? 'start it' : 'stop it'}. ${esc(l.error)}</span>`;
};

export function powerTag(vm) {
  if (!vm.power || vm.template) return '';
  const { start, stop, how } = vm.power;
  const off = how === 'suspend' ? 'suspends' : 'shuts down';
  const title = [start && `starts at ${start}`, stop && `${off} at ${stop}`].filter(Boolean).join(', ');
  return `<span class="tag" title="Schedule: ${esc(title)}">⏰ ${esc(start && stop ? `${start}–${stop}` : start ? `on ${start}` : `off ${stop}`)}</span>`
    + (vm.lastPower && !vm.lastPower.ok ? `<span class="tag err-tag" title="${esc(vm.lastPower.error)}">schedule failed</span>` : '');
}

export function powerCard(vm) {
  if (vm.template) return '';
  const p = vm.power || {};
  const tart = vm.engine === 'tart';
  // these can't be suspended (their page says why when you try)
  const how = p.how || (tart || (vm.gpu3d || 'off') !== 'off' || vm.status?.encryption?.encrypted ? 'shutdown' : 'suspend');
  const days = p.days || DAYS.map(([d]) => d);
  return `<div class="card stack" id="power-card">
    <h2 class="u-h2">Schedule</h2>
    <div class="hint">Turn this VM on and off by itself, for example on at 08:00 and suspended at 23:00, so it doesn't use the Mac's memory all night.</div>
    <div class="grid2">
      <label class="check"><input type="checkbox" name="pstart-on" ${p.start ? 'checked' : ''}> Start at <input type="time" name="pstart" aria-label="Start time" value="${esc(p.start || '08:00')}"></label>
      <label class="check"><input type="checkbox" name="pstop-on" ${p.stop ? 'checked' : ''}> Stop at <input type="time" name="pstop" aria-label="Stop time" value="${esc(p.stop || '23:00')}"></label>
    </div>
    <div class="power-more stack">
      <label class="power-how">To stop it<select name="phow">${tart ? opt(['shutdown', 'Shut down'], how) : opt(['suspend', 'Suspend: carries on where it was'], ['shutdown', 'Shut down'], how)}</select></label>
      <div class="power-days" role="group" aria-label="Days">${DAYS.map(([d, name]) => `<label class="check"><input type="checkbox" name="pday" value="${d}" ${days.includes(d) ? 'checked' : ''}> ${name}</label>`).join('')}</div>
      <div class="hint">${vm.os === 'macos' ? 'macOS asks before it shuts down and waits for a click in the console, so stopping it by schedule needs you there.' : 'A shutdown is only a request, never forced: a VM that ignores it keeps running.'} A time that passed more than 10 minutes ago, because the Mac was asleep or off, is skipped.</div>
    </div>
    <div class="btn-row"><button class="btn small" id="power-save">Save schedule</button><span class="hint" id="power-last">${lastLine(vm)}</span></div>
  </div>`;
}

/** The result of the last run, when the page refreshes. */
export function drawPowerLast(vm) {
  if ($('#power-last')) $('#power-last').innerHTML = lastLine(vm);
}

export function bindPower(root, id, saved) {
  const card = $('#power-card', root);
  if (!card) return;
  const box = (n) => $(`[name="${n}"]`, card);
  const sync = () => {
    for (const k of ['pstart', 'pstop']) box(k).disabled = !box(`${k}-on`).checked;
    $('.power-how', card).classList.toggle('hidden', !box('pstop-on').checked);
    $('.power-more', card).classList.toggle('hidden', !box('pstart-on').checked && !box('pstop-on').checked);
  };
  box('pstart-on').onchange = sync;
  box('pstop-on').onchange = sync;
  sync();
  $('#power-save', card).onclick = async (e) => {
    const time = (k) => (box(`${k}-on`).checked ? box(k).value : null);
    const start = time('pstart'), stop = time('pstop');
    const power = start || stop ? { start, stop, how: box('phow').value, days: $$('[name=pday]:checked', card).map((d) => Number(d.value)) } : null;
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, { power }), power ? 'Schedule saved' : 'Schedule is off');
    if (r) saved(r);
  };
}
