// The Sandbox page: test runs in throwaway VMs, and the fake internet helper.
import { $, $$, esc, api, act, poll, opt } from '/common.js';

// ---------------- sandbox ----------------
const RUN_STATE = {
  queued: ['installing', 'Queued'], preparing: ['installing', 'Packing project'], creating: ['installing', 'Creating VM'],
  booting: ['installing', 'Booting'], copying: ['installing', 'Copying project'], running: ['installing', 'Running'],
  passed: ['running', 'Passed'], failed: ['error', 'Failed'], error: ['error', 'Error'], timeout: ['error', 'Timed out'], cancelled: ['stopped', 'Cancelled'],
};
const fmtDur = (s) => (s == null ? '' : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);

// The fake internet helper (web/src/fakenet.js): isolated VMs on the "fakenet" internal network
// get fake DNS, web and mail answers, and every connection they try is logged.
async function drawFakenet() {
  const box = $('#sbx-fakenet');
  if (!box) return;
  const f = await api('GET', '/api/fake-internet').catch((e) => ({ error: e.message }));
  const intro = `<h2 class="u-h2">Fake internet</h2>
    <div class="hint">For isolated VMs that run files you don't trust. A small helper VM pretends to be the internet: every name resolves, web and mail servers answer with fake replies, and every connection is logged. Nothing reaches the real internet, your Mac or your home network.</div>`;
  const body = f.error ? `<div class="hint">${esc(f.error)}</div>`
    : f.state === 'none' ? `<div class="btn-row"><button class="btn" id="fn-setup">Set up fake internet</button></div>
      <div class="hint">Creates an Ubuntu VM named <b>fake-internet</b>, which needs the internet once to install its tools (a few minutes), then shuts itself down.</div>`
    : f.state === 'setting-up' ? `<div class="hint">⏳ <b>${esc(f.vm.name)}</b> is setting itself up. It shuts down by itself when done; then come back here.</div>`
    : f.state === 'setup-done' ? `<div class="btn-row"><button class="btn primary" id="fn-finish">Finish setup</button></div>
      <div class="hint">Moves <b>${esc(f.vm.name)}</b> to the internal network <code>${esc(f.network)}</code> and isolates it, for good.</div>`
    : `<div class="hint">✅ Ready. To use it: start <b>${esc(f.vm.name)}</b>, and set an isolated VM's network to the internal network <code>${esc(f.network)}</code>. The VM gets an address by DHCP; the helper is <code>${esc(f.address)}</code>.</div>`;
  box.innerHTML = intro + body;
  if ($('#fn-setup')) $('#fn-setup').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet'), 'Setting up the fake internet helper')) drawFakenet(); };
  if ($('#fn-finish')) $('#fn-finish').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet/finish'), 'Fake internet is ready')) drawFakenet(); };
}

