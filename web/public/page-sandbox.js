// The Sandbox page: test runs in throwaway VMs, and the fake internet helper.
import { $, $$, esc, api, act, poll, opt, toast } from '/common.js';
import { jumpBar } from '/jump.js';

// ---------------- sandbox ----------------
const RUN_STATE = {
  queued: ['installing', 'Queued'], preparing: ['installing', 'Packing project'], creating: ['installing', 'Creating VM'],
  booting: ['installing', 'Booting'], copying: ['installing', 'Copying project'], running: ['installing', 'Running'],
  passed: ['running', 'Passed'], failed: ['error', 'Failed'], error: ['error', 'Error'], timeout: ['error', 'Timed out'], cancelled: ['stopped', 'Cancelled'],
};
const fmtDur = (s) => (s == null ? '' : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);

// "Delete all…" above the file checks and above the runs. It deletes what the list showed when
// it was clicked, so a test that ends a moment later stays.
const deleteAllBar = (ended, what) => (ended.length ? `<div class="u-between u-gap10 u-wrap u-mb16"><div class="hint">${ended.length} finished ${what}${ended.length === 1 ? '' : 's'}</div>
  <button class="btn danger small" data-del-all>Delete all…</button></div>` : '');
async function deleteAll(btn, ended, what, url, note) {
  const n = `${ended.length} finished ${what}${ended.length === 1 ? '' : 's'}`;
  if (!confirm(`Delete ${n}? ${note} This can't be undone.`)) return;
  await act(btn, async () => {
    const errors = [];
    for (const r of ended) {
      try { await api('DELETE', `${url}/${encodeURIComponent(r.id)}`); } catch (e) {
        if (e.offline) throw e;
        errors.push(e.message);
      }
    }
    if (errors.length) throw new Error(`Couldn't delete ${errors.length} of ${n}: ${errors[0]}`);
  }, `Deleted ${n}`);
}

