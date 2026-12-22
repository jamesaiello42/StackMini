// The power schedule and the timer: their card on a VM's page and its tag on the Machines page.
import { $, $$, esc, api, act, opt, modal } from '/common.js';

const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];

const lastLine = (vm) => {
  const l = vm.lastPower;
  if (!l) return '';
  const when = new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return l.ok ? `Last run ${when}: ${esc(l.did)}. ${esc(l.note || '')}`
    : `<span class="error">${when}: couldn't ${l.action === 'start' ? 'start it' : 'stop it'}. ${esc(l.error)}</span>`;
};

const AFTER = [[30, '30 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'], [480, '8 hours'], [720, '12 hours']];
const DOES = { start: ['Starts', 'on'], suspend: ['Suspends', 'off'], shutdown: ['Shuts down', 'off'] };
/** The timer's time, with the day when it isn't today. */
const timerAt = (t) => {
  const d = new Date(t.at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
};

function timerTag(vm) {
  if (!vm.timer || vm.template) return '';
  const [does, short] = DOES[vm.timer.action];
  return `<span class="tag accent" title="Timer: ${does.toLowerCase()} at ${esc(timerAt(vm.timer))}">⏳ ${short} ${esc(timerAt(vm.timer))}</span>`;
}

const timerBody = (vm) => {
  if (vm.timer) return `<div class="u-between u-gap8"><div><b>Timer:</b> ${DOES[vm.timer.action][0].toLowerCase()} at ${esc(timerAt(vm.timer))}</div><button class="btn small" id="timer-cancel">Cancel timer</button></div>`;
  const on = !!vm.status?.running;
  const does = on ? [...(vm.engine === 'tart' ? [] : [['suspend', 'Suspend']]), ['shutdown', 'Shut down']] : [['start', 'Start']];
  return `<div class="timer-row"><b>Timer</b>
    <select id="timer-does" aria-label="What to do">${opt(...does, does[0][0])}</select>
    <select id="timer-after" aria-label="When">${AFTER.map(([m, text]) => `<option value="${m}" ${m === 60 ? 'selected' : ''}>in ${text}</option>`).join('')}</select>
    <button class="btn small" id="timer-set">Set timer</button></div>`;
};

/** The timer's line on the card, for the VM as it is now. saved(vm) gets the changed VM. */
export function drawTimer(vm, saved) {
  const box = $('#timer-box');
  if (!box) return;
  const html = timerBody(vm);
  if (box.dataset.html === html) return; // the page refreshes itself: leave an open list alone
  box.dataset.html = html;
  box.innerHTML = html;
  const put = async (e, body, msg) => {
    const r = await act(e.target, () => api('PUT', `/api/vms/${vm.id}/timer`, body), msg);
    if (r) saved(r);
  };
  if ($('#timer-cancel')) $('#timer-cancel').onclick = (e) => put(e, { action: null }, 'Timer cancelled');
  else $('#timer-set').onclick = (e) => put(e, { action: $('#timer-does').value, minutes: Number($('#timer-after').value) }, 'Timer set');
}

/** The same, from a machine's card. */
export function timerModal(vm, after) {
  const m = modal(`Timer for ${vm.name}`, '<div id="timer-box"></div><div class="hint u-mt8">It works once. Nothing is forced off, and it goes on if you close this page.</div>', '<button class="btn" data-close>Close</button>');
  drawTimer(vm, () => { m.close(); after(); });
}

const IDLE = [[0, 'Keep it on'], ...[1, 2, 3, 4, 6, 8, 12].map((h) => [h, `Suspend after ${h} hour${h === 1 ? '' : 's'}`])];
const idleLine = (vm) => {
  const l = vm.lastIdle;
  if (!l) return '';
  const when = new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return l.ok ? `Last suspended ${when}.` : `<span class="error">${when}: couldn't be suspended. ${esc(l.error)}</span>`;
};
const canIdle = (vm) => vm.engine === 'qemu' && (vm.gpu3d || 'off') === 'off' && !vm.status?.encryption?.encrypted;

export function powerTag(vm) {
  if (!vm.power || vm.template) return timerTag(vm);
  const { start, stop, how } = vm.power;
  const off = how === 'suspend' ? 'suspends' : 'shuts down';
  const title = [start && `starts at ${start}`, stop && `${off} at ${stop}`].filter(Boolean).join(', ');
  return timerTag(vm) + `<span class="tag" title="Schedule: ${esc(title)}">⏰ ${esc(start && stop ? `${start}–${stop}` : start ? `on ${start}` : `off ${stop}`)}</span>`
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
    <div id="timer-box"></div>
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
    ${canIdle(vm) || vm.idle ? `<label>When it does nothing<select id="idle-hours">${opt(...IDLE, vm.idle?.hours || 0)}</select></label>
    <div class="hint">Idle means under 5% CPU, next to no network traffic and no console open, for all of that time. Leave a server that others count on switched on. <span id="idle-last">${idleLine(vm)}</span></div>` : ''}
  </div>`;
}

/** The result of the last run, when the page refreshes. */
export function drawPowerLast(vm) {
  if ($('#power-last')) $('#power-last').innerHTML = lastLine(vm);
  if ($('#idle-last')) $('#idle-last').innerHTML = idleLine(vm);
}

export function bindPower(root, vm, saved) {
  const card = $('#power-card', root);
  if (!card) return;
  const { id } = vm;
  drawTimer(vm, saved);
  const box = (n) => $(`[name="${n}"]`, card);
  const sync = () => {
    for (const k of ['pstart', 'pstop']) box(k).disabled = !box(`${k}-on`).checked;
    $('.power-how', card).classList.toggle('hidden', !box('pstop-on').checked);
    $('.power-more', card).classList.toggle('hidden', !box('pstart-on').checked && !box('pstop-on').checked);
  };
  box('pstart-on').onchange = sync;
  box('pstop-on').onchange = sync;
  sync();
  const idle = $('#idle-hours', card);
  if (idle) idle.onchange = async () => {
    const hours = Number(idle.value);
    const r = await act(null, () => api('PATCH', `/api/vms/${id}`, { idle: hours ? { hours } : null }), hours ? `It is suspended after ${hours} idle hour${hours === 1 ? '' : 's'}` : 'It stays on when idle');
    if (r) saved(r);
  };
  $('#power-save', card).onclick = async (e) => {
    const time = (k) => (box(`${k}-on`).checked ? box(k).value : null);
    const start = time('pstart'), stop = time('pstop');
    const power = start || stop ? { start, stop, how: box('phow').value, days: $$('[name=pday]:checked', card).map((d) => Number(d.value)) } : null;
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, { power }), power ? 'Schedule saved' : 'Schedule is off');
    if (r) saved(r);
  };
}
