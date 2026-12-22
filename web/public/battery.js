// The Host page's card for a power cut: what happens to the VMs when the Mac runs on a battery or UPS.
import { $, api, act } from '/common.js';
import { alertsOffHint } from '/alerts.js';

const nowLine = (p) => {
  const left = p.percent != null ? `, ${p.percent}% left` : '';
  if (p.source === 'ups') return `The Mac runs on its UPS now${left}.`;
  if (p.source === 'battery') return `The Mac runs on its battery now${left}.`;
  return p.present ? `The Mac has mains power now, and its battery or UPS is at ${p.percent}%.` : 'macOS sees no battery and no UPS. Connect the UPS to the Mac by USB.';
};

/** Fills #battery-box; nothing on a computer where this can't be told. */
export async function drawBattery() {
  const box = $('#battery-box');
  if (!box) return;
  const s = await api('GET', '/api/host/battery').catch(() => null);
  if (!s?.power.supported || !box.isConnected) return;
  box.innerHTML = `<h2>Power cut</h2><form class="card stack" id="battery-form">
    <label class="check"><input type="checkbox" name="bat-on" ${s.on ? 'checked' : ''}> Suspend my VMs when the Mac runs on a battery or UPS</label>
    <div class="grid2"><label>After this many minutes<input type="number" name="bat-minutes" min="0" max="240" required value="${s.minutes}"></label>
      <label>Or when this much is left (%)<input type="number" name="bat-percent" min="10" max="95" required value="${s.percent}"></label></div>
    <label class="check"><input type="checkbox" name="bat-resume" ${s.resume ? 'checked' : ''}> Start them again when the power is back</label>
    <div class="hint"><span id="battery-now"></span> A VM that can't be suspended is shut down. On a MacBook, this also happens whenever you unplug it.</div>
    <div class="hint" id="battery-alerts"></div>
    <div><button class="btn small">Save</button></div></form>`;
  $('#battery-now').textContent = nowLine(s.power);
  alertsOffHint($('#battery-alerts'), 'power');
  const form = $('#battery-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = (n) => $(`[name=bat-${n}]`, form);
    const r = await act($('button', form), () => api('PUT', '/api/host/battery', {
      on: f('on').checked, minutes: Number(f('minutes').value), percent: Number(f('percent').value), resume: f('resume').checked }), 'Saved');
    if (r && form.isConnected) $('#battery-now').textContent = nowLine(r.power);
  };
}
