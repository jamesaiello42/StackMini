// The Settings page: storage, backups, API tokens, share links, sign-in, recently deleted.
import { jumpBar } from '/jump.js';
import { $, $$, esc, fmtBytes, state, copyText, api, toast, act, saveAfter, plural } from '/common.js';
import { backupRows, bindBackupRows } from '/backups.js';
import { alertsCard, bindAlerts } from '/alerts.js';
import { shareRows } from '/shares.js';

// ---------------- sign in another device (the signed-in side, in Settings) ----------------
function deviceLoginCard() {
  return `<div class="card stack u-mb16" id="device-login-card">
    <h2 class="u-h2">Sign in another device</h2>
    <label class="check"><input type="checkbox" name="device-login"> Allow sign-in with a code</label>
    <div class="hint">When this is on, the sign-in page offers <b>Sign in with a code</b>. Enter the code it shows here, check which device asks, and approve it. Codes last 5 minutes and work once. Only approve a device you're holding yourself.</div>
    <form class="btn-row u-nowrap-flex" id="device-code-form">
      <input name="code" placeholder="ABCD-EFGH" maxlength="9" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Code from the other device">
      <button class="btn small primary">Look up</button>
    </form>
    <div id="device-request"></div>
  </div>`;
}

function bindDeviceLogin(v) {
  const card = $('#device-login-card', v);
  if (!card) return;
  const box = $('[name=device-login]', card);
  const form = $('#device-code-form', card);
  const sync = (on) => {
    box.checked = on;
    form.classList.toggle('hidden', !on);
  };
  api('GET', '/api/settings').then((st) => sync(!!st.deviceLogin)).catch(() => {});
  box.onchange = async () => {
    const r = await act(null, () => api('PUT', '/api/settings', { deviceLogin: box.checked }), box.checked ? 'Sign-in with a code is on' : 'Sign-in with a code is off');
    sync(r ? !!r.deviceLogin : !box.checked);
  };
  const out = $('#device-request', card);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const code = form.code.value.trim();
    const r = await act($('button', form), () => api('POST', '/api/device-login/lookup', { code }));
    if (!r) return;
    out.innerHTML = `<div class="info stack u-gap8">
      <div><b>${esc(r.device)}</b> at <span class="mono">${esc(r.ip)}</span> wants to sign in as you.</div>
      <div class="hint">Asked at ${esc(new Date(r.createdAt).toLocaleTimeString())}. Approve only if this is your device.</div>
      <div class="row u-gap8"><button class="btn small primary" data-decide="1">Approve</button><button class="btn small danger" data-decide="0">Deny</button></div></div>`;
    $$('[data-decide]', out).forEach((b) => (b.onclick = async () => {
      const yes = b.dataset.decide === '1';
      const d = await act(b, () => api('POST', '/api/device-login/approve', { code, approve: yes }), yes ? 'Device signed in' : 'Sign-in denied');
      if (d !== undefined) {
        out.textContent = '';
        form.code.value = '';
      }
    }));
  };
}

// ---------------- the page ----------------
/** The commands in the API's quick reference. */
function apiExamples() {
  const origin = location.origin;
  return [
    `export VMM=${origin} TOKEN=vmm_…`,
    '',
    '# list machines (with live status)',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/vms',
    '',
    '# ready-to-SSH Ubuntu with your GitHub keys',
    'KEYS=$(curl -s https://github.com/YOUR_GITHUB_USER.keys | jq -R . | jq -s .)',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \\`,
    `  -d "{\\"image\\":\\"ubuntu-24.04\\",\\"name\\":\\"ci-runner\\",\\"cloudInit\\":{\\"username\\":\\"dev\\",\\"sshKeys\\":$KEYS}}" \\`,
    '  $VMM/api/vms/quick',
    '',
    '# power: start | stop | kill | reset',
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/start',
    '',
    '# snapshots & clones',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"clean"}' $VMM/api/vms/<id>/snapshots`,
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/snapshots/clean/restore',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"copy"}' $VMM/api/vms/<id>/clone`,
    '',
    '# templates: lock a VM as a template, then stamp out linked clones',
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"on":true}' $VMM/api/vms/<id>/template`,
    `curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"name":"web2","linked":true}' $VMM/api/vms/<id>/deploy`,
    '',
    '# back up now (live if running), then list backups',
    'curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/backup',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/backups',
    '',
    '# host + per-VM CPU/RAM',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/stats',
    '# for Prometheus and Grafana; add ?format=json for Home Assistant',
    'curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/metrics',
  ].join('\n');
}

