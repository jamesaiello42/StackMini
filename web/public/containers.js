// Your own containers on a Linux machine: the Containers card on its page, and the form for a Compose
// file or Dockerfile, which the App server dialog has too.
import { $, $$, esc, state, api, act, toast, modal } from '/common.js';
import { linkTarget } from '/links.js';

const SAYS = { running: ['Running', 'ok-tag'], partly: ['Partly running', 'warn-tag'], restarting: ['Keeps restarting', 'err-tag'], stopped: ['Not running', 'warn-tag'] };
const DOING = { waiting: 'Waiting for the machine to answer…', installing: 'Deploying… The first time takes a few minutes. It goes on if you leave.' };
const EXAMPLE = 'services:\n  jellyfin:\n    image: jellyfin/jellyfin:latest\n    ports:\n      - "8096:8096"\n    volumes:\n      - ./config:/config\n    restart: unless-stopped';
const NOT_PAGES = [21, 22, 25, 53, 1883, 3306, 5432, 6379, 27017]; // SSH, DNS, databases and the like: no page to open

const canHave = (vm) => vm.os === 'linux' && vm.engine === 'qemu' && !vm.template && !vm.isolated && ['nat', 'bridged'].includes(vm.network?.mode || 'nat');
const asLink = (name, p) => ({ name, port: p.port, path: '/', https: [443, 8443, 9443].includes(p.inside) });
const pagesOf = (ports) => (ports || []).filter((p) => p.proto === 'tcp' && !NOT_PAGES.includes(p.inside));

/** The first page of each container, for a machine's card. */
export const containerLinks = (vm) => (vm.containers || []).flatMap((c) => pagesOf(c.ports).slice(0, 1).map((p) => asLink(c.name, p)));

// ---------- the form ----------
/** apps: the ones to offer as a start. now: a container that is there already. */
export function containerFields({ apps = [], now = null } = {}) {
  const docker = now?.kind === 'dockerfile';
  return `<div class="grid2">
      ${now ? '' : `<label>Start from<select name="cFrom"><option value="">An empty file</option>${apps.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>`}
      <label>What you have<select name="cKind"><option value="compose">A Compose file</option><option value="dockerfile" ${docker ? 'selected' : ''}>A Dockerfile</option></select></label>
    </div>
    <label>Name<input name="cName" value="${esc(now?.name || '')}" ${now ? 'readonly' : ''} placeholder="jellyfin" maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
    <label><span data-c-label></span><textarea name="cText" class="mono" rows="12" spellcheck="false" autocapitalize="none" autocomplete="off"></textarea></label>
    <div class="btn-row"><button type="button" class="btn small" data-c-open>Open a file…</button><input type="file" class="hidden" data-c-file aria-label="Open a file"></div>
    <div class="stack" data-c-docker>
      <label>Ports<input name="cPort" value="${esc(now?.port || '')}" placeholder="8080, or 8080:80" autocomplete="off" autocapitalize="none">
        <span class="hint">Leave it empty to use the ports in the file's EXPOSE lines.</span></label>
      <div class="hint">Only the Dockerfile itself is sent, so it can't COPY files from your computer.</div>
    </div>
    <details ${now?.env ? 'open' : ''}><summary>Passwords and other settings (.env)</summary><label class="u-mt8">One per line, such as <code>DB_PASSWORD=…</code>
      <textarea name="cEnv" class="mono" rows="4" spellcheck="false" autocapitalize="none" autocomplete="off"></textarea></label></details>`;
}

export function bindContainerFields(root, { now = null, changed = () => {} } = {}) {
  const el = (n) => $(`[name=${n}]`, root);
  const texts = { compose: now?.compose || '', dockerfile: now?.dockerfile || '' }; // each kind keeps its own
  let kind = el('cKind').value;
  const show = () => {
    $('[data-c-docker]', root).classList.toggle('hidden', kind !== 'dockerfile');
    $('[data-c-label]', root).textContent = kind === 'dockerfile' ? 'Dockerfile' : 'Compose file (docker-compose.yml)';
    el('cText').placeholder = kind === 'dockerfile' ? 'FROM nginx:alpine\nEXPOSE 80' : EXAMPLE;
    el('cText').value = texts[kind];
    changed();
  };
  const turn = (to) => { texts[kind] = el('cText').value; kind = el('cKind').value = to; show(); };
  el('cEnv').value = now?.env || '';
  el('cKind').onchange = () => turn(el('cKind').value);
  el('cText').oninput = () => { texts[kind] = el('cText').value; changed(); };
  $('[data-c-open]', root).onclick = () => $('[data-c-file]', root).click();
  $('[data-c-file]', root).onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 64 * 1024) return toast('That file is too big for a Compose file or Dockerfile', 'err');
    const text = await file.text();
    turn(/^\s*FROM\s+\S/im.test(text) && !/^services:/m.test(text) ? 'dockerfile' : 'compose');
    el('cText').value = texts[kind] = text;
    changed();
  };
  if (el('cFrom')) el('cFrom').onchange = async (e) => {
    const id = e.target.value;
    if (!id) return;
    let app;
    try { app = await api('GET', `/api/apps/${id}/compose`); } catch (err) { return toast(err.message, 'err'); }
    if (e.target.value !== id) return; // another one was picked meanwhile
    turn('compose');
    el('cName').value = app.name;
    el('cText').value = texts.compose = app.compose;
    el('cEnv').value = app.env;
    $('details', root).open = !!app.env;
    changed();
  };
  show();
}

