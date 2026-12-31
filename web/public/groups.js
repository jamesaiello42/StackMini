// What can be done with all machines of a tag at once, on the Machines page: start, shut down,
// suspend, back up, take a snapshot, or run a command. Never force off.
import { $, $$, esc, state, api, toast, unlockVm } from '/common.js';
import { runCommandModal, canRunCommand } from '/run-command.js';

const many = (n) => `${n} machine${n === 1 ? '' : 's'}`;
const ready = (s) => !s.error && !s.pending && s.install !== 'creating' && s.install !== 'error';

const ACTIONS = {
  start: { label: 'Start', doing: 'Starting', done: 'started', can: (vm, s) => !s.running && ready(s) },
  stop: { label: 'Shut down', doing: 'Shutting down', done: 'asked to shut down', can: (vm, s) => s.running && !s.paused && !s.backup && ready(s) },
  suspend: { label: 'Suspend', doing: 'Suspending', done: 'suspended', can: (vm, s) => vm.engine === 'qemu' && s.running && !s.paused && !s.backup && !s.encryption?.encrypted && ready(s) },
  backup: { label: 'Back up', doing: 'Queueing', done: 'waiting for their backup, one after another', can: (vm, s) => ready(s) },
  snapshot: { label: 'Snapshot', doing: 'Taking a snapshot of', done: 'have a new snapshot', can: (vm, s) => !s.suspended && !s.backup && !(s.running && (vm.engine !== 'qemu' || s.encryption?.encrypted)) && ready(s) },
};

let job = null; // what the server runs or just finished: { id, action, finished, vms: [{ id, name, state, note, error }] }
let jobTags = null; // the tags it was started with here
let following = false;
let drawnFor = null; // what the bar was last drawn for: [shown, render]. A job goes on while the list or the tag changes

function confirmed(action, vms) {
  const names = vms.map((vm) => vm.name).join(', ');
  if (action === 'stop') return confirm(`Shut down ${many(vms.length)}?\n\n${names}\n\nEach one is asked to shut down, like pressing its power button. Nothing is forced off.`);
  if (action === 'suspend') return confirm(`Suspend ${many(vms.length)}?\n\n${names}\n\nTheir memory is saved to disk, and Start carries on where they were.`);
  if (action === 'backup') return confirm(`Back up ${many(vms.length)}?\n\n${names}\n\nThey're backed up one after another, and stay on.`);
  if (action === 'snapshot') return confirm(`Take a snapshot of ${many(vms.length)}?\n\n${names}\n\nA machine that's on stops for a moment while its memory is saved, which also takes that much room on the drive.`);
  const h = state.lastStats?.host;
  const freeMB = h ? h.memoryMB - (h.usedMemoryMB ?? h.memoryMB - h.freeMemoryMB) : null;
  const needMB = vms.reduce((sum, vm) => sum + vm.memoryMB, 0);
  if (freeMB == null || needMB <= freeMB) return true;
  const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
  return confirm(`Start ${many(vms.length)}?\n\n${names}\n\nTogether they can use ${gb(needMB)} of RAM, and the Mac has ${gb(freeMB)} free. It may get slow.`);
}

/** Shows a job until it's done. The server does the work, so leaving the page doesn't stop it. */
async function follow(redraw) {
  if (following) return;
  following = true;
  try {
    while (job && !job.finished) {
      await new Promise((r) => setTimeout(r, 700));
      const now = await api('GET', '/api/groups/latest').catch((e) => (e.offline ? null : {}));
      if (now) job = now.id ? now : null; // gone when StackMini was restarted
      redraw();
    }
  } finally { following = false; }
}

async function run(action, vms) {
  const ids = [];
  for (const vm of vms) {
    // the password is asked for now, while someone is here to type it
    if (action !== 'start' || !vm.status?.encryption?.locked || await unlockVm(vm.id)) ids.push(vm.id);
  }
  if (!ids.length) return;
  try { job = await api('POST', '/api/groups', { action, ids }); } catch (e) { toast(e.message, 'err'); }
}

let asked = false;
/** A job started before this page was opened (or on another device) is shown too. */
async function findJob(redraw) {
  if (asked) return;
  asked = true;
  const now = await api('GET', '/api/groups/latest').catch(() => null);
  if (now?.id && !now.finished && !job) { job = now; redraw(); follow(redraw); }
}

/** Draws the bar for the shown machines. Without a tag there is no group, so there is no bar. */
export function drawGroupBar(shown, render) {
  const box = $('#group-bar');
  if (!box) return;
  const tags = state.vmTags || [];
  const busy = job && !job.finished;
  drawnFor = [shown, render];
  const redraw = () => drawGroupBar(...drawnFor);
  findJob(redraw);
  $('#run-command').classList.toggle('hidden', tags.length > 0 || !!busy); // the bar has its own
  if (!tags.length && !busy) { box.innerHTML = ''; return; }
  const key = JSON.stringify(tags);
  const vms = shown.filter((vm) => !vm.template);
  const on = vms.filter((vm) => vm.status?.running).length;
  const lists = Object.fromEntries(Object.entries(ACTIONS).map(([a, x]) => [a, vms.filter((vm) => x.can(vm, vm.status || {}))]));
  const commandable = vms.filter(canRunCommand);
  const done = job ? job.vms.filter((r) => ['done', 'failed'].includes(r.state)).length : 0;
  const failed = job ? job.vms.filter((r) => r.state === 'failed').length : 0;
  const doing = busy ? job.vms.find((r) => r.state === 'running') : null;
  const report = !job ? '' : busy
    ? `<div class="hint" role="status">${ACTIONS[job.action].doing} ${Math.min(done + 1, job.vms.length)} of ${job.vms.length}${doing ? `: ${esc(doing.name)}` : ''}… It goes on if you leave.</div>`
    : jobTags !== key ? '' : `<div class="hint" role="status">${done - failed} of ${job.vms.length} ${ACTIONS[job.action].done}.</div>${
      job.vms.filter((r) => r.error || r.note).map((r) => `<div class="${r.error ? 'error' : 'hint'}">${esc(r.name)}: ${esc(r.error || r.note)}</div>`).join('')}`;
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
    jobTags = key;
    await run(action, lists[action]);
    redraw();
    await follow(redraw);
    render();
  }));
  $('#group-run', box).onclick = () => runCommandModal(commandable.map((vm) => vm.id));
}