/** The API tokens: the list, and making one. */
function bindTokens() {
  const render = async () => {
    let list;
    try { list = await api('GET', '/api/tokens'); } catch (e) {
      if ($('#tok-rows')) $('#tok-rows').innerHTML = `<tr><td colspan="5" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (!$('#tok-rows')) return; // another page by now
    $('#tok-rows').innerHTML = list.map((t) => `<tr><td class="name">${esc(t.name)}</td><td class="mono u-nowrap">${esc(t.prefix)}…</td>
      <td class="hint">${new Date(t.createdAt).toLocaleDateString()}</td><td class="hint">${t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : 'never'}</td>
      <td class="u-right"><button class="btn small danger" data-revoke="${t.id}">Revoke</button></td></tr>`).join('')
      || '<tr><td colspan="5" class="hint">No tokens yet.</td></tr>';
    $$('[data-revoke]').forEach((b) => (b.onclick = async () => {
      if (!confirm('Revoke this token? Scripts using it will stop working.')) return;
      await act(b, () => api('DELETE', `/api/tokens/${b.dataset.revoke}`), 'Token revoked');
      render();
    }));
  };
  $('#tok-form').onsubmit = async (e) => {
    e.preventDefault();
    const t = await act($('button', e.target), () => api('POST', '/api/tokens', { name: e.target.name.value }));
    if (!t) return;
    e.target.reset();
    $('#new-token').innerHTML = `<div class="info stack u-gap8"><div><b>Copy your new token now.</b> It won't be shown again.</div>
      <div class="ssh-line"><code>${esc(t.token)}</code><button class="btn small" id="copy-tok">Copy</button></div></div>`;
    $('#copy-tok').onclick = (ev) => copyText(t.token, ev.target);
    render();
  };
  render();
}

/** The backup folder, and every backup there is. */
function bindBackups() {
  const loadAll = async () => {
    const data = await api('GET', '/api/backups').catch((e) => ({ error: e.message, backups: [] }));
    if (!$('#all-backups')) return;
    $('#all-backups').innerHTML = data.error ? `<div class="error">${esc(data.error)}</div>` : `<h3 class="u-h3">All backups</h3>${backupRows(data.backups, { showVm: true })}`;
    bindBackupRows($('#all-backups'), loadAll);
  };
  const loaded = api('GET', '/api/settings').then((st) => {
    $('[name=dir]').value = st.backupDir || '';
    $('[name=compress]').checked = st.compress;
    $('#bk-msg').textContent = `Schedules use the ${st.timezone} time zone (set TZ in .env to change it).`;
  });
  loaded.catch((e) => { if ($('#bk-msg')) $('#bk-msg').textContent = e.message; });
  saveAfter(loaded, $('#bk-form button.primary'));
  $('#bk-test').onclick = (e) => act(e.target, async () => {
    const r = await api('POST', '/api/settings/check-backup-dir', { dest: $('[name=dir]').value.trim() });
    $('#bk-msg').textContent = `✓ Writable${r.freeBytes != null ? `, ${fmtBytes(r.freeBytes)} free` : ''}`;
  });
  $('#bk-form').onsubmit = async (e) => {
    e.preventDefault();
    const r = await act($('button.primary', e.target), () => api('PUT', '/api/settings', { backupDir: $('[name=dir]').value.trim(), compress: $('[name=compress]').checked }), 'Backup settings saved');
    if (r) { $('[name=dir]').value = r.backupDir; loadAll(); }
  };
  loadAll();
}

/** Where machines and images are kept. */
function bindStorage() {
  let storage = null;
  const showStorage = (st) => {
    if (!$('#st-msg')) return; // another page by now
    storage = st;
    $('[name=vmsDir]').value = st.custom.vmsDir ? st.vmsDir : '';
    $('[name=isoDir]').value = st.custom.isoDir ? st.isoDir : '';
    $('[name=vmsDir]').placeholder = st.defaults.vmsDir;
    $('[name=isoDir]').placeholder = st.defaults.isoDir;
    const free = (k) => (st.freeBytes[k] != null ? `${fmtBytes(st.freeBytes[k])} free` : '');
    $('#st-msg').innerHTML = `Machines: <code>${esc(st.vmsDir)}</code> ${st.available.vmsDir ? free('vmsDir') : '<span class="error">not available</span>'} · Library: <code>${esc(st.isoDir)}</code> ${st.available.isoDir ? free('isoDir') : '<span class="error">not available</span>'}`;
    if (state.host) state.host.storage = st;
  };
  const loaded = api('GET', '/api/storage').then(showStorage);
  saveAfter(loaded, $('#st-form button.primary'));
  loaded.catch((e) => { if ($('#st-msg')) $('#st-msg').textContent = e.message; });

  $$('[data-test]').forEach((b) => (b.onclick = (e) => act(e.target, async () => {
    const p = $(`[name=${b.dataset.test}]`).value.trim();
    if (!p) throw new Error('Type a folder path first');
    const r = await api('POST', '/api/storage/check', { path: p });
    toast(`✓ ${r.path} is writable${r.freeBytes != null ? `, ${fmtBytes(r.freeBytes)} free` : ''}`, 'ok');
  })));
  $('#st-form').onsubmit = async (e) => {
    e.preventDefault();
    const vmsDir = $('[name=vmsDir]').value.trim() || null;
    const isoDir = $('[name=isoDir]').value.trim() || null;
    const body = { vmsDir };
    const isoChanged = storage && (isoDir || storage.defaults.isoDir) !== storage.isoDir;
    if (isoChanged) {
      body.isoDir = isoDir;
      body.moveIsos = $('[name=moveIsos]').checked;
    }
    const btn = $('button.primary', e.target);
    if (body.moveIsos) btn.textContent = 'Moving images…';
    const r = await act(btn, () => api('PUT', '/api/storage', body), 'Storage locations saved');
    btn.textContent = 'Save storage locations';
    if (r) showStorage(r);
  };
}

/** The links that let someone use one machine. */
function bindLinks() {
  const loadLinks = async () => {
    const list = await api('GET', '/api/shares').catch(() => []);
    if (!$('#links-rows')) return;
    $('#links-rows').replaceChildren(shareRows(list, { showVm: true, onChange: loadLinks }));
    $('#links-revoke-all').disabled = !list.length;
  };
  $('#links-revoke-all').onclick = async (e) => {
    if (!confirm('Turn off every share link? Anyone using one is disconnected right away.')) return;
    if (await act(e.target, () => api('POST', '/api/shares/revoke-all', {}), 'Links turned off') !== undefined) loadLinks();
  };
  loadLinks();
}

/** Recently deleted: put back or erase. */
function bindTrash() {
  const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const loadTrash = async () => {
    const t = await api('GET', '/api/trash').catch((e) => ({ error: e.message }));
    if (!$('#trash-sum')) return; // another page by now
    if (t.error) { $('#trash-sum').textContent = t.error; return; }
    $('#trash-sum').textContent = t.items.length
      ? `${t.items.length} deleted machine${t.items.length === 1 ? '' : 's'}, using ${fmtBytes(t.totalBytes)}. Each is erased ${t.days} days after it was deleted.`
      : `Nothing here. Deleted machines stay here for ${t.days} days so you can restore them.`;
    $('#trash-empty').disabled = !t.items.length;
    $('#trash-rows').innerHTML = t.items.map((i) => `<tr><td class="name">${esc(i.name || i.id)}${i.available ? '' : ' <span class="hint">(drive not connected)</span>'}</td>
      <td>${esc(when(i.deletedAt))}</td><td>${esc(when(i.purgeAt))}</td><td>${i.available ? fmtBytes(i.bytes) : '–'}</td>
      <td class="btn-row"><button class="btn small" data-restore="${esc(i.key)}" ${i.available ? '' : 'disabled'}>Restore</button><button class="btn small danger" data-purge="${esc(i.key)}" data-name="${esc(i.name || i.id)}">Delete permanently</button></td></tr>`).join('');
    $$('[data-restore]').forEach((b) => (b.onclick = async () => {
      const vm = await act(b, () => api('POST', `/api/trash/${b.dataset.restore}/restore`), 'Restored');
      if (vm?.movedPorts?.length) toast(`Another VM uses ${vm.movedPorts.map((p) => `port ${p.from}, so this one now has ${p.to}`).join('; ')}.`, 'ok');
      if (vm) loadTrash();
    }));
    $$('[data-purge]').forEach((b) => (b.onclick = async () => {
      if (!confirm(`Erase "${b.dataset.name}" and its disk now?\n\nThis can't be undone.`)) return;
      if (await act(b, () => api('DELETE', `/api/trash/${b.dataset.purge}`), 'Deleted permanently')) loadTrash();
    }));
  };
  $('#trash-empty').onclick = async (e) => {
    if (!confirm('Erase every machine in Recently deleted, with their disks?\n\nThis can\'t be undone.')) return;
    const r = await act(e.target, () => api('DELETE', '/api/trash'));
    if (r) toast(r.errors.length ? `Erased ${r.erased}; not erased: ${r.errors.join('; ')}` : `Erased ${plural(r.erased, 'machine')}`, r.errors.length ? 'err' : 'ok');
    loadTrash();
  };
  loadTrash();
}