// The fake internet helper (web/src/fakenet.js): isolated VMs on the "fakenet" internal network
// get fake DNS, web and mail answers, and every connection they try is logged.
let fnLast = '';
async function drawFakenet() {
  const box = $('#sbx-fakenet');
  if (!box) return;
  const f = await api('GET', '/api/fake-internet').catch((e) => ({ error: e.message }));
  const helper = f.vm ? `<a href="#/vm/${esc(f.vm.id)}">${esc(f.vm.name)}</a>` : '';
  const got = f.pending?.total ? ` (${Math.round((f.pending.received / f.pending.total) * 100)}%)` : '';
  const again = `Delete ${helper}, then set it up again here.`;
  const body = f.state === 'none' ? `<div class="btn-row"><button class="btn" id="fn-setup">Set up fake internet</button></div>
      <div class="hint">Creates an Ubuntu VM named <b>fake-internet</b> and does the rest by itself in a few minutes. It needs the internet once, to install its tools.</div>`
    : f.state === 'setting-up' ? `<div class="hint">⏳ ${f.pending?.stage === 'downloading' ? `Downloading Ubuntu${got}…` : f.running ? `${helper} is installing its tools…` : `Creating ${helper}…`} This takes a few minutes and finishes by itself.</div>
      ${f.slow ? `<div class="warn">It's taking much longer than usual, so something may not have installed. ${again}</div>` : ''}`
    : f.state === 'failed' ? `<div class="error">${esc(f.error || 'The setup failed')}</div><div class="hint">${again}</div>`
    : f.state === 'setup-done' ? `<div class="hint">${helper} was turned off before its setup finished. ${again}</div>
      <div class="btn-row"><button class="btn" id="fn-finish">Use it anyway</button></div>`
    : f.state === 'ready' ? `<div class="hint">✅ Ready${f.vm.running ? ', and on now' : ''}. Pick <b>Fake internet</b> when you check a file: the helper turns on for the check, and off again about 2 minutes after the last one.</div>
      <div class="hint">For another isolated VM: start ${helper} yourself (then it stays on), and set the VM's network to the internal network <code>${esc(f.network)}</code>. The helper is <code>${esc(f.address)}</code>.</div>`
    : `<div class="hint">${esc(f.error)}</div>`;
  if (body === fnLast && box.contains($('#fn-body'))) return; // nothing new: leave the buttons alone
  const wasReady = fnLast.includes('✅');
  const first = !fnLast;
  fnLast = body;
  box.innerHTML = `<h2 class="u-h2">Fake internet</h2>
    <div class="hint">For isolated VMs that run files you don't trust. A small helper VM pretends to be the internet: every name resolves, web and mail servers answer with fake replies, and every connection is logged. Nothing reaches the real internet, your Mac or your home network.</div>
    <div class="stack" id="fn-body">${body}</div>`;
  if ($('#fn-setup')) $('#fn-setup').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet'), 'Setting up the fake internet')) drawFakenet(); };
  if ($('#fn-finish')) $('#fn-finish').onclick = async (e) => { if (await act(e.target, () => api('POST', '/api/fake-internet/finish'), 'Fake internet is ready')) drawFakenet(); };
  // it just became ready: offer it in the form, without touching a file that was already picked
  const net = $('#fc-form [name=network]');
  if (!first && !wasReady && f.state === 'ready' && net) {
    $('option[value=fakenet]', net).textContent = 'Fake internet';
    net.value = 'fakenet';
  }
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
    ${tpls.length ? '<div class="hint">To change a test template (for example to turn on auto sign-in), turn it back into a VM first (<b>Convert back to a VM</b> on its page), start it, and choose it below. Make it a test template again when you are done.</div>' : ''}
    ${cands.length ? `<div class="grid2 u-items-center">
      <label>VM<select id="ct-vm"><option value="">Choose a VM…</option>${cands.map((v) => `<option value="${esc(v.id)}">${esc(v.name)} (${esc(v.os)}${v.status?.running ? ', running' : ''})</option>`).join('')}</select></label>
      <div class="btn-row"><button class="btn" id="ct-check">Check</button><button class="btn primary" id="ct-make">Make test template</button></div>
    </div><ul class="u-ol" id="ct-result"></ul>
    <details id="ct-autosignin" hidden><summary class="hint">Windows: auto sign-in</summary>
      <div class="hint">Files then open on the signed-in desktop, so their windows show in the screenshots. The account's password is stored inside this VM, and in every copy of it: use an account made only for this VM. The VM must be running.</div>
      <div class="grid2 u-items-center">
        <label>Windows account<input id="ct-as-user" maxlength="20" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <label>Its password (empty if it has none)<input id="ct-as-pass" type="password" maxlength="127" autocomplete="off"></label>
      </div>
      <div class="btn-row"><button class="btn" id="ct-as-go">Turn on auto sign-in</button><button class="btn ghost" id="ct-as-off">Turn off</button></div>
      <div class="hint">Did StackMini install this Windows with a local account? Then it knows that account's password: <button class="btn small" id="ct-as-setup">Use the account from setup</button></div>
    </details>` : '<div class="hint">No Windows or Linux VMs to make a test template from yet.</div>'}`;
  const vmId = () => $('#ct-vm')?.value;
  const show = (r) => { $('#ct-result').innerHTML = items(r) || ''; };
  // nothing is chosen at first: "Make test template" isolates a VM for good
  const pick = () => {
    const on = !!vmId(); $('#ct-check').disabled = !on; $('#ct-make').disabled = !on;
    $('#ct-autosignin').hidden = cands.find((v) => v.id === vmId())?.os !== 'windows';
  };
  const cur = cands.find((v) => v.id === vmId());
  if (cur?.checkReadiness) show(cur.checkReadiness);
  if ($('#ct-vm')) {
    pick();
    $('#ct-vm').onchange = () => { pick(); show(cands.find((v) => v.id === vmId())?.checkReadiness); };
  }
  if ($('#ct-check')) $('#ct-check').onclick = async (e) => {
    const r = await act(e.target, () => api('GET', `/api/vms/${encodeURIComponent(vmId())}/check-readiness`));
    if (r) show(r);
  };
  if ($('#ct-as-go')) $('#ct-as-go').onclick = async (e) => {
    const body = { user: $('#ct-as-user').value.trim(), password: $('#ct-as-pass').value };
    const name = cands.find((v) => v.id === vmId())?.name || 'this VM';
    if (!confirm(`Turn on auto sign-in in "${name}"? Its Windows will sign in as ${body.user || '?'} by itself, with the password stored in the VM.`)) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${encodeURIComponent(vmId())}/auto-signin`, body), 'Auto sign-in is on from the next start');
    if (r) { $('#ct-as-pass').value = ''; show(null); }
  };
  if ($('#ct-as-setup')) $('#ct-as-setup').onclick = async (e) => {
    const name = cands.find((v) => v.id === vmId())?.name || 'this VM';
    if (!confirm(`Turn on auto sign-in in "${name}" with the account StackMini made when it installed Windows? Its password stays stored in the VM.`)) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${encodeURIComponent(vmId())}/auto-signin`, { fromSetup: true }), 'Auto sign-in is on from the next start');
    if (r) show(null);
  };
  if ($('#ct-as-off')) $('#ct-as-off').onclick = async (e) => {
    const r = await act(e.target, () => api('POST', `/api/vms/${encodeURIComponent(vmId())}/auto-signin`, { off: true }), 'Auto sign-in is off, and the stored password is removed');
    if (r) show(null);
  };
  if ($('#ct-make')) $('#ct-make').onclick = async (e) => {
    if (!confirm('Make this VM a test template? It is isolated for good: no network and nothing shared with the Mac, for it and every copy of it.')) return;
    if (await act(e.target, () => api('POST', `/api/vms/${encodeURIComponent(vmId())}/check-template`), 'Test template ready')) { drawCheckTemplates(); drawFileCheckForm(); }
  };
}

// File checks (web/src/filechecks.js): a file you don't trust, opened in a throwaway, isolated
// copy of a test template, with screenshots while it runs.
const FC_STATE = {
  uploading: ['installing', 'Uploading'], queued: ['installing', 'Queued'], creating: ['installing', 'Creating VM'], booting: ['installing', 'Booting'],
  copying: ['installing', 'Copying the file in'], running: ['installing', 'Running'], done: ['running', 'Finished'], error: ['error', 'Error'], cancelled: ['stopped', 'Cancelled'],
};
let fcLast = '';
const VERDICT = { malicious: ['error', 'Clearly malicious'], suspicious: ['installing', 'Suspicious'], clean: ['running', 'No red flags found'] };
function reportBlock(rep) {
  if (!rep || !VERDICT[rep.verdict]) return '';
  const [cls, label] = VERDICT[rep.verdict];
  const list = (title, items) => (items.length ? `<div class="hint"><b>${esc(title)}</b></div><ul class="u-ol">${items.map((x) => `<li><code>${esc(x)}</code></li>`).join('')}</ul>` : '');
  return `<div><span class="status ${cls}">${esc(label)}</span>${rep.complete === false ? ' <span class="hint">(saw less than usual)</span>' : ''}</div>
    ${rep.flags?.length ? `<ul class="u-ol">${rep.flags.slice(0, 20).map((f) => `<li class="u-break-word">${esc(f.text)}</li>`).join('')}</ul>` : '<div class="hint">A quiet run is not proof that a file is safe.</div>'}
    ${rep.notes?.length ? `<div class="hint"><b>Normal for an installer</b></div><ul class="u-ol">${rep.notes.map((n) => `<li class="hint u-break-word">${esc(n)}</li>`).join('')}</ul>` : ''}
    <details><summary class="hint">What it saw: ${rep.processes?.length || 0} new programs, ${rep.files?.total ?? '?'} new files, ${rep.connections?.length || 0} connections</summary>
      ${list('New programs', (rep.processes || []).map((p) => `${p.name}${p.path ? ` (${p.path})` : ''}`))}
      ${list('New ways to start automatically', rep.autoruns || [])}
      ${list('Connections', (rep.connections || []).map((c) => `${c.remote}:${c.port} ${c.state}`))}
      ${list('Names looked up', rep.dns || [])}
      ${list('Reached on the fake internet', (rep.fakenet?.connections || []).map((c) => `${c.remote}:${c.port} ${c.proto}${c.count > 1 ? ` ×${c.count}` : ''}`))}
      ${list('Looked up on the fake internet', rep.fakenet?.dns || [])}
      ${list('New or changed files', (rep.files?.list || []).map((f) => `${f.path} (${f.size} bytes)`))}
    </details>`;
}
function defenderLine(d) {
  if (!d) return '';
  if (!d.checked) return `<div class="hint">Microsoft Defender: couldn't ask (${esc(d.error || '?')})</div>`;
  if (!d.detections?.length) return d.looked === false
    ? `<div class="hint">Microsoft Defender found nothing, but it wasn't fully looking (real-time protection ${d.realtime ? 'on' : 'off'}${d.fileThere && !d.scanned ? ", file not scanned" : ''}): no verdict.</div>`
    : '<div class="hint">Microsoft Defender found nothing.</div>';
  return `<div><span class="status error">Red flag</span> Microsoft Defender found ${d.detections.map((x) => `<b>${esc(x.name)}</b> (${esc(x.severity)}${x.removed ? ', removed' : ''})`).join(', ')}</div>`;
}
// VirusTotal (web/src/virustotal.js): only the file's SHA-256 is sent, when you click the button.
const vtResults = new Map(); // run id -> answer, kept while the list redraws
const openLogs = new Map(); // the same for the logs that are open: run id -> text
function vtLine(v) {
  if (!v) return '';
  const link = `<a href="${esc(v.link)}" target="_blank" rel="noopener noreferrer">report</a>`;
  if (!v.found) return `<div class="hint">VirusTotal has never seen this file (${link}). A new file proves nothing either way.</div>`;
  if (!v.engines) return `<div class="hint">VirusTotal knows this file, but no engine has checked it yet (${link}). That proves nothing either way.</div>`;
  const bad = v.malicious + v.suspicious;
  const what = `${v.malicious} of ${v.engines} engines say malicious${v.suspicious ? `, ${v.suspicious} suspicious` : ''}`;
  const names = v.label || v.names?.length ? ` (${esc(v.label || v.names.join(', '))})` : '';
  return bad
    ? `<div><span class="status ${v.malicious >= 3 ? 'error' : 'installing'}">VirusTotal</span> ${esc(what)}${names} · ${link}</div>`
    : `<div class="hint">VirusTotal: no engine flags it (${esc(String(v.engines))} engines) · ${link}</div>`;
}
async function drawFileChecks(force = false) {
  const list = $('#fc-runs');
  if (!list) return;
  const runs = await api('GET', '/api/filechecks').catch(() => null);
  if (!Array.isArray(runs)) return;
  const key = JSON.stringify(runs.map((r) => [r.id, r.state, r.shots, !!r.defender, r.report?.verdict, r.endsAt]));
  if (!force && key === fcLast) return;
  fcLast = key;
  const ended = runs.filter((r) => r.final);
  // another check that runs draws the list again and again: a report you opened stays open
  const reading = new Set($$('[data-fc]', list).filter((row) => $('details[open]', row)).map((row) => row.dataset.fc));
  list.innerHTML = runs.length ? deleteAllBar(ended, 'file check') + runs.map((r) => {
    const [cls, label] = FC_STATE[r.state] || ['stopped', r.state];
    const id = encodeURIComponent(r.id);
    const taken = r.shots || 0;
    const shots = Array.from({ length: Math.min(taken, 60) }, (_, i) => Math.max(0, taken - 60) + i + 1); // the newest; Open has them all
    return `<div class="stack u-mb16" data-fc="${esc(r.id)}">
      <div class="u-between u-gap8"><div><b>${esc(r.fileName)}</b> <span class="status ${cls}">${esc(label)}</span>
        <div class="hint">${checkFacts(r)}</div>
        ${reportBlock(r.report)}
        ${defenderLine(r.defender)}
        ${vtLine(vtResults.get(r.id))}
        ${r.openedAs === 'system' ? '<div class="hint">Nobody was signed in to Windows, so the file ran behind the lock screen and the screenshots show only that. Turn on auto sign-in under Test templates to see its windows.</div>' : ''}
        ${r.error ? `<div class="hint">${esc(r.error)}</div>` : ''}</div>
        <div class="btn-row">${checkButtons(r)}</div></div>
      ${shots.length ? `<div class="btn-row">${shots.map((n) => `<a href="/api/filechecks/${id}/shots/${n}" target="_blank" rel="noopener"><img src="/api/filechecks/${id}/shots/${n}" alt="Screenshot ${n}" width="120" loading="lazy"></a>`).join('')}</div>` : ''}
      <pre class="log ${openLogs.has(r.id) ? '' : 'hidden'} u-mh480" data-fc-logtext>${esc(openLogs.get(r.id) || '')}</pre></div>`;
  }).join('') : '<div class="hint">No file checks yet.</div>';
  if ($('[data-del-all]', list)) $('[data-del-all]', list).onclick = async (e) => {
    await deleteAll(e.target, ended, 'file check', '/api/filechecks', 'Their reports, screenshots and logs go too.');
    drawFileChecks(true);
  };
  $$('[data-fc]', list).forEach((row) => {
    const id = encodeURIComponent(row.dataset.fc);
    if (reading.has(row.dataset.fc) && $('details', row)) $('details', row).open = true;
    if ($('[data-fc-cancel]', row)) $('[data-fc-cancel]', row).onclick = async (e) => { await act(e.target, () => api('POST', `/api/filechecks/${id}/cancel`), 'Cancelling…'); drawFileChecks(true); };
    if ($('[data-fc-more]', row)) $('[data-fc-more]', row).onclick = async (e) => { await act(e.target, () => api('POST', `/api/filechecks/${id}/time`, { addSec: 300 }), 'Added time'); drawFileChecks(true); };
    if ($('[data-fc-finish]', row)) $('[data-fc-finish]', row).onclick = async (e) => { await act(e.target, () => api('POST', `/api/filechecks/${id}/time`, { finish: true }), 'Making the report…'); drawFileChecks(true); };
    if ($('[data-fc-del]', row)) $('[data-fc-del]', row).onclick = async (e) => { await act(e.target, () => api('DELETE', `/api/filechecks/${id}`), 'Deleted'); drawFileChecks(true); };
    if ($('[data-fc-vt]', row)) $('[data-fc-vt]', row).onclick = async (e) => {
      const v = await act(e.target, () => api('POST', `/api/filechecks/${id}/virustotal`));
      if (v) { vtResults.set(row.dataset.fc, v); drawFileChecks(true); }
    };
    const showLog = async () => {
      openLogs.set(row.dataset.fc, openLogs.get(row.dataset.fc) || 'Loading…'); // now, as the list can redraw while it loads
      const pre = $('[data-fc-logtext]', row);
      const r = await api('GET', `/api/filechecks/${id}/log`).catch((e) => ({ text: e.message }));
      pre.textContent = r.text || '(empty)';
      pre.classList.remove('hidden');
      openLogs.set(row.dataset.fc, pre.textContent);
    };
    $('[data-fc-log]', row).onclick = showLog;
    if (openLogs.has(row.dataset.fc)) showLog(); // there may be more in it now
  });
}

