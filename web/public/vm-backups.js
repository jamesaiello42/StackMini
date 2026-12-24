// The Backups card on a VM's page: its own backups and their schedule.
import { $, $$, esc, fmtBytes, api, act, opt, WEEKDAYS } from '/common.js';
import { backupRows, bindBackupRows } from '/backups.js';

export const backupsCard = (vm) => `
        <div class="card stack" id="backup-card">
          <div class="u-between u-gap8">
            <h2 class="u-h2">Backups</h2>
            <button class="btn small primary" id="backup-now">Back up now</button>
          </div>
          <div class="hint">Saved to <code id="backup-dest">…</code> (change it in Settings). Running VMs are backed up live without pausing them.</div>
          ${vm.template ? '' : `<div class="grid3 backup-policy">
            <label>Schedule<select name="bschedule">${opt(['off', 'Off'], ['daily', 'Daily'], ['weekly', 'Weekly'], vm.backup?.schedule || 'off')}</select></label>
            <label class="b-time">At<input type="time" name="btime" value="${esc(vm.backup?.time || '03:00')}"></label>
            <label class="b-keep">Keep last<input type="number" name="bkeep" min="1" max="365" value="${vm.backup?.keep || 7}"></label>
            <label class="b-day">On<select name="bweekday">${WEEKDAYS.map((d, i) => `<option value="${i}" ${(vm.backup?.weekday ?? 0) === i ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
          </div>
          <div class="btn-row"><button class="btn small" id="backup-save">Save schedule</button><span class="hint" id="backup-last"></span></div>`}
          <div id="backup-list"></div>
        </div>`;

export function drawLastBackup(vm) {
  const lb = vm.lastBackup;
  const el = $('#backup-last');
  if (!el) return;
  el.innerHTML = !lb ? 'No backup yet.' : lb.ok ? `Last backup ${new Date(lb.at).toLocaleString()} (${fmtBytes(lb.sizeBytes)})` : `<span class="error">Last backup failed: ${esc(lb.error)}</span>`;
}

export async function loadBackups(id) {
  const data = await api('GET', '/api/backups').catch((e) => ({ error: e.message }));
  if (!$('#backup-list')) return;
  if (data.error) { $('#backup-list').innerHTML = `<div class="error">${esc(data.error)}</div>`; return; }
  $('#backup-dest').textContent = data.dest;
  $('#backup-list').innerHTML = backupRows(data.backups.filter((b) => b.vmId === id));
  bindBackupRows($('#backup-list'), () => loadBackups(id));
}

export function bindBackups(v, page) {
  const { id } = page;
  const policyUi = () => {
    const sched = $('[name=bschedule]', v)?.value;
    if (!sched) return;
    $$('.b-time, .b-keep', v).forEach((el) => el.classList.toggle('hidden', sched === 'off'));
    $$('.b-day', v).forEach((el) => el.classList.toggle('hidden', sched !== 'weekly'));
  };
  if ($('[name=bschedule]', v)) { $('[name=bschedule]', v).onchange = policyUi; policyUi(); }
  drawLastBackup(page.vm);
  loadBackups(id);
  $('#backup-now').onclick = (e) => act(e.target, () => api('POST', `/api/vms/${id}/backup`), 'Backup started');
  if ($('#backup-save')) $('#backup-save').onclick = async (e) => {
    const body = { backup: { schedule: $('[name=bschedule]', v).value, time: $('[name=btime]', v).value, keep: parseInt($('[name=bkeep]', v).value, 10), weekday: parseInt($('[name=bweekday]', v).value, 10) } };
    const r = await act(e.target, () => api('PATCH', `/api/vms/${id}`, body), 'Backup schedule saved');
    if (r) page.vm = r;
  };
}
