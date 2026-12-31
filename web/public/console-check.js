// A file check's own page (console.html?check=fck…): beside the screen, what the file does while
// it does it: warnings, programs, network, files and the log. When the check is over, the
// screen's place shows its screenshots to step through, and the panel shows the report.
// Everything here comes from a VM that runs a file nobody trusts: text goes in through esc().
import { esc, fmtBytes } from '/common.js';

const STEPS = { uploading: 'Uploading', queued: 'Waiting for another check', creating: 'Making the sandbox', booting: 'Getting the sandbox ready', copying: 'Copying the file in', running: 'Running', done: 'Finished', error: 'Error', cancelled: 'Cancelled' };
const VERDICT = { malicious: ['bad', 'Clearly malicious'], suspicious: ['warn', 'Suspicious'], clean: ['ok', 'No red flags found'] };
const PROGRAM = /\.(exe|dll|sys|scr|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|lnk|msi|jar|sh|py|elf|so)$/i;
const POLL_MS = 1500;
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** The programs as a tree: what the file started, and what else started meanwhile. */
export function processTree(processes) {
  const kids = new Map();
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  for (const p of processes) {
    const parent = byPid.get(p.parent);
    const k = parent && parent !== p ? parent : null;
    kids.set(k, [...(kids.get(k) || []), p]);
  }
  const seen = new Set();
  const walk = (p, depth, into) => {
    if (seen.has(p)) return;
    seen.add(p);
    into.push({ ...p, depth });
    for (const c of kids.get(p) || []) walk(c, depth + 1, into);
  };
  // the highest process that names the file starts each tree
  const isRoot = (p) => { for (let q = byPid.get(p.parent), n = 0; q && n < 50; q = byPid.get(q.parent), n++) if (q.sample && q !== p) return false; return true; };
  const file = [];
  for (const p of processes.filter((x) => x.sample && isRoot(x))) walk(p, 0, file);
  const other = [];
  for (const p of kids.get(null) || []) walk(p, 0, other);
  for (const p of processes) walk(p, 0, other); // parents that name each other
  return { file, other };
}