export async function viewSettings() {
  const v = $('#view');
  v.innerHTML = `<div class="page-head"><div><h1>Settings &amp; API</h1><div class="sub">Automate StackMini from scripts, CI jobs, Home Assistant, or anything that speaks HTTP.</div></div></div>
    <div class="jump" role="navigation" aria-label="On this page"></div>
    <div class="card stack">
      <div class="u-between u-gap10 u-wrap">
        <h2 class="u-h2">API tokens</h2>
        <form id="tok-form" class="btn-row"><input name="name" placeholder="Token name, e.g. laptop-cli" class="u-w240"><button class="btn primary">Create token</button></form>
      </div>
      <div id="new-token"></div>
      <table><thead><tr><th>Name</th><th>Token</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody id="tok-rows"></tbody></table>
    </div>
    <div class="section"><h2>Alerts</h2>${alertsCard()}</div>
    <div class="section"><h2>Share links</h2>
      <div class="card stack">
        <div class="u-between u-gap10 u-wrap">
          <div class="hint">Links that let someone use one machine without your login. Make them on a machine's page.</div>
          <button class="btn danger small" id="links-revoke-all" disabled>Revoke all…</button>
        </div>
        <div id="links-rows"></div>
      </div>
    </div>
    <div class="section"><h2>Recently deleted</h2>
      <div class="card stack" id="trash-card">
        <div class="u-between u-gap10 u-wrap">
          <div class="hint" id="trash-sum">Loading…</div>
          <button class="btn danger small" id="trash-empty" disabled>Empty Recently deleted…</button>
        </div>
        <table><thead><tr><th>Machine</th><th>Deleted</th><th>Erased on</th><th>Size</th><th></th></tr></thead><tbody id="trash-rows"></tbody></table>
      </div>
    </div>
    <div class="section"><h2>Storage locations</h2>
      <div class="card stack">
        <form id="st-form" class="stack">
          <label>Default folder for new machines
            <div class="btn-row u-nowrap-flex"><input name="vmsDir" placeholder="/Volumes/External/VMs" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-title="Default folder for new machines"><button type="button" class="btn" data-test="vmsDir">Test</button></div>
            <span class="hint">New, cloned, imported and restored machines go here unless you pick another folder for them. Existing machines stay where they are; use <b>Move…</b> on a machine's page to move one.</span></label>
          <label>Image library folder (ISO downloads, uploads, exported appliances)
            <div class="btn-row u-nowrap-flex"><input name="isoDir" placeholder="/Volumes/External/ISOs" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-title="Image library folder (ISO downloads)"><button type="button" class="btn" data-test="isoDir">Test</button></div></label>
          <label class="check"><input type="checkbox" name="moveIsos" checked> Move the files already in the library to the new folder</label>
          <div class="hint">Paths are on the Mac that runs your VMs. Leave a field empty to go back to the default in the data folder. A folder that doesn't exist yet is created.</div>
          <div class="btn-row"><button class="btn primary">Save storage locations</button><span class="hint" id="st-msg"></span></div>
        </form>
      </div>
    </div>
    <div class="section"><h2>Backups</h2>
      <div class="card stack">
        <form id="bk-form" class="stack">
          <label>Backup folder on the host (an external drive like <code>/Volumes/Backup/VMs</code> or a mounted network share)
            <div class="btn-row u-nowrap-flex"><input name="dir" placeholder="/Volumes/Backup/VMs" data-browse="dir" data-browse-title="Backup folder"><button type="button" class="btn" id="bk-test">Test</button><button class="btn primary">Save</button></div></label>
          <label class="check"><input type="checkbox" name="compress"> Compress backups (smaller, slower)</label>
          <div class="hint" id="bk-msg"></div>
        </form>
        <div id="all-backups"></div>
      </div>
    </div>
    <div class="section"><h2>REST API quick reference</h2>
      <div class="card stack">
        <div class="hint">Send <code>Authorization: Bearer &lt;token&gt;</code>. Request bodies are JSON.</div>
        <pre class="log">${esc(apiExamples())}</pre>
        <div class="hint">All endpoints: <code>GET/POST /api/vms</code>, <code>POST /api/vms/quick</code>, <code>GET/PATCH/DELETE /api/vms/:id</code>, <code>POST /api/vms/:id/{start,stop,kill,reset,clone}</code>, <code>POST /api/vms/:id/{template,deploy,backup}</code>, <code>GET/DELETE /api/backups</code>, <code>POST /api/backups/restore</code>, <code>GET/PUT /api/settings</code>, <code>GET/POST /api/vms/:id/snapshots</code>, <code>POST /api/vms/:id/snapshots/:name/restore</code>, <code>DELETE /api/vms/:id/snapshots/:name</code>, <code>GET /api/vms/:id/{log,screenshot}</code>, <code>GET /api/isos</code>, <code>POST /api/isos/download</code>, <code>PUT /api/isos/upload?name=</code>, <code>GET /api/host</code>, <code>GET /api/stats</code>, <code>GET /api/catalog</code>.</div>
      </div>
    </div>`;
  bindTokens();
  bindAlerts(v);
  bindLinks();
  bindTrash();
  bindStorage();
  bindBackups();
  const first = $('.card', v);
  if (first) {
    first.insertAdjacentHTML('beforebegin', deviceLoginCard());
    bindDeviceLogin(v);
  }
  jumpBar($('.jump', v), v);
}
