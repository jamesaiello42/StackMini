// The 📁 Browse dialog for folders and files on the Mac, and the buttons that open it.
import { esc, fmtBytes, state, api } from '/common.js';

// ---------------- 📁 folder / file picker (browses the host through the runner) ----------------
/**
 * Pick a folder (mode 'dir') or file (mode 'file') on the host. Resolves with the path, or null.
 * extra: { label, value } adds a button that resolves with `value` (e.g. "Default folder").
 */
export function pickPath({ start = '', mode = 'dir', ext = '', title = '', extra = null } = {}) {
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'modal-backdrop picker-backdrop';
    root.innerHTML = `<div class="modal picker" role="dialog" aria-label="${esc(title || (mode === 'file' ? 'Choose a file' : 'Choose a folder'))}">
      <div class="modal-head"><h2>${esc(title || (mode === 'file' ? 'Choose a file' : 'Choose a folder'))}</h2><button class="btn ghost small" data-pk="cancel">✕</button></div>
      <div class="modal-body stack u-gap10">
        <div class="btn-row u-nowrap-flex"><button class="btn small" data-pk="up" title="Up one folder">⬆</button>
          <input class="mono pk-path" autocomplete="off" spellcheck="false" aria-label="Path"><button class="btn small" data-pk="go">Go</button></div>
        <div class="picker-main"><div class="picker-roots"></div><div class="picker-list" tabindex="0"></div></div>
        <div class="error pk-err"></div>
      </div>
      <div class="modal-foot u-wrap">
        <button class="btn small" data-pk="mkdir">New folder</button>
        <label class="check u-mr-auto"><input type="checkbox" class="pk-hidden"> Show hidden</label>
        ${extra ? `<button class="btn" data-pk="extra">${esc(extra.label)}</button>` : ''}
        <button class="btn ghost" data-pk="cancel">Cancel</button>
        <button class="btn primary" data-pk="ok">${mode === 'file' ? 'Choose file' : 'Choose this folder'}</button>
      </div></div>`;
    document.body.append(root);
    const q = (sel) => root.querySelector(sel);
    let cur = null;
    let chosenFile = null;
    const done = (v) => { root.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', onKey, true);
    const okBtn = q('[data-pk=ok]');
    const syncOk = () => { okBtn.disabled = mode === 'file' ? !chosenFile : !cur; };
    const load = async (p) => {
      q('.pk-err').textContent = '';
      const params = new URLSearchParams({ path: p || '', files: mode === 'file' ? '1' : '0', hidden: q('.pk-hidden').checked ? '1' : '0', ...(ext ? { ext } : {}) });
      let r;
      try { r = await api('GET', `/api/fs/list?${params}`); } catch (e) { q('.pk-err').textContent = e.message; return; }
      cur = r;
      chosenFile = null;
      q('.pk-path').value = r.path;
      q('[data-pk=up]').disabled = !r.parent;
      q('[data-pk=mkdir]').disabled = !r.writable;
      q('.picker-roots').innerHTML = r.roots.map((x) => `<button type="button" class="pk-root ${r.path === x.path || r.path.startsWith(x.path + '/') && x.path !== '/' ? 'on' : ''}" data-path="${esc(x.path)}" title="${esc(x.path)}">${x.drive ? '💽' : x.path === '/' ? '🖥' : '🏠'} ${esc(x.name)}</button>`).join('');
      const rows = r.dirs.map((d) => `<button type="button" class="pk-row" data-dir="${esc(d)}">📁 ${esc(d)}</button>`)
        .concat((r.files || []).map((f) => `<button type="button" class="pk-row pk-file" data-file="${esc(f.name)}">📄 ${esc(f.name)}<span class="hint">${f.size != null ? fmtBytes(f.size) : ''}</span></button>`));
      q('.picker-list').innerHTML = (r.missing ? `<div class="hint u-p10">${esc(r.missing)} doesn't exist yet. ${mode === 'dir' ? 'Choosing it creates it when it\u2019s used, or make it with New folder.' : ''}</div>` : '')
        + (rows.join('') || `<div class="hint u-p10">${mode === 'file' ? 'No folders or matching files here.' : 'No folders inside this one.'}</div>`)
        + (r.truncated ? '<div class="hint u-p10">Only the first 2000 entries are shown.</div>' : '');
      syncOk();
    };
    q('.picker-roots').addEventListener('click', (e) => { const b = e.target.closest('[data-path]'); if (b) load(b.dataset.path); });
    q('.picker-list').addEventListener('click', (e) => {
      const d = e.target.closest('[data-dir]');
      if (d) return load(`${cur.path.replace(/\/$/, '')}/${d.dataset.dir}`);
      const f = e.target.closest('[data-file]');
      if (f) {
        root.querySelectorAll('.pk-file.on').forEach((x) => x.classList.remove('on'));
        f.classList.add('on');
        chosenFile = `${cur.path.replace(/\/$/, '')}/${f.dataset.file}`;
        syncOk();
      }
    });
    q('.picker-list').addEventListener('dblclick', (e) => { if (e.target.closest('[data-file]') && chosenFile) done(chosenFile); });
    root.querySelectorAll('[data-pk=cancel]').forEach((b) => b.addEventListener('click', () => done(null)));
    root.addEventListener('mousedown', (e) => { if (e.target === root) done(null); });
    q('[data-pk=up]').addEventListener('click', () => cur?.parent && load(cur.parent));
    q('[data-pk=go]').addEventListener('click', () => load(q('.pk-path').value));
    q('.pk-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); load(q('.pk-path').value); } });
    q('.pk-hidden').addEventListener('change', () => load(cur?.path || start));
    if (extra) q('[data-pk=extra]').addEventListener('click', () => done(extra.value));
    q('[data-pk=mkdir]').addEventListener('click', async () => {
      if (!cur) return;
      const name = prompt(`New folder in ${cur.path}:`, 'New Folder');
      if (!name) return;
      try {
        const r = await api('POST', '/api/fs/mkdir', { parent: cur.path, name });
        await load(r.path);
      } catch (e) { q('.pk-err').textContent = e.message; }
    });
    okBtn.addEventListener('click', async () => {
      // a path typed without Go: that's the folder meant, not the one still listed
      const typed = q('.pk-path').value.trim();
      if (mode === 'dir' && typed && typed !== cur?.path) {
        await load(typed);
        if (q('.pk-err').textContent) return;
      }
      done(mode === 'file' ? chosenFile : cur?.missing || cur?.path);
    });
    load(start);
  });
}

