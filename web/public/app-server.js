// The App server dialog: pick Docker apps from a searchable list and get a Linux server that has them.
import { $, $$, esc, state, api, toast, modal } from '/common.js';
import { locationField } from '/folder-picker.js';
import { networkFields, readNetwork, setupNetworkToggle } from '/vm-hardware.js';
import { setupGithubImport } from '/new-vm.js';
import { containerFields, bindContainerFields, readContainer, startingApps } from '/containers.js';

const MAX_APPS = 15; // the same as web/src/app-rules.js
const IMAGE = 'ubuntu-26.04';

/** The apps that have every word of the search in their name, description or category. The name counts first. */
export function findApps(apps, search, category = '') {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = apps.filter((a) => (!category || a.category === category)
    && words.every((w) => `${a.name} ${a.id} ${a.about} ${a.category}`.toLowerCase().includes(w)));
  const first = (a) => (words.length && a.name.toLowerCase().startsWith(words[0]) ? 0 : words.length && a.name.toLowerCase().includes(words[0]) ? 1 : 2);
  return found.sort((a, b) => first(a) - first(b) || a.name.localeCompare(b.name));
}

/** The hardware these apps need together. */
export function hardwareFor(apps) {
  const memory = 1024 + apps.reduce((n, a) => n + a.memoryMB, 0);
  return { memoryGB: Math.max(2, Math.ceil(memory / 1024)), cpus: apps.length > 4 || memory > 5120 ? 4 : 2, diskGB: 64 + apps.reduce((n, a) => n + (a.diskGB || 0), 0) };
}

