// The "Import appliance" dialog (.ova from VirtualBox or VMware).
import { $, $$, esc, fmtBytes, OS_LABEL, ARCH_LABEL, state, api, toast, act, modal } from '/common.js';
import { locationField } from '/folder-picker.js';

// ---------------- import an appliance (.ova from VirtualBox, VMware, StackMini) ----------------
export async function importApplianceModal(preset = '') {
  const lib = await api('GET', '/api/isos').catch(() => ({ isos: [] }));
  const ovas = lib.isos.filter((i) => i.kind === 'appliance');
  const m = modal('Import appliance', `<div class="stack">
      <div class="hint">Bring in a VM exported from VirtualBox (File → Export Appliance), VMware (File → Export to OVF, as .ova) or StackMini.
        Put the <code>.ova</code> file in the <a href="#/isos" data-close-link>image library</a> first: upload it or download it from a URL.</div>
      ${ovas.length ? `<label>Appliance<select name="ova">${ovas.map((o) => `<option value="${esc(o.name)}" ${o.name === preset ? 'selected' : ''}>${esc(o.name)} (${fmtBytes(o.size)})</option>`).join('')}</select></label>
      <div id="ova-info" class="hint">Reading…</div>
      <label>Name<input name="vmName" maxlength="64"></label>
      <div class="grid2"><label>vCPUs<input type="number" name="cpus" min="1" max="${state.host?.cpus || 64}"></label>
        <label>Memory (GB)<input type="number" name="memoryGB" min="0.5" step="0.5"></label></div>
      ${locationField()}` : '<div class="warn">No .ova files in the image library yet.</div>'}
      <div class="error" id="ova-error"></div></div>`,
    `<label class="check u-mr-auto"><input type="checkbox" id="ova-start"> Start after importing</label>
     <button class="btn" data-close>Cancel</button><button class="btn primary" id="ova-go" ${ovas.length ? '' : 'disabled'}>Import</button>`);
  $$('[data-close-link]', m.root).forEach((a) => a.addEventListener('click', () => m.close()));
  if (!ovas.length) return;
  const sel = $('[name=ova]', m.root);
  const load = async () => {
    const name = sel.value;
    $('#ova-info', m.root).textContent = 'Reading…';
    try {
      const i = await api('GET', `/api/appliances/inspect?name=${encodeURIComponent(name)}`);
      if (sel.value !== name) return; // another one was picked meanwhile
      $('[name=vmName]', m.root).value = i.name;
      $('[name=cpus]', m.root).value = i.cpus;
      $('[name=memoryGB]', m.root).value = Math.max(0.5, Math.round((i.memoryMB / 1024) * 2) / 2);
      const native = (state.host?.accel?.[i.arch] || 'tcg') !== 'tcg';
      $('#ova-info', m.root).innerHTML = `${OS_LABEL[i.os] || 'Other'} · ${ARCH_LABEL[i.arch]} · ${i.firmware === 'uefi' ? 'UEFI' : 'BIOS'} · ${i.disks.map((d) => `${d.sizeGB} GB disk`).join(', ')}
        ${native ? '' : `<div class="warn u-mt6">This is an ${ARCH_LABEL[i.arch]} VM. Your Mac runs it with emulation, which is much slower than native.</div>`}`;
    } catch (e) {
      if (sel.value === name) $('#ova-info', m.root).innerHTML = `<span class="error">${esc(e.message)}</span>`;
    }
  };
  sel.onchange = load;
  load();
  $('#ova-go', m.root).onclick = async (e) => {
    const v = (n) => $(`[name=${n}]`, m.root).value.trim();
    const r = await act(e.target, () => api('POST', '/api/appliances/import', {
      name: sel.value, vmName: v('vmName') || undefined, cpus: parseInt(v('cpus'), 10) || undefined,
      memoryMB: Math.round(parseFloat(v('memoryGB')) * 1024) || undefined, location: v('location') || undefined, start: $('#ova-start', m.root).checked,
    }));
    if (!r) return;
    m.close();
    toast(`Importing ${r.name}…`, 'ok');
    location.hash = `#/vm/${r.id}`;
  };
}
