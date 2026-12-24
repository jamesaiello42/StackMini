// The Settings form on a VM's page.
import { $, esc, api, act, opt } from '/common.js';
import { hardwareFields, readHardware, WIN_VERSIONS } from '/vm-hardware.js';

export const settingsForm = (vm) => `
      <form class="card stack" id="settings">
        <h2 class="u-h2">Settings</h2>
        <label>Name<input name="name" value="${esc(vm.name)}" maxlength="64"></label>
        ${vm.os === 'windows' && vm.arch === 'x86_64' ? `<label>Windows version<select name="winVersion">${opt(...WIN_VERSIONS, vm.winVersion || '11')}</select>
          <span class="hint">Windows 7 and older get older PC hardware that they have drivers for (an IDE disk, for example).</span></label>` : ''}
        ${hardwareFields(vm, { isNew: false })}
        <label class="check"><input type="checkbox" name="autostart" ${vm.autostart ? 'checked' : ''}> Start automatically when the Mac boots</label>
        ${vm.engine === 'qemu' && !vm.template ? `<label class="check"><input type="checkbox" name="restartOnCrash" ${vm.restartOnCrash ? 'checked' : ''}> Start again by itself if it crashes</label>` : ''}
        ${vm.template ? '' : `<div class="grid2"><label>Start order<input type="number" name="startOrder" min="1" max="99" value="${vm.order?.n || ''}" placeholder="None"></label>
          <label>Then wait (seconds)<input type="number" name="startWait" min="0" max="600" value="${vm.order?.wait || 0}"></label></div>
        <div class="hint">When several machines start together, with the Mac or as a tag, 1 goes first and those without a number go last. They shut down the other way round, each after the one before is off.</div>`}
        <label>Notes<textarea name="notes" rows="3" maxlength="10000" placeholder="Password hints, IPs, what this VM is for…">${esc(vm.notes || '')}</textarea></label>
        <label>Tags<input name="tags" value="${esc((vm.tags || []).join(', '))}" placeholder="e.g. dev, games, test" autocomplete="off">
          <span class="hint">Separate with commas. Click a tag on the Machines page to show only those VMs.</span></label>
        <div class="hint">Hardware changes apply the next time the VM starts and require it to be stopped. Disks can grow but not shrink (grow the partition inside the guest afterwards).</div>
        <div class="btn-row save-row"><button class="btn primary" type="submit">Save changes</button><button class="btn" type="button" id="discard">Discard</button><span class="hint">Not saved yet</span></div>
      </form>`;

/** redraw: draws the VM's page again */
export function bindSettings(page, redraw) {
  const { id } = page;
  $('#settings').onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: $('[name=name]', e.target).value.trim(), notes: $('[name=notes]', e.target).value, autostart: $('[name=autostart]', e.target).checked,
      ...($('[name=restartOnCrash]', e.target) ? { restartOnCrash: $('[name=restartOnCrash]', e.target).checked } : {}),
      ...($('[name=startOrder]', e.target) ? { order: $('[name=startOrder]', e.target).value ? { n: Number($('[name=startOrder]', e.target).value), wait: Number($('[name=startWait]', e.target).value) } : null } : {}),
      tags: $('[name=tags]', e.target).value.split(',').map((t) => t.trim()).filter(Boolean), ...readHardware(e.target) };
    // only when it was changed: older VMs have none saved, and it counts as new hardware
    const ver = $('[name=winVersion]', e.target)?.value;
    if (ver && ver !== (page.vm.winVersion || '11')) body.winVersion = ver;
    delete body.arch;
    const r = await act($('button[type=submit]', e.target), () => api('PATCH', `/api/vms/${id}`, body), 'Saved');
    if (r) { page.vm = r; page.saved(); page.drawHead(); }
  };
  $('#discard').onclick = redraw;
}