// Harmless files that do what malware often does, so a check's report has something to show:
// a program copied out of the system folders and started, a new autostart entry, a name lookup
// and (on Windows) a connection attempt. Nothing they touch matters to the VM, which is
// deleted after the check anyway.
const TEST_FILES = {
  windows: { name: 'stackmini-behaviour-test.bat', text: [
    '@echo off',
    'rem StackMini behaviour test: harmless. It copies ping.exe, starts it, adds a Run key for it,',
    'rem looks up a name, asks what kind of PC this is and tries one connection, so the check has red flags to report.',
    'echo StackMini behaviour test > "%PUBLIC%\\Documents\\stackmini-test.txt"',
    'copy /y "%SystemRoot%\\System32\\PING.EXE" "%PUBLIC%\\Documents\\stackmini-test.exe" >nul',
    'reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v StackMiniTest /t REG_SZ /d "%PUBLIC%\\Documents\\stackmini-test.exe" /f >nul',
    'start "" /b "%PUBLIC%\\Documents\\stackmini-test.exe" -n 90 127.0.0.1',
    'nslookup stackmini-test.example >nul 2>&1',
    'reg query "HKLM\\HARDWARE\\DESCRIPTION\\System" /v SystemBiosVersion >nul 2>&1',
    'powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect(\'stackmini-test.example\', 443) } catch {}"',
    'exit /b 0',
  ].join('\r\n') + '\r\n' },
  linux: { name: 'stackmini-behaviour-test.sh', text: [
    '#!/bin/sh',
    '# StackMini behaviour test: harmless. It copies sh, starts it, adds an autostart entry',
    '# and looks up a name, so the check has red flags to report.',
    'echo "StackMini behaviour test" > /tmp/stackmini-test.txt',
    // not sleep: where that is one program with many names (Ubuntu 26.04), a copy with another name ends at once
    'cp /bin/sh /tmp/stackmini-test && chmod +x /tmp/stackmini-test',
    'mkdir -p "$HOME/.config/autostart"',
    'printf \'[Desktop Entry]\\nType=Application\\nName=StackMini test\\nExec=/tmp/stackmini-test -c true\\n\' > "$HOME/.config/autostart/stackmini-test.desktop"',
    '/tmp/stackmini-test -c "sleep 90; true" &',
    'getent hosts stackmini-test.example > /dev/null 2>&1',
    'exit 0',
  ].join('\n') + '\n' },
};

