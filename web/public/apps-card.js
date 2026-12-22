// The Apps card on an app server's page: how far each app is, its address, first password and log.
import { $, $$, esc, state, api, act, copyText, modal } from '/common.js';
import { linkTarget } from '/links.js';

const SAYS = { waiting: ['Waiting', ''], installing: ['Installing…', 'warn-tag'], running: ['Running', 'ok-tag'], stopped: ['Not running', 'warn-tag'], failed: ['Failed, tries again', 'err-tag'] };

const appsOf = (vm) => (vm.apps || []).map((id) => state.catalog?.apps?.find((a) => a.id === id)).filter(Boolean);

/** The apps as links, for a machine's card. */
export const appLinks = (vm) => appsOf(vm).map((a) => ({ name: a.name, port: a.port, path: a.path || '/' }));

export const appsCard = (vm) => (vm.apps?.length && !vm.template
  ? '<div class="card stack" id="apps-card"><h2 class="u-h2">Apps</h2><div class="stack" id="apps-now"></div></div>' : '');

function body(vm, now) {
  const on = !!vm.status?.running;
  const top = !on ? 'Start the machine to use its apps.'
    : !now ? 'Looking…'
      : !now.answers ? 'The server is starting. The first time takes a few minutes.'
        : now.docker === 'failed' ? "Docker couldn't be installed. StackMini tries again in a minute. Check the machine's network."
          : now.docker !== 'done' ? 'Installing Docker…' : '';
  return `${top ? `<div class="hint" role="status">${top}</div>` : ''}
    <div>${appsOf(vm).map((a) => {
      const to = linkTarget(vm, a);
      const st = on && now?.answers ? now.apps[a.id] || 'waiting' : null;
      const there = st === 'running' || st === 'stopped';
      return `<div class="drive-row" data-app="${a.id}"><div class="u-minw0"><b class="u-break-word">${to.href && st === 'running' ? `<a href="${esc(to.href)}" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a>` : esc(a.name)}</b>
          ${st ? `<span class="tag ${SAYS[st][1]}">${SAYS[st][0]}</span>` : ''}
          <div class="hint u-break-word">${to.href ? esc(to.href) : esc(to.why)}${a.note ? `<br>${esc(a.note)}` : ''}</div></div>
        <div class="btn-row">${a.hasLogin && there ? '<button type="button" class="btn small" data-password>Password…</button>' : ''}${there || st === 'failed' ? '<button type="button" class="btn small" data-log>Log</button>' : ''}</div></div>`;
    }).join('')}</div>
    <div class="hint">Each app is a folder in <code>/opt/apps</code> on the server, with its settings and data.</div>`;
}

function showPassword(vm, app, { user, password }) {
  const m = modal(`Sign in to ${app.name}`, `<div class="stack"><div class="hint">Made by the server when it installed ${esc(app.name)}. If you changed it there, the new one counts.</div>
    ${user ? `<div>User name: <b>${esc(user)}</b></div>` : ''}
    <div class="ssh-line"><code>${esc(password)}</code><button class="btn small" id="copy-password">Copy</button></div></div>`, '<button class="btn" data-close>Close</button>');
  $('#copy-password', m.root).onclick = (e) => copyText(password, e.target);
}

export async function drawApps(vm) {
  const box = $('#apps-now');
  if (!box) return;
  const turn = (box.dataset.turn = String(Number(box.dataset.turn || 0) + 1)); // the last call draws
  const url = `/api/vms/${vm.id}/apps`;
  const draw = (now) => {
    box.innerHTML = body(vm, now);
    $$('[data-app]', box).forEach((row) => {
      const app = appsOf(vm).find((a) => a.id === row.dataset.app);
      const pw = $('[data-password]', row), log = $('[data-log]', row);
      if (pw) pw.onclick = async () => { const r = await act(pw, () => api('POST', `${url}/${app.id}/password`, {})); if (r) showPassword(vm, app, r); };
      if (log) log.onclick = async () => {
        const r = await act(log, () => api('GET', `${url}/${app.id}/log`));
        if (!r) return;
        const m = modal(`Log of ${app.name}`, '<pre class="log"></pre>', '<button class="btn" data-close>Close</button>');
        const pre = $('.log', m.root);
        pre.textContent = r.log || 'Nothing yet.';
        pre.scrollTop = pre.scrollHeight;
      };
    });
  };
  let last = null;
  draw(last);
  if (!vm.status?.running) return;
  for (;;) {
    const now = await api('GET', url).catch(() => null);
    if (!box.isConnected || box.dataset.turn !== turn) return;
    // the same answer again changes nothing, so a tap at that moment isn't swallowed
    if (now && JSON.stringify(now) !== JSON.stringify(last)) { last = now; draw(now); }
    const busy = !last?.answers || Object.values(last.apps).some((s) => s !== 'running');
    await new Promise((r) => setTimeout(r, busy ? 5000 : 30000));
    if (!box.isConnected || box.dataset.turn !== turn) return;
  }
}
