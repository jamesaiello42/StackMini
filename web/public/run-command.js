// Run one command in several machines through their guest agent, with the results side by side.
import { $, $$, esc, api, modal, toast } from '/common.js';

/** Running, with an agent to ask, and not cut off on purpose. */
export const canRunCommand = (vm) => vm.engine === 'qemu' && !vm.template && !vm.isolated && !vm.pending && !!vm.status?.running && !vm.status.paused;

const STATE = {
  waiting: ['', 'Waiting'], running: ['', 'Running…'], done: ['ok', 'Done'], failed: ['err-tag', 'Failed'],
};
const label = (r) => (r.state === 'done' && r.code !== 0 ? ['warn-tag', `Ended with ${r.code}`] : STATE[r.state]);

function drawResults(box, run) {
  const left = run.vms.filter((r) => ['waiting', 'running'].includes(r.state)).length;
  $('.run-sum', box).textContent = left ? `${run.vms.length - left} of ${run.vms.length} done` : `Done on ${run.vms.length === 1 ? '1 machine' : `${run.vms.length} machines`}`;
  for (const r of run.vms) {
    const el = $(`[data-run-vm="${r.id}"]`, box);
    const [cls, text] = label(r);
    $('.tag', el).className = `tag ${cls}`;
    $('.tag', el).textContent = text;
    const out = r.error || r.output || (r.state === 'done' ? '(no output)' : '');
    const pre = $('pre', el);
    if (pre.textContent !== out) pre.textContent = out;
    pre.classList.toggle('hidden', !out);
    $('.run-cut', el).classList.toggle('hidden', !r.truncated);
  }
  return left;
}

async function showRun(run) {
  const m = modal('Run a command', `<div class="stack"><pre class="log run-command"></pre><div class="hint run-sum" role="status"></div>
    <div class="run-grid">${run.vms.map((r) => `<div class="run-vm" data-run-vm="${r.id}"><div class="u-between u-gap8"><b class="u-break-word">${esc(r.name)}</b><span class="tag"></span></div>
      <div class="hint run-cut hidden">Only the end of the output is shown.</div><pre class="log" tabindex="0"></pre></div>`).join('')}</div>
    <div class="error" id="run-err"></div></div>`,
  '<button class="btn ghost" data-close>Close</button><button class="btn primary" id="run-again">Run another…</button>');
  m.root.classList.add('run-modal');
  $('.run-command', m.root).textContent = run.command;
  $('#run-again', m.root).onclick = () => runCommandModal(run.vms.map((r) => r.id), run.command);
  let left = drawResults(m.root, run);
  while (left) {
    await new Promise((r) => setTimeout(r, 1000));
    if (!m.root.isConnected) return; // closed: it goes on, and "Show the last results" brings it back
    try {
      left = drawResults(m.root, await api('GET', `/api/runs/${run.id}`));
      $('#run-err', m.root).textContent = '';
    } catch (e) {
      $('#run-err', m.root).textContent = e.message;
      if (!e.offline) return;
    }
  }
}

export async function runCommandModal(chosen = [], command = '') {
  const [vms, last, kept] = await Promise.all([api('GET', '/api/vms').catch(() => []), api('GET', '/api/runs/latest').catch(() => null), api('GET', '/api/commands').catch(() => [])]);
  let saved = kept;
  const able = vms.filter(canRunCommand).sort((a, b) => a.name.localeCompare(b.name));
  const m = modal('Run a command', `<form class="stack" id="run-form">
    <div class="run-saved hidden"><select id="run-pick-saved" aria-label="Saved commands"></select><button type="button" class="btn small" id="run-forget">Remove</button></div>
    <label>Command<textarea name="command" class="mono" rows="3" maxlength="4000" required autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="apt-get update &amp;&amp; apt-get -y upgrade"></textarea></label>
    <div class="hint">It runs with full rights: as root in <b>sh</b> on Linux, as SYSTEM in <b>PowerShell</b> on Windows. It can't answer questions, so use options such as <code>-y</code>. StackMini waits up to 10 minutes.</div>
    <div><button type="button" class="btn small ghost" id="run-save">Save this command…</button></div>
    <div class="run-pick" role="group" aria-label="Machines">${able.map((vm) => `<label class="check"><input type="checkbox" name="vm" value="${vm.id}" ${chosen.includes(vm.id) ? 'checked' : ''}> <span class="u-break-word">${esc(vm.name)}</span></label>`).join('')
      || '<div class="hint">No machine can run a command now. It takes a Linux or Windows machine that is on and has the guest agent.</div>'}</div>
    <div class="hint">Machines that are off, paused or isolated aren't listed, and neither are macOS ones.</div>
    <div class="error" id="run-err"></div></form>`,
  `${last?.id ? '<button class="btn ghost" id="run-last">Show the last results</button>' : ''}<button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="run-go"></button>`);
  const field = $('[name=command]', m.root);
  field.value = command;
  const picked = () => $$('[name=vm]:checked', m.root).map((x) => x.value);
  const count = () => {
    const n = picked().length;
    $('#run-go', m.root).textContent = n ? `Run on ${n === 1 ? '1 machine' : `${n} machines`}` : 'Run';
    $('#run-go', m.root).disabled = !n || !field.value.trim();
  };
  const savedList = $('#run-pick-saved', m.root);
  const drawSaved = () => {
    savedList.closest('.run-saved').classList.toggle('hidden', !saved.length);
    const now = saved.find((c) => c.command === field.value)?.id || '';
    savedList.innerHTML = `<option value="">Saved commands…</option>${saved.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}`;
    savedList.value = now;
    $('#run-forget', m.root).disabled = !now;
  };
  savedList.onchange = () => {
    field.value = saved.find((c) => c.id === savedList.value)?.command || '';
    drawSaved();
    count();
  };
  $('#run-save', m.root).onclick = async () => {
    if (!field.value.trim()) return toast('Type the command first', 'err');
    const name = prompt('Name for this command. It is kept as plain text, so leave passwords out of it.', saved.find((c) => c.command === field.value)?.name || '');
    if (!name?.trim()) return;
    try {
      const c = await api('POST', '/api/commands', { name, command: field.value });
      saved = [...saved.filter((x) => x.id !== c.id), c].sort((a, b) => a.name.localeCompare(b.name));
      drawSaved();
      toast('Saved', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  };
  $('#run-forget', m.root).onclick = async () => {
    const c = saved.find((x) => x.id === savedList.value);
    if (!c || !confirm(`Remove "${c.name}" from the saved commands?`)) return;
    try {
      await api('DELETE', `/api/commands/${c.id}`);
      saved = saved.filter((x) => x !== c);
      drawSaved();
    } catch (e) { toast(e.message, 'err'); }
  };
  drawSaved();
  $('#run-form', m.root).oninput = (e) => { if (e.target === field) drawSaved(); count(); };
  count();
  if ($('#run-last', m.root)) $('#run-last', m.root).onclick = () => showRun(last);
  const start = async (e) => {
    e?.preventDefault();
    const go = $('#run-go', m.root);
    if (go.disabled) return;
    go.disabled = true;
    try {
      showRun(await api('POST', '/api/runs', { command: field.value, ids: picked() }));
    } catch (err) {
      $('#run-err', m.root).textContent = err.message;
      count();
    }
  };
  $('#run-go', m.root).onclick = start;
  $('#run-form', m.root).onsubmit = start;
  field.focus();
}
