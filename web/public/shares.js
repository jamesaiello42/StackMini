// Share links: the list and the form, on a VM's page and in Settings.
import { $, $$, esc, api, toast, act, modal } from '/common.js';
import { qrSvg } from '/qr.js';

// ---------------- share links: let someone use one machine for a limited time ----------------
const SHARE_PERMS = { view: 'View only', use: 'Use the console', power: 'Console + start, shut down, restart' };
function timeLeft(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (ms <= 0) return 'ended';
  const m = Math.ceil(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d} d ${h % 24} h` : h ? `${h} h ${m % 60} min` : `${m} min`;
}
export function shareRows(list, { showVm = false, onChange }) {
  const box = document.createElement('div');
  box.innerHTML = list.length ? `<table><thead><tr>${showVm ? '<th>Machine</th>' : ''}<th>Link</th><th>Allows</th><th>Time left</th><th>Opens</th><th></th></tr></thead><tbody>${list.map((s) => `<tr>
    ${showVm ? `<td class="name">${esc(s.vmName || s.vmId)}</td>` : ''}<td class="name">${esc(s.label || 'Unnamed link')}${s.live ? ` <span class="tag accent">${s.live} connected</span>` : ''}</td>
    <td class="hint">${esc(SHARE_PERMS[s.perm] || s.perm)}${s.files ? ' + files' : ''}</td><td class="hint">${timeLeft(s.expiresAt)}</td>
    <td class="hint">${s.opens}${s.maxOpens ? ` of ${s.maxOpens}` : ''}</td>
    <td class="u-right"><button class="btn small danger" data-share-revoke="${esc(s.id)}">Revoke</button></td></tr>`).join('')}</tbody></table>`
    : '<div class="hint">No active links.</div>';
  $$('[data-share-revoke]', box).forEach((b) => (b.onclick = async () => {
    if (!confirm('Turn this link off? Anyone using it is disconnected right away.')) return;
    if (await act(b, () => api('DELETE', `/api/shares/${b.dataset.shareRevoke}`), 'Link turned off') !== undefined) onChange();
  }));
  return box;
}
export function drawShareLinks(box, vm) {
  if (!box) return;
  box.innerHTML = `<div class="u-between u-gap10 u-wrap">
      <div><h2 class="u-h2">Share links</h2><div class="hint">Let someone use this machine's screen from a link, without your login, until the time runs out.</div></div>
      <div class="btn-row"><button class="btn small" id="share-new">Share…</button><button class="btn small danger" id="share-revoke-all">Revoke all</button></div></div>
    <div id="share-rows"></div>`;
  const load = async () => {
    const list = await api('GET', `/api/shares?vm=${encodeURIComponent(vm.id)}`).catch(() => []);
    if (!box.isConnected) return;
    $('#share-rows', box).replaceChildren(shareRows(list, { onChange: load }));
    $('#share-revoke-all', box).disabled = !list.length;
  };
  $('#share-revoke-all', box).onclick = async (e) => {
    if (!confirm(`Turn off every link to "${vm.name}"? Anyone using one is disconnected right away.`)) return;
    if (await act(e.target, () => api('POST', '/api/shares/revoke-all', { vmId: vm.id }), 'Links turned off') !== undefined) load();
  };
  $('#share-new', box).onclick = () => {
    const m = modal(`Share ${vm.name}`, `<form class="stack" id="share-form">
        <label>Works for<select name="minutes">
          <option value="30">30 minutes</option><option value="60" selected>1 hour</option><option value="240">4 hours</option>
          <option value="1440">1 day</option><option value="custom">Custom…</option></select></label>
        <label class="hidden" id="share-custom">Minutes<input name="customMinutes" type="number" min="1" max="43200" value="90"></label>
        <label>The person can<select name="perm">
          <option value="view">${SHARE_PERMS.view}</option><option value="use" selected>${SHARE_PERMS.use}</option><option value="power">${SHARE_PERMS.power}</option></select></label>
        <label class="check" id="share-files-row"><input type="checkbox" name="files"> Allow file transfer <span class="hint">(copy files into and out of the machine)</span></label>
        <label>Max opens <span class="hint">(optional; each new browser that opens the link counts)</span><input name="maxOpens" type="number" min="1" max="1000" placeholder="No limit"></label>
        <label>Label <span class="hint">(optional, e.g. who it's for)</span><input name="label" maxlength="60" autocomplete="off"></label>
        <div class="hint">The link only works where this StackMini page can be reached: on your own network, or from outside through HTTPS or Tailscale. Anyone with the link can use it until it ends, so send it privately.</div>
        <div id="share-made"></div>
      </form>`, '<button class="btn ghost" data-close>Close</button><button class="btn primary" id="share-go">Create link</button>');
    const f = $('#share-form', m.root);
    f.minutes.onchange = () => $('#share-custom', m.root).classList.toggle('hidden', f.minutes.value !== 'custom');
    // file copy needs the guest agent (QEMU) and a link that can use the console
    const filesOk = () => vm.engine !== 'tart' && f.perm.value !== 'view';
    const syncFiles = () => { f.files.disabled = !filesOk(); if (!filesOk()) f.files.checked = false; };
    $('#share-files-row', m.root).classList.toggle('hidden', vm.engine === 'tart');
    f.perm.onchange = syncFiles;
    syncFiles();
    $('#share-go', m.root).onclick = async (e) => {
      const minutes = f.minutes.value === 'custom' ? Number(f.customMinutes.value) : Number(f.minutes.value);
      const made = await act(e.target, () => api('POST', `/api/vms/${vm.id}/shares`, {
        minutes, perm: f.perm.value, maxOpens: f.maxOpens.value || null, label: f.label.value, files: f.files.checked }));
      if (!made) return;
      const url = `${location.origin}${made.path}`;
      // browsers add http:// themselves, but not https:// with a port
      const typed = `${location.protocol === 'https:' && location.port ? location.origin : location.host}${made.shortPath}`;
      let qr = '';
      try { qr = qrSvg(url); } catch { /* too long for a QR code */ }
      $('#share-made', m.root).innerHTML = `<div class="share-made">
        <div>Type this in a browser <span class="hint">(shown only now)</span><div class="mono share-typed" id="share-typed">${esc(typed)}</div></div>
        <label>Or send this link <span class="hint">(shown only now)</span><div class="btn-row u-nowrap-flex"><input readonly class="mono" value="${esc(url)}"><button type="button" class="btn" id="share-copy">Copy</button></div></label>
        ${qr ? `<div class="share-qr">${qr}</div>` : ''}
        <div class="hint">Ends ${esc(new Date(made.expiresAt).toLocaleString())}.${/^(localhost|127\.)/.test(location.hostname) ? ' This address only works on this Mac: open StackMini by its network address to share it.' : ''}</div></div>`;
      $('#share-copy', m.root).onclick = async () => {
        const input = $('#share-made input', m.root);
        try { await navigator.clipboard.writeText(url); } catch { input.select(); document.execCommand('copy'); }
        toast('Link copied', 'ok');
      };
      e.target.classList.add('hidden');
      load();
    };
  };
  load();
}
