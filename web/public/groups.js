// What can be done with all machines of a tag at once, on the Machines page: start, shut down,
// suspend, or run a command. Never force off.
import { $, $$, esc, state, api } from '/common.js';
import { runCommandModal, canRunCommand } from '/run-command.js';

const many = (n) => `${n} machine${n === 1 ? '' : 's'}`;
const ready = (s) => !s.error && !s.pending && s.install !== 'creating' && s.install !== 'error';

const ACTIONS = {
  start: { label: 'Start', doing: 'Starting', done: 'started', can: (vm, s) => !s.running && ready(s) },
  stop: { label: 'Shut down', doing: 'Shutting down', done: 'asked to shut down', can: (vm, s) => s.running && !s.paused && !s.backup && ready(s) },
  suspend: { label: 'Suspend', doing: 'Suspending', done: 'suspended', can: (vm, s) => vm.engine === 'qemu' && s.running && !s.paused && !s.backup && !s.encryption?.encrypted && ready(s) },
};

let job = null; // what runs or just finished: { action, tags, total, at, name, errors, finished }

function confirmed(action, vms) {
  const names = vms.map((vm) => vm.name).join(', ');
  if (action === 'stop') return confirm(`Shut down ${many(vms.length)}?\n\n${names}\n\nEach one is asked to shut down, like pressing its power button. Nothing is forced off.`);
  if (action === 'suspend') return confirm(`Suspend ${many(vms.length)}?\n\n${names}\n\nTheir memory is saved to disk, and Start carries on where they were.`);
  const h = state.lastStats?.host;
  const freeMB = h ? h.memoryMB - (h.usedMemoryMB ?? h.memoryMB - h.freeMemoryMB) : null;
  const needMB = vms.reduce((sum, vm) => sum + vm.memoryMB, 0);
  if (freeMB == null || needMB <= freeMB) return true;
  const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
  return confirm(`Start ${many(vms.length)}?\n\n${names}\n\nTogether they can use ${gb(needMB)} of RAM, and the Mac has ${gb(freeMB)} free. It may get slow.`);
}

async function run(action, vms, tags, redraw) {
  job = { action, tags, total: vms.length, at: 0, name: '', errors: [], finished: false };
  for (const vm of vms) {
    job.at++;
    job.name = vm.name;
    redraw();
    try {
      const r = await api('POST', `/api/vms/${vm.id}/${action}`);
      const note = r.start?.warning || r.stop?.note;
      if (note) job.errors.push([vm.name, note, true]);
    } catch (e) {
      job.errors.push([vm.name, e.message, false]);
      if (e.offline) break; // the others would only fail the same way
    }
  }
  job.finished = true;
}

/** Draws the bar for the shown machines. Without a tag there is no group, so there is no bar. */
export function drawGroupBar(shown, render) {
  const box = $('#group-bar');
  if (!box) return;
  const tags = state.vmTags || [];
  const busy = job && !job.finished;
  $('#run-command').classList.toggle('hidden', tags.length > 0 || !!busy); // the bar has its own
  if (!tags.length && !busy) { box.innerHTML = ''; return; }
  const key = JSON.stringify(tags);
  const vms = shown.filter((vm) => !vm.template);
  const on = vms.filter((vm) => vm.status?.running).length;
  const lists = Object.fromEntries(Object.entries(ACTIONS).map(([a, x]) => [a, vms.filter((vm) => x.can(vm, vm.status || {}))]));
  const commandable = vms.filter(canRunCommand);
  const failed = job ? job.errors.filter((e) => !e[2]).length : 0;
  const report = !job ? '' : busy
    ? `<div class="hint" role="status">${ACTIONS[job.action].doing} ${job.at} of ${job.total}: ${esc(job.name)}…</div>`
    : job.tags !== key ? '' : `<div class="hint" role="status">${job.at - failed} of ${job.total} ${ACTIONS[job.action].done}.</div>${
      job.errors.map(([name, text, isNote]) => `<div class="${isNote ? 'hint' : 'error'}">${esc(name)}: ${esc(text)}</div>`).join('')}`;
  // redrawn every few seconds: leave it alone when nothing changed, so a press isn't lost
  const html = `<div class="card group-bar"><div><b>${esc(tags.join(' + ') || 'Group')}</b> <span class="hint">${many(vms.length)}, ${on} on</span></div>
    <div class="btn-row">${Object.entries(ACTIONS).map(([a, x]) => `<button type="button" class="btn small" data-group="${a}" ${busy || !lists[a].length ? 'disabled' : ''}>${x.label} ${lists[a].length || ''}</button>`).join('')}
      <button type="button" class="btn small" id="group-run" ${commandable.length ? '' : 'disabled'}>Run a command…</button></div>${report}</div>`;
  if (box.dataset.html !== html || !box.firstChild) {
    box.dataset.html = html;
    box.innerHTML = html;
  }
  $$('[data-group]', box).forEach((b) => (b.onclick = async () => {
    const action = b.dataset.group;
    if (!confirmed(action, lists[action])) return;
    await run(action, lists[action], key, () => drawGroupBar(shown, render));
    render();
  }));
  $('#group-run', box).onclick = () => runCommandModal(commandable.map((vm) => vm.id));
}
