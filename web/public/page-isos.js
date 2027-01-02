// The Image library page.
import { $, $$, esc, fillBars, fmtBytes, ARCH_LABEL, state, api, toast, act, showLogin, poll } from '/common.js';
import { importApplianceModal } from '/import-appliance.js';

// ---------------- ISO library ----------------
export async function viewIsos() {
  const v = $('#view');
  const arch = state.host?.hostArch;
  v.innerHTML = `
    <div class="page-head">
      <div><h1>Image library</h1><div class="sub">Installer ISOs, cloud images, disk images and appliances (.ova) shared by all machines. Stored in <code id="lib-dir">…</code> (<a href="#/settings">change</a>).</div></div>
      <div class="btn-row">
        <label class="btn u-row u-text">Upload file<input type="file" id="upload" accept=".iso,.img,.qcow2,.vmdk,.vdi,.vhdx,.raw,.ova" hidden></label>
      </div>
    </div>
    <div class="card hidden u-mb16" id="upload-box"></div>
    <div class="card"><table><thead><tr><th>Name</th><th>Size</th><th>Used by</th><th></th></tr></thead><tbody id="iso-rows"></tbody></table></div>
    <div class="section"><h2>Download from a URL</h2>
      <form class="card url-form" id="url-form">
        <label>ISO, disk image or .ova URL<input name="url" type="url" placeholder="https://…/installer.iso" required></label>
        <label>Save as (optional)<input name="filename" placeholder="name.iso"></label>
        <button class="btn primary" type="submit">Download</button>
      </form>
    </div>
    <div class="section"><h2>Popular images ${arch ? `<span class="tag">your Mac: ${ARCH_LABEL[arch] || arch}</span>` : ''}</h2>
      <div class="catalog" id="catalog"></div>
      <details id="other-arch" class="u-mt16"><summary>For another kind of processor (emulated, slow)</summary>
        <div class="catalog" id="catalog-other"></div></details>
    </div>`;

  const items = [...state.catalog.catalog].sort((a, b) => (b.arch === arch || b.arch === 'any') - (a.arch === arch || a.arch === 'any'));
  const emulated = (c) => arch && c.arch !== 'any' && c.arch !== arch;
  const card = (c) => `
    <div class="card cat-item">
      <div class="row"><b>${esc(c.name)}</b><span class="tag">${c.arch === 'any' ? 'any' : ARCH_LABEL[c.arch]}${emulated(c) ? ' · emulated' : ''}</span></div>
      ${c.note ? `<div class="hint">${esc(c.note)}</div>` : ''}
      <div>${c.manual ? `<a class="btn small" href="${esc(c.page)}" target="_blank" rel="noopener">Open Microsoft download page ↗</a>`
        : `<button class="btn small" data-cat="${c.id}">Download latest</button>`}</div>
    </div>`;
  $('#catalog').innerHTML = items.filter((c) => !emulated(c)).map(card).join('');
  $('#catalog-other').innerHTML = items.filter(emulated).map(card).join('');
  $('#other-arch').classList.toggle('hidden', !items.some(emulated));
  $$('[data-cat]').forEach((b) => (b.onclick = () => act(b, () => api('POST', '/api/isos/download', { catalogId: b.dataset.cat }).then(render), 'Download started')));

  $('#url-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const r = await act($('button', e.target), () => api('POST', '/api/isos/download', { url: f.get('url'), filename: f.get('filename') || undefined }), 'Download started');
    if (r) { e.target.reset(); render(); }
  };

  $('#upload').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const box = $('#upload-box');
    box.classList.remove('hidden');
    box.innerHTML = `<div class="stack"><div><b>Uploading ${esc(file.name)}</b> <span class="hint" id="up-pct"></span></div><div class="progress"><div id="up-bar" data-pct="0"></div></div></div>`;
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/isos/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('x-vmm', '1');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable || !$('#up-bar')) return;
      $('#up-bar').dataset.pct = (ev.loaded / ev.total) * 100; fillBars();
      $('#up-pct').textContent = `${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}`;
    };
    xhr.onload = () => {
      box.classList.add('hidden');
      if (xhr.status === 200) toast(`Uploaded ${file.name}`, 'ok');
      else if (xhr.status === 401) showLogin();
      else {
        let why = '';
        try { why = JSON.parse(xhr.responseText).error; } catch { /* something in between answered, such as a proxy */ }
        toast(why || 'Upload failed', 'err');
      }
      render();
    };
    xhr.onerror = () => { box.classList.add('hidden'); toast('Upload failed', 'err'); };
    xhr.send(file);
  };

  let drawn = '';
  const render = async () => {
    const data = await api('GET', '/api/isos').catch((e) => ({ error: e.message }));
    if (!$('#iso-rows')) return;
    if (data.error) { // an empty box would look as if the images are gone; a list that is there stays
      if (!drawn) $('#iso-rows').innerHTML = `<tr><td colspan="4" class="error">${esc(data.error)}</td></tr>`;
      return;
    }
    state.isos = data.isos;
    $('#lib-dir').textContent = data.dir || 'isos/';
    const dl = data.downloads.filter((d) => d.state === 'downloading' || d.state === 'error');
    const rows = dl.map((d) => {
      const pct = d.total ? (d.received / d.total) * 100 : 0;
      return `<tr><td class="mono">${esc(d.name)}</td><td colspan="2">${d.state === 'error'
        ? `<span class="error">Failed: ${esc(d.error)}</span>`
        : `<div class="progress"><div data-pct="${pct}"></div></div><div class="hint u-mt4">${fmtBytes(d.received)}${d.total ? ` of ${fmtBytes(d.total)}` : ''}</div>`}</td>
        <td class="u-right">${d.state === 'downloading' ? `<button class="btn small" data-cancel="${d.id}">Cancel</button>` : ''}</td></tr>`;
    }).concat(data.isos.map((i) => `<tr><td class="mono">${esc(i.name)} ${i.kind === 'disk' ? '<span class="tag">disk image</span>' : i.kind === 'appliance' ? '<span class="tag accent">appliance</span>' : ''}</td><td>${fmtBytes(i.size)}</td>
      <td>${i.usedBy.length ? esc(i.usedBy.join(', ')) : '<span class="hint">—</span>'}</td>
      <td class="u-right u-nowrap">${i.kind === 'appliance' ? `<button class="btn small primary" data-import="${esc(i.name)}">Import…</button> ` : ''}<a class="btn small" href="/api/isos/${encodeURIComponent(i.name)}/download" download title="Download to this computer">⬇</a>
        <button class="btn small danger" data-del="${esc(i.name)}" ${i.usedBy.length ? 'disabled title="Detach it from its machines first"' : ''}>Delete</button></td></tr>`));
    const html = (data.available === false ? `<tr><td colspan="4"><div class="warn">The library folder <code>${esc(data.dir)}</code> isn't available. Connect its drive, or change the folder in Settings.</div></td></tr>` : '')
      + (rows.join('') || '<tr><td colspan="4" class="hint">No images yet. Download one below or upload your own.</td></tr>')
      + (data.badNames?.length ? `<tr><td colspan="4"><div class="warn">Rename these files in the folder to use them. Names can have letters without accents, numbers and . _ - but no spaces: ${data.badNames.map((n) => `<code>${esc(n)}</code>`).join(', ')}</div></td></tr>` : '');
    if (html === drawn && $('#iso-rows').firstChild) return; // replacing the same rows would swallow a tap at that moment
    drawn = html;
    $('#iso-rows').innerHTML = html;
    $$('[data-import]').forEach((b) => (b.onclick = () => importApplianceModal(b.dataset.import)));
    $$('[data-cancel]').forEach((b) => (b.onclick = () => act(b, () => api('DELETE', `/api/isos/downloads/${b.dataset.cancel}`).then(render))));
    $$('[data-del]').forEach((b) => (b.onclick = () => {
      if (confirm(`Delete ${b.dataset.del}?`)) act(b, () => api('DELETE', `/api/isos/${encodeURIComponent(b.dataset.del)}`).then(render), 'Deleted');
    }));
  };
  await render();
  poll(render, 1500);
}