// Every <input data-browse="dir|file"> gets a 📁 button next to it that opens the picker.
function enhanceBrowseInputs(scope = document) {
  scope.querySelectorAll('input[data-browse]:not([data-browse-ready])').forEach((input) => {
    input.dataset.browseReady = '1';
    const wrap = document.createElement('span');
    wrap.className = 'browse-wrap';
    input.replaceWith(wrap);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn browse-btn';
    btn.title = input.dataset.browse === 'file' ? 'Choose a file on the Mac' : 'Choose a folder on the Mac';
    btn.textContent = '📁 Browse';
    btn.disabled = input.disabled;
    wrap.append(input, btn);
    btn.addEventListener('click', async () => {
      const v = await pickPath({ start: input.value.trim() || input.dataset.browseStart || '', mode: input.dataset.browse, ext: input.dataset.browseExt || '', title: input.dataset.browseTitle || '' });
      if (v == null) return;
      input.value = v;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.focus();
    });
  });
}
new MutationObserver(() => enhanceBrowseInputs()).observe(document.documentElement, { childList: true, subtree: true });

/** Optional folder for a new VM's files. */
export function locationField() {
  const def = state.host?.storage?.vmsDir || '';
  return `<label>Store in folder (optional)<input name="location" placeholder="${esc(def || '/Volumes/External/VMs')}" autocomplete="off" spellcheck="false" data-browse="dir" data-browse-start="${esc(def)}" data-browse-title="Store the VM in this folder">
    <span class="hint">Leave empty to use the default VM folder${def ? ` (<code>${esc(def)}</code>)` : ''}. Set the default in Settings. A folder on an external drive works too.</span></label>`;
}
