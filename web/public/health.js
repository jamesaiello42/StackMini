// The health check's card on a VM's page.
import { $, esc, api, act, opt } from '/common.js';
import { alertsOffHint } from '/alerts.js';

const WAIT = [[5, '5 minutes'], [10, '10 minutes'], [20, '20 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours']];

export function healthCard(vm) {
  if (vm.template) return '';
  const h = vm.health || {};
  const tart = vm.engine === 'tart';
  const waits = WAIT.some(([m]) => m === (h.minutes || 10)) ? WAIT : [...WAIT, [h.minutes, `${h.minutes} minutes`]].sort((a, b) => a[0] - b[0]); // a script can choose any number
  return `<form class="card stack" id="health-card">
    <h2 class="u-h2">Health check</h2>
    <div class="hint">Asks once a minute whether the system in the VM still answers, and does something when it stops answering.</div>
    <label>Check<select name="hkind">${opt(['', 'Off'], ...(tart ? [] : [['agent', 'The system (needs the guest agent)']]), ['web', 'A web page in the VM'], h.kind || '')}</select></label>
    <div class="stack hidden" id="health-more">
      <div class="grid2" id="health-web"><label>Port in the VM<input type="number" name="hport" min="1" max="65535" value="${esc(h.port || 80)}"></label>
        <label>Path<input name="hpath" maxlength="200" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(h.path || '/')}"></label></div>
      <div class="grid2"><label>When it doesn't answer for<select name="hminutes">${waits.map(([m, text]) => `<option value="${m}" ${m === (h.minutes || 10) ? 'selected' : ''}>${text}</option>`).join('')}</select></label>
        <label>Then<select name="haction">${tart ? opt(['alert', 'Send me an alert'], 'alert') : opt(['alert', 'Send me an alert'], ['restart', 'Restart it and send an alert'], h.action || 'alert')}</select></label></div>
      <div class="hint hidden" id="health-restart">Restarting is like pressing the reset button: what isn't saved in the VM is lost. It's done once, and not again until the VM has answered.${vm.os === 'windows' ? ' Windows can be busy with an update for long, so choose 1 hour or more.' : ''}</div>
    </div>
    <div class="hint hidden" id="health-alerts"></div>
    <div class="btn-row"><button class="btn small">Save</button><span class="hint" id="health-now"></span></div>
  </form>`;
}

const says = (now, health) => {
  if (!health) return '';
  if (now.state === 'ok') return '✅ It answers.';
  if (now.state === 'failing') return `<span class="error">It doesn't answer since ${esc(new Date(now.since || now.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}. ${esc(now.why || '')}</span>`;
  if (now.state === 'waiting') return `Not answering yet. ${esc(now.why || '')}. It's watched from its first answer on.`;
  if (now.state === 'unknown') return `${esc(now.why || '')}.`;
  return 'Watched when the VM is on.';
};

export async function drawHealthNow(id) {
  const box = $('#health-now');
  if (!box || $('#health-card button').disabled) return; // it's being saved
  const r = await api('GET', `/api/vms/${id}/health`).catch(() => null);
  if (r && box.isConnected && !$('#health-card button').disabled) box.innerHTML = says(r.now, r.health);
}

export function bindHealth(root, id) {
  const form = $('#health-card', root);
  if (!form) return;
  const f = (n) => $(`[name=${n}]`, form);
  const sync = () => {
    $('#health-alerts', form).classList.toggle('hidden', !f('hkind').value);
    $('#health-more', form).classList.toggle('hidden', !f('hkind').value);
    $('#health-web', form).classList.toggle('hidden', f('hkind').value !== 'web');
    $('#health-restart', form).classList.toggle('hidden', f('haction').value !== 'restart');
  };
  form.onchange = sync;
  sync();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const kind = f('hkind').value;
    const health = kind ? { kind, action: f('haction').value, minutes: Number(f('hminutes').value), ...(kind === 'web' ? { port: Number(f('hport').value), path: f('hpath').value.trim() || '/' } : {}) } : null;
    $('#health-now', form).textContent = kind ? 'Checking…' : '';
    const r = await act($('button', form), () => api('PUT', `/api/vms/${id}/health`, { health }), kind ? 'Health check is on' : 'Health check is off');
    if (r) $('#health-now', form).innerHTML = says(r.now, r.health);
    else drawHealthNow(id);
  };
  drawHealthNow(id);
  alertsOffHint($('#health-alerts', form), 'health');
}