export function initCheck({ id, panel, screen }) {
  const base = `/api/filechecks/${id}`;
  document.body.classList.add('check');
  panel.classList.remove('hidden');
  panel.innerHTML = `
    <div class="ck-head">
      <div class="ck-row"><span class="pill" id="ck-verdict">…</span><span id="ck-step" role="status"></span><b id="ck-time"></b></div>
      <div class="ck-row" id="ck-buttons">
        <button class="btn small hidden" id="ck-more" title="Watch 5 minutes longer, up to an hour in all">+5 min</button>
        <button class="btn small primary hidden" id="ck-finish" title="Stop watching and make the report">Finish now</button>
        <button class="btn small hidden" id="ck-cancel" title="Stop and delete the sandbox, without a report">Cancel</button>
      </div>
      <div class="hint" id="ck-hint"></div>
    </div>
    <div class="ck-tabs" role="tablist">${[['flags', 'Warnings'], ['programs', 'Programs'], ['network', 'Network'], ['files', 'Files'], ['log', 'Log']]
    .map(([k, t]) => `<button role="tab" data-tab="${k}" aria-selected="false" aria-controls="ck-body">${t}<span class="ck-n" data-n="${k}"></span></button>`).join('')}</div>
    <div id="ck-body" role="tabpanel" tabindex="0"></div>`;
  const $ = (s) => panel.querySelector(s);
  let tab = 'programs';
  let view = null;
  let skew = 0; // the server's clock minus ours
  let timer = null;
  let drawn = '';
  const opened = new Set(); // the details someone opened stay open while the list is redrawn

  async function call(path, body) {
    const r = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-vmm': '1' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
    return j;
  }

  // ---------- the lists ----------
  const more = (key, summary, body, cls = '') => `<details class="ck-item ${cls}" data-key="${esc(key)}" ${opened.has(key) ? 'open' : ''}><summary>${summary}</summary>${body}</details>`;
  const empty = (text) => `<p class="hint">${esc(text)}</p>`;
  const nameOf = (rep, pid) => rep.processes.find((p) => p.pid === pid)?.name;
  function program(p, rep) {
    const conns = rep.connections.filter((c) => c.pid && c.pid === p.pid);
    const tag = p.outside ? '<span class="ck-tag bad">unusual place</span>' : p.sample ? '<span class="ck-tag">the file</span>' : '';
    return more(`p${p.pid}:${p.name}`, `<span class="ck-in" data-depth="${Math.min(p.depth, 8)}"></span><b>${esc(p.name)}</b> <span class="hint">${esc(p.pid)}</span> ${tag}${conns.length ? ' <span class="ck-tag warn">network</span>' : ''}`,
      `<div class="ck-more">${p.path ? `<div class="hint">Program</div><code>${esc(p.path)}</code>` : ''}${p.cmd ? `<div class="hint">Command</div><code>${esc(p.cmd)}</code>` : ''}${conns.length ? `<div class="hint">Connections</div>${conns.map((c) => `<code>${esc(c.remote)}:${esc(c.port)} ${esc(c.state)}</code>`).join('')}` : ''}</div>`);
  }
  const LISTS = {
    flags(rep) {
      const flags = rep.flags.map((f) => `<li class="${f.level === 'malicious' ? 'bad' : ''}">${f.at != null ? `<span class="hint">${esc(clock(f.at))}</span> ` : ''}${esc(f.text)}</li>`).join('');
      const d = view.run.defender;
      const def = d ? `<p class="hint">${d.checked ? (d.detections?.length ? '' : d.looked === false ? "Microsoft Defender found nothing, but it wasn't fully looking." : 'Microsoft Defender found nothing.') : "Couldn't ask Microsoft Defender."}</p>` : '';
      return `${flags ? `<ul class="ck-flags">${flags}</ul>` : empty(view.run.final ? 'No red flags. A quiet run is not proof that a file is safe.' : 'No warnings so far.')}${def}
        ${rep.notes.length ? `<h3>Normal for an installer</h3><ul class="ck-flags calm">${rep.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}`;
    },
    programs(rep) {
      const { file, other } = processTree(rep.processes);
      return `<h3>Started by the file</h3>${file.map((p) => program(p, rep)).join('') || empty(view.run.final ? 'It was not seen running.' : 'Not seen yet.')}
        ${other.length ? more('other', `Other programs that started meanwhile (${other.length})`, other.map((p) => program(p, rep)).join(''), 'group') : ''}`;
    },
    network(rep) {
      const row = (a, b) => `<div class="ck-line"><code>${esc(a)}</code><span class="hint">${esc(b)}</span></div>`;
      const fake = rep.fakenet;
      const all = [
        ...rep.connections.map((c) => row(`${c.remote}:${c.port}`, `${c.state}${nameOf(rep, c.pid) ? ` · ${nameOf(rep, c.pid)}` : ''}`)),
        ...(fake?.connections || []).map((c) => row(`${c.remote}:${c.port}`, `${c.proto}${c.remote === '10.66.0.1' ? ', a name below, answered by the fake internet' : ''}${c.count > 1 ? ` ×${c.count}` : ''}`)),
      ].join('');
      const own = new Set(rep.windowsOwn || []);
      const by = (n) => rep.lookups?.find((l) => l.name === n)?.by.join(', ') || '';
      const names = [...new Set([...rep.dns, ...(fake?.dns || [])])].filter((n) => !own.has(n)).map((n) => row(n, by(n))).join('');
      return `<h3>Connections</h3>${all || empty('None.')}<h3>Names looked up</h3>${names || empty('None.')}
        ${own.size ? more('own', `Windows' own lookups (${own.size})`, [...own].map((n) => row(n, by(n))).join(''), 'group') : ''}
        ${view.run.network === 'fakenet' ? '' : empty('This check has no network, so a program that needs the internet may give up early. Pick Fake internet when you start a check to see more of what it tries.')}`;
    },
    files(rep) {
      if (!rep.files) return empty(view.run.final ? "The files weren't checked." : 'Looking for new files…');
      const auto = rep.autoruns.map((a) => `<div class="ck-line"><code>${esc(a)}</code></div>`).join('');
      const isProgram = (f) => !!f.runs || PROGRAM.test(f.path); // runs: Linux may run it, whatever its name
      const list = [...rep.files.list].sort((a, b) => isProgram(b) - isProgram(a));
      return `${auto ? `<h3>New ways to start automatically</h3>${auto}` : ''}<h3>New or changed files (${esc(rep.files.total)})</h3>
        ${list.map((f) => `<div class="ck-line"><code>${esc(f.path)}</code>${isProgram(f) ? '<span class="ck-tag warn">program</span>' : ''}<span class="hint">${esc(fmtBytes(f.size))}</span></div>`).join('') || empty('None.')}`;
    },
  };

  function draw() {
    const { run } = view;
    const rep = run.report || view.live;
    const counts = rep ? { flags: rep.flags.length, programs: processTree(rep.processes).file.length, network: rep.connections.length + (rep.fakenet?.connections.length || 0) + new Set([...rep.dns, ...(rep.fakenet?.dns || [])]).size - (rep.windowsOwn?.length || 0), files: rep.files?.total || 0 } : {};
    for (const n of panel.querySelectorAll('[data-n]')) {
      n.textContent = counts[n.dataset.n] || '';
      n.classList.toggle('bad', n.dataset.n === 'flags' && !!counts.flags);
    }
    for (const b of panel.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    const html = tab === 'log' ? `<pre class="ck-log">${esc(view.log || 'Nothing yet.')}</pre>`
      : rep ? LISTS[tab](rep)
      : run.final ? empty(run.error || 'This check ended before the file ran.')
      : empty('This fills in as soon as the file is running.');
    if (html === drawn) return;
    drawn = html;
    const body = $('#ck-body');
    const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 20;
    const top = body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = tab === 'log' && atEnd ? body.scrollHeight : top;
  }

  function head() {
    const { run, live, reporting } = view;
    const rep = run.report || live;
    const [cls, label] = run.report ? VERDICT[run.report.verdict] || ['', '?']
      : run.final ? ['', 'No report'] : rep?.flags.length ? ['warn', `${rep.flags.length} warning${rep.flags.length === 1 ? '' : 's'} so far`] : ['', rep ? 'Nothing so far' : 'Not started'];
    $('#ck-verdict').className = `pill ${cls}`;
    $('#ck-verdict').textContent = label;
    $('#ck-step').textContent = reporting ? 'Making the report…' : `${STEPS[run.state] || run.state}${run.final || run.state === 'running' ? '' : '…'}`;
    const left = run.state === 'running' && run.endsAt && !reporting ? (Date.parse(run.endsAt) - Date.now() - skew) / 1000 : null;
    $('#ck-time').textContent = left == null ? '' : `${clock(Math.max(0, left))} left`;
    $('#ck-more').classList.toggle('hidden', left == null);
    $('#ck-finish').classList.toggle('hidden', left == null);
    $('#ck-cancel').classList.toggle('hidden', !!run.final);
    // the log's last line says what the wait is for
    const last = view.log.trim().split('\n').pop().replace(/^\d\d:\d\d:\d\d /, '');
    $('#ck-hint').textContent = run.final ? run.error || (run.report ? 'The sandbox is deleted. Step through its screenshots, or look at what the file did.' : '')
      : reporting ? 'Asking Microsoft Defender and reading what Windows logged. This takes a minute or two.'
      : run.state !== 'running' ? last
      : run.handsOn ? 'The mouse and keyboard are yours: click in the screen.'
      : 'StackMini moves the mouse and clicks through installers. Click in the screen to take over.';
  }

  async function refresh() {
    clearTimeout(timer);
    try {
      view = await call('/live');
      skew = Date.parse(view.now) - Date.now();
      // open on what matters: the warnings, once there is a report
      if (view.run.report && !refresh.over) { refresh.over = true; if (!refresh.picked) tab = 'flags'; }
      head();
      draw();
      if (view.run.final) return;
    } catch (e) {
      $('#ck-hint').textContent = e.message;
    }
    timer = setTimeout(refresh, document.hidden ? 5000 : POLL_MS);
  }

  $('.ck-tabs').onclick = (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    tab = b.dataset.tab;
    refresh.picked = true;
    if (view) draw();
    $('#ck-body').scrollTop = tab === 'log' ? $('#ck-body').scrollHeight : 0;
  };
  $('#ck-body').addEventListener('toggle', (e) => {
    const k = e.target.dataset?.key;
    if (!k || !e.target.isConnected) return;
    if (e.target.open) opened.add(k); else opened.delete(k);
    drawn = ''; // the next draw starts from what is open now
  }, true);
  const press = (sel, path, body) => {
    $(sel).onclick = async () => {
      $(sel).disabled = true;
      let failed = '';
      try { await call(path, body); } catch (e) { failed = e.message; }
      $(sel).disabled = false;
      await refresh();
      if (failed) $('#ck-hint').textContent = failed;
    };
  };
  press('#ck-more', '/time', { addSec: 300 });
  press('#ck-finish', '/time', { finish: true });
  press('#ck-cancel', '/cancel', {});

  // the first click or key in the screen takes the controls; only looking leaves them with StackMini
  let asked = false;
  const takeOver = () => {
    if (asked || !view || view.run.final || view.run.handsOn || !screen.querySelector('canvas')) return;
    asked = true;
    call('/takeover', {}).then(refresh, () => { asked = false; });
  };
  for (const ev of ['pointerdown', 'keydown', 'wheel']) screen.addEventListener(ev, takeOver, { capture: true, passive: true });
  document.querySelector('#kbd-input').addEventListener('beforeinput', takeOver);
  document.querySelector('#keys').addEventListener('click', takeOver);

  setInterval(() => { if (view && !view.run.final) head(); }, 1000);
  refresh();

  /** The check is over: its screenshots take the screen's place. False if there are none. */
  async function replay() {
    await refresh();
    const n = view?.run.shots || 0;
    // nothing left to type into or record
    for (const s of ['#cad', '#paste', '#rec', '#shot', '#kbd', '#keys', '#mode']) document.querySelector(s).classList.add('hidden');
    if (!n) return false;
    screen.innerHTML = `<div class="ck-replay"><img alt=""><div class="ck-row">
      <button class="btn small" data-go="-1" aria-label="Previous screenshot">◀</button>
      <input type="range" min="1" max="${n}" value="${n}" aria-label="Screenshot"><button class="btn small" data-go="1" aria-label="Next screenshot">▶</button><span class="hint"></span></div></div>`;
    const range = screen.querySelector('input');
    const show = () => {
      const img = screen.querySelector('img');
      img.src = `${base}/shots/${range.value}`;
      img.alt = `Screenshot ${range.value} of ${n}`;
      screen.querySelector('.hint').textContent = `${range.value} of ${n}`;
    };
    range.oninput = show;
    for (const b of screen.querySelectorAll('[data-go]')) b.onclick = () => { range.value = Number(range.value) + Number(b.dataset.go); show(); };
    show();
    return true;
  }
  return { replay };
}