/** What the API wants to know, or null when nothing was filled in. */
export function readContainer(root) {
  const v = (n) => $(`[name=${n}]`, root).value;
  if (!v('cText').trim()) return null;
  const kind = v('cKind');
  return { name: v('cName').trim(), kind, [kind]: v('cText'), env: v('cEnv'), ...(kind === 'dockerfile' ? { port: v('cPort') } : {}) };
}

/** The apps of the list that can be a start for your own file. */
export const startingApps = (except = []) => (state.catalog?.apps || []).filter((a) => a.id !== 'pihole' && !except.includes(a.id)).sort((a, b) => a.name.localeCompare(b.name));

const sent = new Map(); // what was deployed from this page, to go on with when it failed

function deployContainerModal(vm, now, done) {
  const m = modal(now ? `Edit ${now.name}` : 'Deploy a container', `<div class="stack">
      <div class="hint">${now ? 'Deploying again also gets the newest images. Its data stays.' : 'Paste a Compose file or Dockerfile, or start from an app. StackMini installs Docker on the machine if it isn\'t there, starts the container and opens its ports.'}</div>
      ${containerFields({ apps: startingApps(vm.apps), now })}
      ${(vm.network?.mode || 'nat') === 'nat' ? '<div class="hint">Its ports open on this Mac, so devices on your network can reach it.</div>' : ''}
      <div class="error" id="c-error"></div></div>`,
    `<button class="btn" data-close>Cancel</button><button class="btn primary" id="c-deploy">${now ? 'Deploy again' : 'Deploy'}</button>`);
  bindContainerFields(m.root, { now, changed: () => { $('#c-error', m.root).textContent = ''; } });
  $('#c-deploy', m.root).onclick = async (e) => {
    const error = $('#c-error', m.root);
    const what = readContainer(m.root);
    error.textContent = what ? '' : 'Paste a Compose file or a Dockerfile first.';
    if (!what) return;
    e.target.disabled = true;
    try {
      await api('POST', `/api/vms/${vm.id}/containers`, { ...what, ...(now ? { replace: true } : {}) });
      sent.set(`${vm.id}/${what.name}`, what);
      m.close();
      done();
    } catch (err) {
      error.textContent = err.message;
      e.target.disabled = false;
    }
  };
}

function removeModal(vm, name, done) {
  const m = modal(`Remove ${name}`, `<div class="stack"><div>Its containers are stopped and removed from the machine, and its ports are closed.</div>
      <label class="check"><input type="checkbox" id="c-data"> Delete its settings and data too</label>
      <div class="hint">Otherwise they stay in <code>/opt/apps/${esc(name)}</code>, and a container you deploy with the same name uses them again.</div>
      <div class="error" id="c-error"></div></div>`,
    '<button class="btn" data-close>Cancel</button><button class="btn danger" id="c-remove">Remove</button>');
  $('#c-remove', m.root).onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api('DELETE', `/api/vms/${vm.id}/containers/${name}`, { data: $('#c-data', m.root).checked });
      m.close();
      done();
    } catch (err) {
      $('#c-error', m.root).textContent = err.message;
      e.target.disabled = false;
    }
  };
}

// ---------- the card ----------
export const containersCard = (vm) => (canHave(vm)
  ? '<div class="card stack" id="containers-card"><div class="u-between u-gap8"><h2 class="u-h2">Containers</h2><button type="button" class="btn small primary" id="container-new">Deploy a container…</button></div><div class="stack" id="containers-now"></div></div>' : '');