// File-check templates (web/src/check-templates.js): the VMs that file checks start throwaway,
// isolated copies of. A VM is checked while it runs, then made a template once it's shut down.
async function drawCheckTemplates() {
  const box = $('#sbx-checktpl');
  if (!box) return;
  const [tpls, vms] = await Promise.all([api('GET', '/api/check-templates').catch(() => []), api('GET', '/api/vms').catch(() => [])]);
  const cands = (Array.isArray(vms) ? vms : []).filter((v) => v.engine === 'qemu' && ['windows', 'linux'].includes(v.os) && !v.template && !v.pending && !v.fakenet);
  const mark = (x) => (x.ok ? '✅' : x.blocking ? '❌' : '⚠️');
  const items = (r) => (r?.items || []).map((x) => `<li>${mark(x)} ${esc(x.label)}${x.hint ? `<div class="hint">${esc(x.hint)}</div>` : ''}</li>`).join('');
  box.innerHTML = `<h2 class="u-h2">Test templates</h2>
    <div class="hint">File checks run a file you don't trust in a throwaway copy of a test template. Set one up like a normal VM while it has internet: install Windows (or Linux), the QEMU guest agent (Windows: <b>virtio-win-guest-tools</b> from the VirtIO drivers disc) and what your files need. Keep Microsoft Defender on: what it finds counts as a red flag. Then, while the VM runs, click <b>Check</b>; shut it down and click <b>Make test template</b>. That isolates it for good, and every copy of it too.</div>
    ${tpls.length ? `<div class="stack">${tpls.map((t) => `<div><b>✅ ${esc(t.name)}</b> <span class="hint">${esc(t.os)} · ${esc(t.arch || '')}</span></div>`).join('')}</div>` : ''}
    ${cands.length ? `<div class="grid2 u-items-center">
      <label>VM<select id="ct-vm">${cands.map((v) => `<option value="${esc(v.id)}">${esc(v.name)} (${esc(v.os)}${v.status?.running ? ', running' : ''})</option>`).join('')}</select></label>
      <div class="btn-row"><button class="btn" id="ct-check">Check</button><button class="btn primary" id="ct-make">Make test template</button></div>
    </div><ul class="u-ol" id="ct-result"></ul>` : '<div class="hint">No Windows or Linux VMs to make a test template from yet.</div>'}`;
  const vmId = () => $('#ct-vm')?.value;
  const show = (r) => { $('#ct-result').innerHTML = items(r) || ''; };
  const cur = cands.find((v) => v.id === vmId());
  if (cur?.checkReadiness) show(cur.checkReadiness);
  if ($('#ct-vm')) $('#ct-vm').onchange = () => show(cands.find((v) => v.id === vmId())?.checkReadiness);
  if ($('#ct-check')) $('#ct-check').onclick = async (e) => {
    const r = await act(e.target, () => api('GET', `/api/vms/${encodeURIComponent(vmId())}/check-readiness`));
    if (r) show(r);
  };
  if ($('#ct-make')) $('#ct-make').onclick = async (e) => {
    if (!confirm('Make this VM a test template? It is isolated for good: no network and nothing shared with the Mac, for it and every copy of it.')) return;
    if (await act(e.target, () => api('POST', `/api/vms/${encodeURIComponent(vmId())}/check-template`), 'Test template ready')) drawCheckTemplates();
  };
}