async function drawFileCheckForm() {
  const box = $('#sbx-filecheck');
  if (!box) return;
  const [tpls, fake] = await Promise.all([api('GET', '/api/check-templates').catch(() => []), api('GET', '/api/fake-internet').catch(() => ({}))]);
  box.innerHTML = `<h2 class="u-h2">Check a file</h2>
    <div class="hint">Opens a file you don't trust in a throwaway, isolated copy of a test template, takes a screenshot every 15 seconds while it runs, then deletes the VM. The file is kept on the Mac only until it's in the VM. A check can't prove a file is safe: clever programs notice VMs or wait. Treat a quiet result as "no red flags", not "safe".</div>
    ${tpls.length ? `<form class="stack" id="fc-form">
      <label>File<input type="file" name="file"></label>
      <div class="grid3">
        <label>Test template<select name="template">${tpls.map((t) => `<option value="${esc(t.id)}" data-os="${esc(t.os)}">${esc(t.name)} (${esc(t.os)})</option>`).join('')}</select></label>
        <label>Network<select name="network">${opt(['none', 'None'], ['fakenet', `Fake internet${fake.state === 'ready' ? '' : ' (set it up first)'}`], fake.state === 'ready' ? 'fakenet' : 'none')}</select></label>
        <label>Watch for (min)<input type="number" name="minutes" min="1" max="60" value="5"></label>
      </div>
      <label class="check"><input type="checkbox" name="handsOn"> I'll do all the clicking (StackMini won't move the mouse or press Next in installers, not even until I click)</label>
      <div class="btn-row"><button class="btn primary" type="submit">🔍 Check this file</button>
        <button class="btn" type="button" id="fc-try" title="A harmless file that copies and starts a system program, adds an autostart entry and looks up a name, to see what a report looks like">🧪 Try a harmless test file</button></div>
    </form>` : '<div class="hint">Make a test template first (below).</div>'}
    <div id="fc-runs" class="u-mt16"><div class="hint">Loading…</div></div>`;
  fcLast = '';
  const form = $('#fc-form');
  const start = async (btn, file, name) => {
    const q = new URLSearchParams({ template: $('[name=template]', form).value, network: $('[name=network]', form).value,
      durationSec: String(Math.max(1, Math.min(60, parseInt($('[name=minutes]', form).value, 10) || 5)) * 60), name, ...($('[name=handsOn]', form).checked ? { handsOn: '1' } : {}) });
    const ok = await act(btn, async () => {
      const res = await fetch(`/api/filechecks?${q}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'x-vmm': '1' }, body: file });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `Upload failed (${res.status})`);
      return j;
    }, 'File check started');
    if (ok) location.href = `/console.html?check=${encodeURIComponent(ok.id)}`;
  };
  if (form) form.onsubmit = (e) => {
    e.preventDefault();
    const file = $('[name=file]', form).files[0];
    if (!file) return toast('Choose a file first, or try the harmless test file', 'err');
    start($('button[type=submit]', form), file, file.name);
  };
  if ($('#fc-try')) $('#fc-try').onclick = (e) => {
    const os = $('[name=template]', form).selectedOptions[0]?.dataset.os === 'linux' ? 'linux' : 'windows';
    const t = TEST_FILES[os];
    start(e.target, new Blob([t.text], { type: 'application/octet-stream' }), t.name);
  };
  drawFileChecks(true);
}

/** What a file check ran, in one line: the file's hash, the template, the network, how long. */
function checkFacts(r) {
  const ends = r.state === 'running' && r.endsAt && new Date(r.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return [
    r.sha256 && `SHA-256 <code>${esc(r.sha256)}</code>`,
    esc(r.template?.name || ''),
    r.network === 'fakenet' ? 'fake internet' : 'no network',
    `${Math.round((r.durationSec || 0) / 60)} min`,
    r.openedAs && `opened as ${esc(r.openedAs)}`,
    ends && `ends at ${esc(ends)}`,
  ].filter(Boolean).join(' · ');
}

/** The buttons of a file check in the list. */
function checkButtons(r) {
  const open = r.final
    ? { kind: '', title: 'The screenshots to step through, with everything the file did', label: '📄 Open' }
    : { kind: 'primary', title: 'Its screen, which you can use, with everything the file does beside it', label: '🖥 Open live' };
  return [
    r.state !== 'uploading' && `<a class="btn small ${open.kind}" href="/console.html?check=${encodeURIComponent(r.id)}" title="${open.title}">${open.label}</a>`,
    r.state === 'running' && r.endsAt && '<button class="btn small ghost" data-fc-more>+5 min</button><button class="btn small ghost" data-fc-finish title="Stop watching and make the report">Finish now</button>',
    r.final ? '<button class="btn small ghost" data-fc-del>Delete</button>' : '<button class="btn small ghost" data-fc-cancel>Cancel</button>',
    '<button class="btn small ghost" data-fc-log>Log</button>',
    r.sha256 && '<button class="btn small ghost" data-fc-vt title="Sends only the file\'s SHA-256">Ask VirusTotal</button>',
  ].filter(Boolean).join('');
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
    <div class="jump" role="navigation" aria-label="On this page"></div>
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
          <label>Network<select name="network">${opt(['none', 'None'], ['internet', 'Internet'], 'none')}</select></label>
        </div>
        <div class="hint">With <b>None</b>, the VM can't reach the internet or your Mac. Pick <b>Internet</b> if the command downloads something, such as <code>npm ci</code>, and for a git repository.</div>
        <div class="warn hidden" id="sbx-net-warn">For this run only, the code in the VM can use the internet, so it could also send out what's in the project. It gets web pages and downloads, never your Mac or home network.</div>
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
          The VM has no internet unless you add <code>--internet</code>, for example for <code>npm ci</code>.<br>
          Options: <code>--timeout 600</code>, <code>--template NAME</code>, <code>--keep on-failure</code>, <code>--internet --git URL --ref main</code>. ${origin.startsWith('https') ? 'With a self-signed certificate add <code>VMM_INSECURE=1</code>.' : ''}</div>
      </div>
    </div>
    <div class="card stack u-mt16" id="sbx-filecheck"><h2 class="u-h2">Check a file</h2><div class="hint">Loading…</div></div>
    <div class="card stack u-mt16" id="sbx-checktpl"><h2 class="u-h2">Test templates</h2><div class="hint">Loading…</div></div>
    <div class="card stack u-mt16" id="sbx-fakenet"><h2 class="u-h2">Fake internet</h2><div class="hint">Loading…</div></div>
    <div class="section"><h2>Runs</h2><div class="card" id="sbx-runs"><div class="hint">Loading…</div></div></div>
    <div class="card stack hidden u-mt16" id="sbx-log-card">
      <div class="u-between u-gap8"><h2 class="u-h2" id="sbx-log-title">Log</h2>
        <button class="btn small ghost" id="sbx-log-close">Close</button></div>
      <pre class="log u-mh480" id="sbx-log"></pre>
    </div>`;

  jumpBar($('.jump', v), v);
  const form = $('#sbx-form');
  const srcUi = () => {
    const git = $('[name=srcType]', form).value === 'git';
    $$('.src-git', form).forEach((el) => el.classList.toggle('hidden', !git));
    $$('.src-folder', form).forEach((el) => el.classList.toggle('hidden', git));
  };
  $('[name=srcType]', form).onchange = srcUi;
  srcUi();
  $('[name=network]', form).onchange = (e) => $('#sbx-net-warn').classList.toggle('hidden', e.target.value !== 'internet');
  drawFakenet();
  drawCheckTemplates();
  drawFileCheckForm();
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
    const from = logFrom;
    const r = await api('GET', `/api/sandbox/runs/${id}/log?from=${from}`).catch(() => null);
    if (!r || id !== logRun || from !== logFrom || !r.text) return; // another answer may have been first
    const pre = $('#sbx-log');
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent += r.text;
    logFrom = r.next;
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  $('#sbx-log-close').onclick = () => { logRun = null; $('#sbx-log-card').classList.add('hidden'); };

  let runs = [];
  let drawn = '';
  const drawRuns = async () => {
    runs = await api('GET', '/api/sandbox/runs').catch((e) => ({ error: e.message }));
    const box = $('#sbx-runs');
    if (!box) return;
    if (runs.error) { drawn = ''; box.innerHTML = `<div class="error">${esc(runs.error)}</div>`; return; }
    if (!runs.length) { drawn = ''; box.innerHTML = '<div class="hint">No runs yet.</div>'; return; }
    const ended = runs.filter((r) => r.final);
    const html = `${deleteAllBar(ended, 'run')}<table class="runs"><thead><tr><th>Result</th><th>Project and command</th><th>Template</th><th>Started</th><th>Took</th><th></th></tr></thead><tbody>${runs.map((r) => {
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
        <td class="hint u-nowrap" data-took></td>
        <td class="u-right u-nowrap"><button class="btn small" data-log>Log</button>
          ${r.final ? '<button class="btn small" data-rerun>Re-run</button><button class="btn small danger" data-del aria-label="Delete run">✕</button>' : '<button class="btn small danger" data-cancel>Cancel</button>'}</td></tr>`;
    }).join('')}</tbody></table>`;
    // how long a run took grows at every look, so it isn't part of the rows
    const took = () => $$('tr[data-run]', box).forEach((row) => { $('[data-took]', row).textContent = fmtDur(runs.find((r) => r.id === row.dataset.run)?.durationSec); });
    if (html === drawn) return took(); // replacing the same rows would swallow a tap at that moment
    drawn = html;
    box.innerHTML = html;
    took();
    if ($('[data-del-all]', box)) $('[data-del-all]', box).onclick = async (e) => {
      await deleteAll(e.target, ended, 'run', '/api/sandbox/runs', 'Their logs go too. VMs that were kept stay on the Machines page.');
      drawRuns();
    };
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
      command: f('command').value.trim(), timeoutMin: parseInt(f('timeoutMin').value, 10) || 15, keep: f('keep').value };
    localStorage.setItem('vmm-sandbox-form', JSON.stringify(vals));
    const body = {
      template: vals.template, command: vals.command, timeoutSec: vals.timeoutMin * 60, keep: vals.keep, network: f('network').value,
      source: vals.srcType === 'git' ? { type: 'git', url: vals.url, ref: vals.ref } : { type: 'folder', path: vals.path },
    };
    const r = await act($('button[type=submit]', form), () => api('POST', '/api/sandbox/runs', body), 'Sandbox run started');
    if (r) { await drawRuns(); showLog(r); }
  };

  await drawRuns();
  poll(() => { drawRuns(); tailLog(); drawFileChecks(); drawFakenet(); }, 2000);
}