function row(vm, c, { job, answers }) {
  const doing = job?.name === c.name && DOING[job.state];
  const links = pagesOf(c.ports).map((p) => ({ ...linkTarget(vm, asLink(c.name, p)), p }));
  const open = links.filter((l) => l.href && l.p.ready);
  const others = (c.ports || []).filter((p) => !pagesOf([p]).length).map((p) => `${p.port}${p.proto === 'udp' ? ' (UDP)' : ''}`);
  const st = !doing && answers ? SAYS[c.state] : null;
  return `<div class="drive-row" data-container="${esc(c.name)}"><div class="u-minw0"><b class="u-break-word">${open.length && c.state !== 'stopped' ? `<a href="${esc(open[0].href)}" target="_blank" rel="noopener noreferrer">${esc(c.name)}</a>` : esc(c.name)}</b>
      ${st ? `<span class="tag ${st[1]}">${st[0]}</span>` : ''}
      ${open.map((l) => `<div class="hint u-break-all"><a href="${esc(l.href)}" target="_blank" rel="noopener noreferrer">${esc(l.href)}</a></div>`).join('')}
      ${others.length ? `<div class="hint">Other ports: ${esc(others.join(', '))}</div>` : ''}
      ${doing ? `<div class="hint" role="status">${doing}</div>` : c.error ? `<div class="error u-break-word">${esc(c.error)}</div>` : ''}</div>
    ${doing || !answers ? '' : `<div class="btn-row"><button type="button" class="btn small" data-c-log>Log</button><button type="button" class="btn small" data-c-edit>Edit…</button><button type="button" class="btn small danger" data-c-remove>Remove…</button></div>`}</div>`;
}

/** ports(list, before): called when the machine's forwarded ports changed. */
export async function drawContainers(vm, ports = () => {}) {
  const box = $('#containers-now');
  if (!box) return;
  const turn = (box.dataset.turn = String(Number(box.dataset.turn || 0) + 1)); // the last call draws
  const url = `/api/vms/${vm.id}/containers`;
  const again = () => drawContainers(vm, ports);
  $('#container-new').onclick = () => deployContainerModal(vm, null, again);
  const draw = (now) => {
    const on = !!vm.status?.running;
    $('#container-new').disabled = !on || !!DOING[now?.job?.state];
    if (now?.portForwards && JSON.stringify(now.portForwards) !== JSON.stringify(vm.portForwards || [])) { // opened or closed a moment ago
      const before = vm.portForwards;
      vm.portForwards = now.portForwards;
      ports(vm.portForwards, before);
    }
    const list = now?.containers || [];
    box.innerHTML = `${list.length ? '' : `<div class="hint">Your own Docker containers, such as Jellyfin, from a Compose file or a Dockerfile.${on ? '' : ' Start the machine to deploy one.'}</div>`}
      <div>${list.map((c) => row(vm, c, now)).join('')}</div>
      ${now?.portsError ? `<div class="warn">Not all of its ports are open: ${esc(now.portsError)}</div>` : ''}
      ${now?.job?.log && now.job.state !== 'done' ? '<pre class="log" id="container-log"></pre>' : ''}
      ${list.length && on && !now.answers && !DOING[now.job?.state] ? '<div class="hint">Waiting for the machine to answer…</div>' : ''}`;
    const log = $('#container-log', box);
    if (log) { log.textContent = now.job.log; log.scrollTop = log.scrollHeight; }
    $$('[data-container]', box).forEach((r) => {
      const name = r.dataset.container;
      const does = (what, fn) => { const b = $(`[data-c-${what}]`, r); if (b) b.onclick = () => fn(b); };
      does('log', async (b) => {
        const got = await act(b, () => api('GET', `${url}/${name}/log`));
        if (!got) return;
        const m = modal(`Log of ${name}`, '<pre class="log"></pre>', '<button class="btn" data-close>Close</button>');
        const pre = $('.log', m.root);
        pre.textContent = got.log || 'Nothing yet.';
        pre.scrollTop = pre.scrollHeight;
      });
      does('edit', async (b) => { const got = await act(b, () => api('GET', `${url}/${name}`)); if (got) deployContainerModal(vm, { ...got, ...(list.find((c) => c.name === name)?.error ? sent.get(`${vm.id}/${name}`) : {}) }, again); });
      does('remove', () => removeModal(vm, name, again));
    });
  };
  let last = null;
  draw(last);
  for (;;) {
    const now = await api('GET', url).catch(() => null);
    if (!box.isConnected || box.dataset.turn !== turn) return;
    // the same answer again changes nothing, so a tap at that moment isn't swallowed
    if (now && JSON.stringify(now) !== JSON.stringify(last)) { last = now; draw(now); }
    if (!vm.status?.running && !DOING[last?.job?.state]) return;
    const busy = DOING[last?.job?.state] || (last?.containers.length && !last.answers);
    await new Promise((r) => setTimeout(r, busy ? 3000 : 30000));
    if (!box.isConnected || box.dataset.turn !== turn) return;
  }
}