export function appServerModal() {
  const host = state.host || {};
  const all = state.catalog.apps;
  const picked = new Set();
  let category = '';
  const own = new Set(); // hardware typed by hand stays
  const m = modal('📦 App server', `<div class="stack">
      <div class="hint">Pick the apps you want. StackMini makes a Linux server, installs Docker and starts them. They open with one tap from the Machines page.</div>
      ${!host.connected ? '<div class="warn">The runner is offline, see the Host page.</div>' : ''}
      <input type="search" id="app-search" placeholder="Search ${all.length} apps, e.g. Jellyfin or photos" aria-label="Search apps" autocomplete="off" autocapitalize="none" spellcheck="false">
      <div class="tag-chips" id="app-categories"></div>
      <div class="app-list" id="app-list" role="group" aria-label="Apps"></div>
      <div class="tag-chips" id="app-picked" role="status"></div>
      <details id="app-own"><summary>Your own Compose file or Dockerfile</summary><div class="stack u-mt8">
        <div class="hint">For anything that isn't in the list, on its own or next to the apps you picked. You can add more later on the server's page.</div>
        ${containerFields({ apps: startingApps() })}
      </div></details>
      <div class="grid2">
        <label>Name<input name="name" placeholder="app-server" maxlength="64"></label>
        <label>Username<input name="username" value="${esc(localStorage.getItem('vmm.username') || 'dev')}" autocomplete="off" autocapitalize="none"></label>
      </div>
      <label>Password for the server itself<input name="password" type="password" autocomplete="new-password"></label>
      <details><summary>SSH keys, hardware and network</summary><div class="stack u-mt8">
        <label>SSH public keys (one per line), instead of a password or next to it
          <textarea name="sshKeys" rows="3" placeholder="ssh-ed25519 AAAA… you@laptop">${esc(localStorage.getItem('vmm.sshKeys') || '')}</textarea></label>
        <div class="gh-import"><input name="ghUser" placeholder="GitHub username" autocomplete="off"><button type="button" class="btn small" id="gh-import">Import keys from GitHub</button><span class="hint" id="gh-msg"></span></div>
        <div class="grid3">
          <label>vCPUs<input type="number" name="cpus" min="1" max="${host.cpus || 64}"></label>
          <label>Memory (GB)<input type="number" name="memoryGB" min="1" step="0.5"></label>
          <label>Disk (GB)<input type="number" name="diskGB" min="16"></label>
        </div>
        ${networkFields({ os: 'linux', network: { mode: 'nat' } })}
        ${locationField()}
      </div></details>
      <label class="check"><input type="checkbox" name="autostart" checked> Start automatically when the Mac boots</label>
      <div class="hint" id="app-needs"></div>
      <div class="error" id="app-error"></div>
    </div>`,
    '<button class="btn" data-close>Cancel</button><button class="btn primary" id="app-create" disabled>Create server</button>');
  const el = (n) => $(`[name=${n}]`, m.root);
  const apps = () => all.filter((a) => picked.has(a.id));

  const drawPicked = () => {
    const now = apps();
    const all = now.length + (readContainer(m.root) ? 1 : 0);
    $('#app-picked', m.root).innerHTML = now.map((a) => `<button type="button" class="tag-chip on" data-drop="${a.id}" aria-label="Remove ${esc(a.name)}">${esc(a.name)} ✕</button>`).join('');
    $$('[data-drop]', m.root).forEach((b) => (b.onclick = () => { picked.delete(b.dataset.drop); draw(); }));
    const need = hardwareFor(all > now.length ? [...now, { memoryMB: 1024 }] : now); // a guess for your own
    for (const k of ['cpus', 'memoryGB', 'diskGB']) if (!own.has(k)) el(k).value = Math.min(need[k], k === 'cpus' ? host.cpus || 64 : Infinity);
    const much = host.memoryMB && Number(el('memoryGB').value) * 1024 > host.memoryMB / 2;
    $('#app-needs', m.root).innerHTML = all ? `The server gets ${esc(el('memoryGB').value)} GB of memory and a disk that can grow to ${esc(el('diskGB').value)} GB.${much ? ' <span class="u-amber">That is more than half of this Mac\'s memory.</span>' : ''}` : '';
    const btn = $('#app-create', m.root);
    btn.disabled = !all;
    btn.textContent = all ? `Create server with ${all} app${all === 1 ? '' : 's'}` : 'Create server';
  };
  const drawList = () => {
    const found = findApps(all, $('#app-search', m.root).value, category);
    $('#app-list', m.root).innerHTML = found.map((a) => `<label class="app-row"><input type="checkbox" value="${a.id}" ${picked.has(a.id) ? 'checked' : ''}>
      <span class="u-minw0"><b>${esc(a.name)}</b><span class="hint">${esc(a.about)}</span>${a.note && picked.has(a.id) ? `<span class="hint app-note">${esc(a.note)}</span>` : ''}</span></label>`).join('')
      || '<div class="hint app-none">No app matches. Try another word, or another category.</div>';
    $$('input', $('#app-list', m.root)).forEach((box) => (box.onchange = () => {
      if (box.checked && picked.size >= MAX_APPS) { box.checked = false; return toast(`Pick up to ${MAX_APPS} apps for one server`, 'err'); }
      if (box.checked) picked.add(box.value); else picked.delete(box.value);
      const at = $('#app-list', m.root).scrollTop;
      draw();
      $('#app-list', m.root).scrollTop = at;
      $(`#app-list input[value="${box.value}"]`, m.root)?.focus({ preventScroll: true });
    }));
  };
  const drawCategories = () => {
    const names = [...new Set(all.map((a) => a.category))];
    $('#app-categories', m.root).innerHTML = ['', ...names].map((c) => `<button type="button" class="tag-chip ${c === category ? 'on' : ''}" aria-pressed="${c === category}" data-cat="${esc(c)}">${esc(c || 'All')}</button>`).join('');
    $$('[data-cat]', m.root).forEach((b) => (b.onclick = () => { category = b.dataset.cat; drawCategories(); drawList(); $('#app-list', m.root).scrollTop = 0; }));
  };
  const draw = () => { drawList(); drawPicked(); };
  $('#app-search', m.root).oninput = () => { drawList(); $('#app-list', m.root).scrollTop = 0; };
  for (const k of ['cpus', 'memoryGB', 'diskGB']) el(k).oninput = () => { own.add(k); drawPicked(); };
  drawCategories();
  drawList();
  bindContainerFields(m.root, { changed: drawPicked });
  setupGithubImport(m.root);
  setupNetworkToggle(m.root);
  $$('[name=netMode] option', m.root).forEach((o) => { if (['internal', 'none'].includes(o.value)) o.remove(); }); // the apps are downloaded
  if (!matchMedia('(pointer: coarse)').matches) $('#app-search', m.root).focus(); // a phone's keyboard would cover the list

  $('#app-create', m.root).onclick = async (e) => {
    const btn = e.target, label = btn.textContent;
    const sshKeys = el('sshKeys').value.split('\n').map((x) => x.trim()).filter(Boolean);
    $('#app-error', m.root).textContent = '';
    if (!sshKeys.length && !el('password').value) {
      $('#app-error', m.root).textContent = 'Choose a password for the server, or add an SSH key, so you can sign in to it.';
      el('password').focus();
      return;
    }
    const mine = readContainer(m.root);
    // said now, not after the server is made
    const wrong = mine && (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(mine.name) ? 'Give your own container a name: lowercase letters, digits, - and _, such as jellyfin.'
      : picked.has(mine.name) ? `You also picked ${mine.name} from the list. Give your own container another name.` : '');
    if (wrong) {
      $('#app-error', m.root).textContent = wrong;
      $('#app-own', m.root).open = true;
      el('cName').focus();
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const vm = await api('POST', '/api/vms/quick', {
        image: IMAGE, name: el('name').value.trim() || 'app-server', apps: [...picked],
        cpus: parseInt(el('cpus').value, 10), memoryMB: Math.round(parseFloat(el('memoryGB').value) * 1024), diskGB: parseInt(el('diskGB').value, 10),
        autostart: el('autostart').checked, network: readNetwork(m.root), location: el('location')?.value.trim() || undefined,
        cloudInit: { username: el('username').value.trim(), sshKeys, password: el('password').value },
      });
      localStorage.setItem('vmm.sshKeys', sshKeys.join('\n'));
      localStorage.setItem('vmm.username', el('username').value.trim());
      m.close();
      toast(`Creating ${vm.name}. Its page shows how far the apps are.`, 'ok');
      // the server is there now: a mistake in the file is told on top of its page, where it can be deployed again
      if (mine) await api('POST', `/api/vms/${vm.id}/containers`, mine).catch((err) => toast(`${mine.name} wasn't deployed: ${err.message}`, 'err'));
      location.hash = `#/vm/${vm.id}`;
    } catch (err) {
      $('#app-error', m.root).textContent = err.message;
      btn.disabled = false;
      btn.textContent = label;
    }
  };
}
