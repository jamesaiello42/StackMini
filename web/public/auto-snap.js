// Automatic snapshots: their settings under the Snapshots on a VM's page.
import { $, $$, esc, api, act, opt, WEEKDAYS } from '/common.js';

const lastLine = (vm) => {
  const l = vm.lastAutoSnap;
  if (!l) return '';
  const when = new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return !l.ok ? `<span class="error">${when}: no snapshot was taken. ${esc(l.error)}</span>`
    : l.suspended ? `${when}: skipped, because it was suspended.`
    : l.unchanged ? `${when}: it was off since the last one, so there was nothing new to keep.` : `Last one ${when}.`;
};

export function autoSnapForm(vm) {
  if (vm.template) return '';
  const s = vm.autoSnap || {};
  return `<details id="auto-snap" ${vm.autoSnap ? 'open' : ''}><summary>Automatic snapshots</summary><div class="stack">
    <div class="hint">${vm.engine === 'tart' ? 'Taken only while it is off at that time.' : "Pick a quiet time: a machine that's on stops for a moment while its memory is saved, which also takes that much room on the drive."} Only the last few automatic ones are kept. Yours are never deleted. A snapshot is on the same drive, so it doesn't replace a backup.</div>
    <div class="grid3 backup-policy">
      <label>Take one<select name="sschedule">${opt(['off', 'Never'], ['daily', 'Every day'], ['weekly', 'Every week'], s.schedule || 'off')}</select></label>
      <label class="s-day">On<select name="sweekday">${WEEKDAYS.map((d, i) => `<option value="${i}" ${(s.weekday ?? 0) === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
      <label class="s-set">At<input type="time" name="stime" value="${esc(s.time || '03:00')}"></label>
      <label class="s-set">Keep last<input type="number" name="skeep" min="1" max="30" value="${s.keep || 3}"></label>
    </div>
    <div class="btn-row"><button type="button" class="btn small" id="auto-snap-save">Save</button><span class="hint" id="auto-snap-last">${lastLine(vm)}</span></div></div></details>`;
}

export function drawAutoSnapLast(vm) {
  if ($('#auto-snap-last')) $('#auto-snap-last').innerHTML = lastLine(vm);
}

export function bindAutoSnap(root, id, saved) {
  const box = $('#auto-snap', root);
  if (!box) return;
  const field = (n) => $(`[name=${n}]`, box);
  const sync = () => {
    const schedule = field('sschedule').value;
    $$('.s-set', box).forEach((el) => el.classList.toggle('hidden', schedule === 'off'));
    $('.s-day', box).classList.toggle('hidden', schedule !== 'weekly');
  };
  field('sschedule').onchange = sync;
  sync();
  $('#auto-snap-save', box).onclick = async (e) => {
    const schedule = field('sschedule').value;
    const autoSnap = schedule === 'off' ? null : { schedule, time: field('stime').value, weekday: Number(field('sweekday').value), keep: Number(field('skeep').value) };
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, { autoSnap }), autoSnap ? 'Automatic snapshots are on' : 'Automatic snapshots are off');
    if (r) saved(r);
  };
}