export async function viewSandbox() {
  const v = $('#view');
  v.innerHTML = '<div class="hint">Loading…</div>';
  const tpls = await api('GET', '/api/sandbox/templates').catch(() => []);
  const last = JSON.parse(localStorage.getItem('vmm-sandbox-form') || '{}');
  const origin = location.origin;
  v.innerHTML = `
    <div class="page-head"><div><h1>Sandbox</h1>
      <div class="sub">Test code in a throwaway VM, so mistakes (yours or an AI assistant's) can't touch your Mac. Each run copies the project into a fresh copy of a template, runs your command, reports pass or fail, and deletes the VM.</div></div></div>
    ${tpls.length ? '' : `<div class="info u-mb16"><b>First, make a sandbox template</b> (once):
      <ol class="u-ol"><li><b>⚡ Quick create</b> an Ubuntu or Debian VM (they come with the guest agent).</li>
      <li>Install what your projects need inside it, e.g. <code>sudo apt install -y git build-essential python3-pip nodejs npm</code>.</li>
      <li>Shut it down, open it and click <b>Make template…</b>. It then appears here.</li></ol></div>`}
    <div class="grid2 u-items-start">
      <form class="card stack" id="sbx-form">
        <h2 class="u-h2">New run</h2>
        <label>Template<select name="template" ${tpls.length ? '' : 'disabled'}>${tpls.map((t) => `<option value="${t.id}" ${t.id === (last.template || tpls.find((x) => x.default)?.id) ? 'selected' : ''}>${esc(t.name)}${t.default ? ' (default)' : ''} · runs as ${esc(t.user)}</option>`).join('') || '<option>No Linux templates yet</option>'}</select></label>
        <div class="grid2">
          <label>Project<select name="srcType">${opt(['folder', 'A folder on this Mac'], ['git', 'A git repository'], last.srcType || 'folder')}</select></label>
          <label class="src-folder">Folder<input name="path" placeholder="/Users/you/code/my-app" value="${esc(last.path || '')}" autocomplete="off" data-browse="dir" data-browse-title="Project folder"></label>
          <label class="src-git">Repository URL<input name="url" placeholder="https://github.com/you/app.git" value="${esc(last.url || '')}" autocomplete="off"></label>
        </div>
        <label class="src-git">Branch, tag or commit (optional)<input name="ref" value="${esc(last.ref || '')}" autocomplete="off"></label>
        <div class="hint src-folder">The folder is copied in; your files on the Mac are never changed. <code>node_modules</code>, <code>.venv</code>, <code>target</code> and caches are skipped, so install dependencies in the command.</div>
        <label>Command<textarea name="command" rows="3" placeholder="npm ci && npm test" spellcheck="false">${esc(last.command || '')}</textarea>
          <span class="hint">Runs with bash in <code>/work</code> as the template's user. Exit code 0 means passed.</span></label>
        <div class="grid3">
          <label>Time limit (min)<input type="number" name="timeoutMin" min="1" max="360" value="${last.timeoutMin || 15}"></label>
          <label>Keep the VM<select name="keep">${opt(['never', 'Never'], ['on-failure', 'If it fails'], ['always', 'Always'], last.keep || 'never')}</select></label>
          <label class="check u-mt22" title="Off: the VM can't reach the internet or your Mac"><input type="checkbox" name="internet" ${last.internet === false ? '' : 'checked'}> Internet</label>
        </div>
        <div class="btn-row"><button class="btn primary" type="submit" ${tpls.length ? '' : 'disabled'}>▶ Run in sandbox</button>
          ${tpls.length > 1 ? '<button class="btn small ghost" type="button" id="sbx-default">Make this template the default</button>' : ''}</div>
      </form>
      <div class="card stack">
        <h2 class="u-h2">Use it from your AI coding tool</h2>
        <div class="hint">Give your assistant this as its test command. It runs the current folder in a sandbox, prints the output and exits with the command's exit code, so the assistant sees failures and fixes them. Create a token under <a href="#/settings">Settings &amp; API</a>.</div>
        <pre class="log u-log-full">export VMM_URL=${esc(origin)}
export VMM_TOKEN=vmm_…   # your API token
node ~/vm-manager/scripts/vmm-sandbox.mjs -- npm test</pre>
        <div class="hint"><b>Aider:</b> <code>aider --auto-test --test-cmd "node ~/vm-manager/scripts/vmm-sandbox.mjs -- pytest -q"</code><br>
          <b>Other tools</b> (Continue, Cline, Open Interpreter…): tell the assistant to run tests only through that command.<br>
          Options: <code>--no-internet</code>, <code>--timeout 600</code>, <code>--template NAME</code>, <code>--keep on-failure</code>, <code>--git URL --ref main</code>. ${origin.startsWith('https') ? 'With a self-signed certificate add <code>VMM_INSECURE=1</code>.' : ''}</div>
      </div>
    </div>
    <div class="card stack u-mt16" id="sbx-checktpl"><h2 class="u-h2">Test templates</h2><div class="hint">Loading…</div></div>
    <div class="card stack u-mt16" id="sbx-fakenet"><h2 class="u-h2">Fake internet</h2><div class="hint">Loading…</div></div>
    <div class="section"><h2>Runs</h2><div class="card" id="sbx-runs"><div class="hint">Loading…</div></div></div>
    <div class="card stack hidden u-mt16" id="sbx-log-card">
      <div class="u-between u-gap8"><h2 class="u-h2" id="sbx-log-title">Log</h2>
        <button class="btn small ghost" id="sbx-log-close">Close</button></div>
      <pre class="log u-mh480" id="sbx-log"></pre>
    </div>`;

  const form = $('#sbx-form');
  const srcUi = () => {
    const git = $('[name=srcType]', form).value === 'git';
    $$('.src-git', form).forEach((el) => el.classList.toggle('hidden', !git));
    $$('.src-folder', form).forEach((el) => el.classList.toggle('hidden', git));
  };
  $('[name=srcType]', form).onchange = srcUi;
  srcUi();
  drawFakenet();
  drawCheckTemplates();
  if ($('#sbx-default')) $('#sbx-default').onclick = (e) => act(e.target, () => api('PUT', '/api/sandbox/settings', { template: $('[name=template]', form).value }), 'Default template saved');

  let logRun = null;
  let logFrom = 0;
  const showLog = (run) => {
    logRun = run.id;
    logFrom = 0;
    $('#sbx-log').textContent = '';
    $('#sbx-log-card').classList.remove('hidden');
    $('#sbx-log-title').textContent = `Log · ${run.label || run.command}`;
    tailLog();
    $('#sbx-log-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  const tailLog = async () => {
    if (!logRun) return;
    const id = logRun;
    const r = await api('GET', `/api/sandbox/runs/${id}/log?from=${logFrom}`).catch(() => null);
    if (!r || id !== logRun || !r.text) return;
    const pre = $('#sbx-log');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent += r.text;
    logFrom = r.next;
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  $('#sbx-log-close').onclick = () => { logRun = null; $('#sbx-log-card').classList.add('hidden'); };

  let runs = [];
  const drawRuns = async () => {
    runs = await api('GET', '/api/sandbox/runs').catch((e) => ({ error: e.message }));
    const box = $('#sbx-runs');
    if (!box) return;
    if (runs.error) { box.innerHTML = `<div class="error">${esc(runs.error)}</div>`; return; }
    if (!runs.length) { box.innerHTML = '<div class="hint">No runs yet.</div>'; return; }
    box.innerHTML = `<table class="runs"><thead><tr><th>Result</th><th>Project and command</th><th>Template</th><th>Started</th><th>Took</th><th></th></tr></thead><tbody>${runs.map((r) => {
      const [cls, label] = RUN_STATE[r.state] || ['stopped', r.state];
      const src = r.source.type === 'git' ? `${r.source.url}${r.source.ref ? ` @ ${r.source.ref}` : ''}` : r.source.path;
      return `<tr data-run="${r.id}">
        <td class="u-nowrap"><span class="status ${cls} u-m0"><span class="dot"></span>${label}</span>${r.exitCode != null && r.state === 'failed' ? `<div class="hint">exit ${r.exitCode}</div>` : ''}
          ${r.network === 'none' ? '<div class="hint">no internet</div>' : ''}</td>
        <td class="run-main"><div class="mono run-src" title="${esc(src)}">${esc(src)}</div><div class="mono run-cmd" title="${esc(r.command)}">$ ${esc(r.command)}</div>
          ${r.error ? `<div class="error u-mt4">${esc(r.error)}</div>` : ''}
          ${r.keptVm ? `<div class="hint">VM kept: <a href="#/vm/${r.keptVm.id}">${esc(r.keptVm.name)}</a></div>` : ''}</td>
        <td class="u-nowrap">${esc(r.template.name)}</td>
        <td class="hint u-nowrap">${new Date(r.createdAt).toLocaleString()}</td>
        <td class="hint u-nowrap">${fmtDur(r.durationSec)}</td>
        <td class="u-right u-nowrap"><button class="btn small" data-log>Log</button>
          ${r.final ? '<button class="btn small" data-rerun>Re-run</button><button class="btn small danger" data-del aria-label="Delete run">✕</button>' : '<button class="btn small danger" data-cancel>Cancel</button>'}</td></tr>`;
    }).join('')}</tbody></table>`;
    $$('tr[data-run]', box).forEach((row) => {
      const run = runs.find((x) => x.id === row.dataset.run);
      $('[data-log]', row).onclick = () => showLog(run);
      if ($('[data-rerun]', row)) $('[data-rerun]', row).onclick = async (e) => { const r = await act(e.target, () => api('POST', `/api/sandbox/runs/${run.id}/rerun`), 'Started again'); if (r) { await drawRuns(); showLog(r); } };
      if ($('[data-del]', row)) $('[data-del]', row).onclick = async (e) => { await act(e.target, () => api('DELETE', `/api/sandbox/runs/${run.id}`), 'Run deleted'); drawRuns(); };
      if ($('[data-cancel]', row)) $('[data-cancel]', row).onclick = async (e) => { await act(e.target, () => api('POST', `/api/sandbox/runs/${run.id}/cancel`), 'Cancelling…'); drawRuns(); };
    });
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = (n) => $(`[name=${n}]`, form);
    const vals = { template: f('template').value, srcType: f('srcType').value, path: f('path').value.trim(), url: f('url').value.trim(), ref: f('ref').value.trim(),
      command: f('command').value.trim(), timeoutMin: parseInt(f('timeoutMin').value, 10) || 15, keep: f('keep').value, internet: f('internet').checked };
    localStorage.setItem('vmm-sandbox-form', JSON.stringify(vals));
    const body = {
      template: vals.template, command: vals.command, timeoutSec: vals.timeoutMin * 60, keep: vals.keep, network: vals.internet ? 'internet' : 'none',
      source: vals.srcType === 'git' ? { type: 'git', url: vals.url, ref: vals.ref } : { type: 'folder', path: vals.path },
    };
    const r = await act($('button[type=submit]', form), () => api('POST', '/api/sandbox/runs', body), 'Sandbox run started');
    if (r) { await drawRuns(); showLog(r); }
  };

  await drawRuns();
  poll(() => { drawRuns(); tailLog(); }, 2000);
}
