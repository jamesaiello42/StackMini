// A VM's own page: its top, its notes and log, and the order of the cards. The cards are in vm-*.js.
import {
  $, $$, esc, OS_LABEL, OS_ICON, ARCH_LABEL, state, copyText, REFRESH_TIMEOUT, api, act, poll,
} from '/common.js';
import { usageCard, bindUsage, CPU, DISK, NET, ram, drawSpace } from '/usage.js';
import { powerCard, bindPower, drawPowerLast, drawTimer } from '/power.js';
import { drawShareLinks } from '/shares.js';
import { bindAutoSnap, drawAutoSnapLast } from '/auto-snap.js';
import { healthCard, bindHealth, drawHealthNow } from '/health.js';
import { activityCard, drawActivity } from '/activity.js';
import { jumpBar, trackChanges } from '/jump.js';
import {
  addressUnseenHint, noAddressHint, diskErrorHint, sshCommand, checkRunner, statusOf, vmActions, bindVmActions,
} from '/vm-info.js';
import { setupNetworkToggle, setupPortForwards, mergePortForwards, setupNics } from '/vm-hardware.js';
import { drawWebLinks } from '/links.js';
import { appsCard, drawApps } from '/apps-card.js';
import { containersCard, drawContainers } from '/containers.js';
import { updatesCard, drawUpdates } from '/updates.js';
import { deployModal } from '/new-vm.js';
import { sharesCard, usbCard, rdpCard, bindVmCards, drawVmCards } from '/vm-cards.js';
import { settingsForm, bindSettings } from '/vm-settings.js';
import { snapshotsCard, bindSnapshots, loadSnaps } from '/vm-snapshots.js';
import { backupsCard, bindBackups, drawLastBackup, loadBackups } from '/vm-backups.js';
import { drivesCard, drawDrives } from '/vm-drives.js';
import { storageCard, drawStorage } from '/vm-storage.js';
import { dangerCard, bindDanger } from '/vm-danger.js';

/** The name, state and buttons at the top. */
function drawHead(page) {
  const { id, vm } = page;
  const st = statusOf(vm);
  const box = $('#vm-head');
  const html = `
    <div class="u-flex u-gap14 u-items-center u-minw0">
      <div class="os-badge os-${vm.os}">${OS_ICON[vm.os]}</div>
      <div class="u-minw0"><h1 class="u-break-word">${esc(vm.name)}</h1>
      <div class="sub">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch]} · <span class="status ${st.cls} u-m0"><span class="dot"></span>${st.label}</span>
      ${vm.status?.running && vm.status?.pid ? `<span class="tag">pid ${vm.status.pid}</span>` : ''}
      ${vm.protected ? '<span class="tag">protected</span>' : ''}
      ${vm.isolated ? '<span class="tag warn-tag" title="Cut off from this Mac, your network and the internet, for files you don\'t trust. It can\'t be turned off.">isolated</span>' : ''}
      ${vm.network?.mode === 'bridged' && vm.status?.running ? `<span class="tag accent">${vm.status.ip ? `IP ${esc(vm.status.ip)}` : vm.status.ipUnconfirmed ? `IP ${esc(vm.status.ipUnconfirmed)} (not answering)` : vm.status.addressUnseen ? 'IP not found' : 'looking for IP…'}</span>` : ''}
      ${vm.status?.backup ? `<span class="tag warn-tag">${esc(vm.status.backup.phase)} ${Math.round(vm.status.backup.progress)}%</span>` : ''}</div></div>
    </div>
    <div class="btn-row">${vm.template ? '<button class="btn small primary" id="head-deploy">Deploy from template</button>' : vmActions(vm, { full: true })}${vm.status?.running && vm.engine === 'qemu' && !vm.protected ? '<button class="btn small" data-act="reset">Reset</button>' : ''}
      ${vm.status?.running && vm.engine === 'qemu' && (vm.network?.mode || 'nat') !== 'none' ? `<button class="btn small" id="cable" title="Plug the VM's network cable in or pull it out, without changing its settings">${vm.status.cableConnected === false ? '🔌 Plug in cable' : '✂️ Unplug cable'}</button>` : ''}</div>
    ${vm.status?.addressUnseen ? `<div class="hint u-basis-full">${esc(addressUnseenHint(vm))}</div>` : ''}
    ${vm.status?.suspended ? '<div class="hint u-basis-full">Suspended: its memory is saved on disk. <b>Resume</b> carries on exactly where it was. Hardware, disc and disk changes wait until it has been resumed and shut down.</div>' : ''}`;
  if (box.dataset.html === html) return; // the page refreshes itself: a button that is working stays as it is, and a tap isn't lost
  box.dataset.html = html;
  box.innerHTML = html;
  bindVmActions(box, vm, page.refresh);
  if ($('#head-deploy')) $('#head-deploy').onclick = () => deployModal(page.vm);
  if ($('#cable')) $('#cable').onclick = async (e) => {
    const connected = page.vm.status.cableConnected === false;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/cable`, { connected }), connected ? 'Network cable plugged in' : 'Network cable unplugged');
    if (r) { page.vm = r; drawHead(page); }
  };
}

/** What to know now: an install that goes on or failed, a full drive, a start that failed. */
const stateNotices = (vm) => `
    ${vm.os === 'macos' && vm.status?.install === 'creating' ? `<div class="info u-mb16">macOS is being installed. Progress is shown in the log below.</div>` : ''}
    ${vm.status?.diskError ? `<div class="warn u-mb16">${esc(diskErrorHint(vm.status))}</div>` : ''}
    ${vm.status?.noAddress ? `<div class="warn u-mb16">${esc(noAddressHint(vm))}</div>` : ''}
    ${vm.os === 'macos' && vm.status?.install === 'error' ? `<div class="warn u-mb16">Install failed: ${esc(vm.status.installError)}. Delete this VM and try again.</div>` : ''}
    ${vm.status?.pending && vm.status.pending.stage !== 'error' ? `<div class="info u-mb16">Setting up: ${esc(statusOf(vm).label)}. This page updates automatically.</div>` : ''}
    ${vm.status?.pending?.stage === 'error' ? `<div class="warn u-mb16">Setup failed: ${esc(vm.status.pending.error)}</div>` : ''}
    ${vm.status?.startError ? `<div class="warn u-mb16">The last start failed: ${esc(vm.status.startError)}</div>` : ''}`;

function drawStateNotices(vm) {
  const box = $('#state-notices');
  const html = stateNotices(vm);
  if (!box || box.dataset.html === html) return;
  box.dataset.html = html;
  box.innerHTML = html;
}

/** What stays the same while the page is open: what kind of VM it is, and how to connect. */
const notices = (vm) => `
    <div id="state-notices"></div>
    ${vm.rosetta ? `<div class="info u-mb16"><b>x86 apps (Rosetta).</b> This ARM64 Linux VM runs x86_64 programs and <span class="mono">linux/amd64</span> containers (for example <span class="mono">docker run --platform linux/amd64 …</span>) through Apple's Rosetta, at close to native speed.
      It runs on Virtualization.framework, so it has no snapshots while running, USB, shared folders, port forwards, extra disks or network cards, file copy or sound. SSH to it from this Mac at its own address${vm.status?.ip ? ` (<span class="mono">${esc(vm.status.ip)}</span>)` : ''}. A VPN app on the Mac can keep it off the network (NAT); bridged networking avoids that.</div>` : ''}
    ${vm.template ? `<div class="info u-mb16"><b>This is a template.</b> It can't be started; deploy new VMs from it instead. Its disk is locked read-only so linked VMs stay valid.
      <div class="btn-row u-mt10"><button class="btn small primary" id="tpl-deploy">Deploy</button><button class="btn small" id="tpl-off">Convert back to a VM</button></div></div>` : ''}
    ${vm.baseTemplate ? `<div class="hint u-linked">Linked to template <a href="#/vm/${vm.baseTemplate}">${esc(state.tplName || 'template')}</a>: its disk only stores changes on top of it.</div>` : ''}
    <div id="ssh-box"></div>`;

/** How to connect. A bridged VM gets its address after it started, so this is drawn again when that changes. */
function drawSsh(vm) {
  const box = $('#ssh-box');
  const cmd = sshCommand(vm);
  if (!box || $('code.ssh-cmd', box)?.textContent === (cmd || undefined)) return;
  box.innerHTML = !cmd ? '' : `<div class="card ssh-card"><div><b>Connect over SSH</b><div class="hint">${vm.network?.mode === 'bridged' || (vm.engine === 'tart' && vm.os === 'linux') ? 'At the VM\u2019s own address' : 'Forwarded from the host'}${vm.cloudInit ? `; logs in as <code>${esc(vm.cloudInit.username)}</code>` : ''}. Give cloud-init ~30s after first boot.</div></div>
    <div class="ssh-line"><code class="ssh-cmd">${esc(cmd)}</code><button class="btn small" id="copy-ssh">Copy</button></div></div>`;
  if (cmd) $('#copy-ssh').onclick = (e) => copyText(cmd, e.target);
}

/** redraw: draws the VM's page again */
function bindTemplate(page, redraw) {
  const { id, vm } = page;
  if (vm.baseTemplate) api('GET', `/api/vms/${vm.baseTemplate}`).then((t) => { state.tplName = t.name; const a = $(`a[href="#/vm/${vm.baseTemplate}"]`); if (a) a.textContent = t.name; }).catch(() => {});
  if ($('#tpl-deploy')) $('#tpl-deploy').onclick = () => deployModal(page.vm);
  if ($('#tpl-off')) $('#tpl-off').onclick = async (e) => {
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/template`, { on: false }), 'Converted back to a VM');
    if (r) redraw();
  };
  if ($('#make-tpl')) $('#make-tpl').onclick = async (e) => {
    if (!confirm(`Turn "${page.vm.name}" into a template?\n\nIts disk becomes read-only and it can no longer be started; you deploy new VMs from it instead. Shut it down first.${page.vm.os === 'windows' ? '\n\nFor Windows, run sysprep /generalize /oobe /shutdown first.' : ''}`)) return;
    const r = await act(e.target, () => api('POST', `/api/vms/${id}/template`, { on: true }), 'Now a template');
    if (r) redraw();
  };
}

/** Returns the function that reads the log again; it remembers which log was picked. */
function logReader(id) {
  let logKey = null;
  const loadLog = async () => {
    const log = await api('GET', `/api/vms/${id}/log`).catch((err) => ({ error: err.message }));
    if (!$('#log-tabs')) return; // left the page meanwhile
    const keys = Object.keys(log).filter((k) => k !== 'error');
    if (!logKey || !keys.includes(logKey)) logKey = keys.find((k) => log[k]) || keys[0];
    const names = { serial: 'Serial console', command: 'QEMU command', install: 'Install', run: 'Run', previous: 'Run before' };
    // the same again is left alone: a tap isn't lost, and text you selected to copy stays selected
    const tabs = keys.map((k) => `<button class="btn small ${k === logKey ? 'primary' : ''}" data-k="${k}">${names[k] || k}</button>`).join('');
    if ($('#log-tabs').dataset.html !== tabs) {
      $('#log-tabs').dataset.html = tabs;
      $('#log-tabs').innerHTML = tabs;
      $$('#log-tabs button').forEach((b) => (b.onclick = () => { logKey = b.dataset.k; loadLog(); }));
    }
    const pre = $('#log');
    const text = log.error || log[logKey] || '(empty)';
    if (pre.textContent === text) return;
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = text;
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  return loadLog;
}

// ---------------- VM detail ----------------
export async function viewVm(id) {
  const v = $('#view');
  v.innerHTML = '<div class="hint">Loading…</div>';
  state.isos = (await api('GET', '/api/isos').catch(() => ({ isos: [] }))).isos;
  // what the cards share: vm is always the newest answer, so read page.vm again after waiting for something
  const page = { id, vm: null };
  try { page.vm = await api('GET', `/api/vms/${id}`); } catch (e) { v.innerHTML = `<div class="error">${esc(e.message)}</div>`; return; }
  const { vm } = page; // as it was when the page was drawn
  const redraw = () => viewVm(id);

  // a container's ports opened while the page was open: Settings has them too, so that saving it doesn't close them
  let addPort = null;
  const portsChanged = (list, before) => {
    const form = $('#settings');
    if (!form) return;
    page.vm.portForwards = list;
    page.portsDrawn(list);
    if (form.classList.contains('changed')) { // what is typed stays
      for (const row of mergePortForwards(form, addPort, list, before)) $$('select, input', row).forEach((field) => page.saved(field));
      return;
    }
    addPort = setupPortForwards(form, list);
    page.saved();
  };
  const linksSaved = (r) => { page.vm = r; drawWebLinks($('#weblinks-card'), page.vm, linksSaved); };
  const powerSaved = (r) => { page.vm = r; drawPowerLast(page.vm); drawTimer(page.vm, powerSaved); };
  page.drawHead = () => drawHead(page);
  page.refresh = async () => {
    const before = page.vm.status;
    const lastBackup = page.vm.lastBackup?.at, lastSnap = page.vm.lastAutoSnap?.at;
    try { page.vm = await api('GET', `/api/vms/${id}`, undefined, { timeoutMs: REFRESH_TIMEOUT }); } catch { return; } // the strip says it when the connection is gone
    const now = page.vm;
    checkRunner([now]);
    if (before?.pending && !now.status?.pending) return redraw();
    drawStorage(page);
    drawPowerLast(now);
    drawTimer(now, powerSaved);
    drawAutoSnapLast(now);
    drawWebLinks($('#weblinks-card'), now, linksSaved);
    if (now.health) drawHealthNow(id);
    drawSpace(now);
    // a short backup, or one that failed at once, was never seen going on
    if (now.lastBackup?.at !== lastBackup || (before?.backup && !now.status?.backup)) { loadBackups(id); drawLastBackup(now); }
    if (now.lastAutoSnap?.at !== lastSnap) loadSnaps(page);
    if ($('#vm-head')) drawHead(page);
    drawStateNotices(now);
    drawSsh(now);
    drawVmCards(page);
    if (!!before?.paused !== !!now.status?.paused) drawUpdates(now);
    if (!!before?.running !== !!now.status?.running) { drawApps(now); drawContainers(now, portsChanged); drawUpdates(now); }
    // a saved state that is discarded lets go of the discs and snapshots too
    if (!!before?.running !== !!now.status?.running || !!before?.suspended !== !!now.status?.suspended) { loadSnaps(page); drawDrives(page); }
  };

  v.innerHTML = `
    <div class="page-head" id="vm-head"></div>
    ${notices(vm)}
    <div class="jump" role="navigation" aria-label="On this page"></div>
    <div class="grid2 u-items-start">
      ${settingsForm(vm)}
      <div class="stack">
        ${appsCard(vm)}
        ${containersCard(vm)}
        <div class="card stack">
          <h2 class="u-h2">Logs</h2>
          <div class="btn-row" id="log-tabs"></div>
          <pre class="log" id="log">Loading…</pre>
        </div>
        ${snapshotsCard(vm)}
        ${vm.template ? '' : usageCard(vm.engine === 'tart' ? 'Only the disk is measured for this kind of VM.' : '')}
        ${powerCard(vm)}
        ${healthCard(vm)}
        ${updatesCard(vm)}
        ${backupsCard(vm)}
        ${drivesCard(vm)}
        ${vm.template ? '' : sharesCard(vm)}
        ${vm.template ? '' : '<div class="card stack" id="weblinks-card"></div><div class="card stack" id="links-card"></div>'}
        ${usbCard(vm)}
        ${rdpCard(vm)}
        ${storageCard(vm)}
        ${activityCard()}
        ${dangerCard(vm)}
      </div>
    </div>`;
  drawHead(page);
  drawStateNotices(vm);
  drawSsh(vm);
  addPort = setupPortForwards(v, vm.portForwards);
  setupNics(v, vm.nics);
  setupNetworkToggle(v);
  page.saved = trackChanges($('#settings'));
  jumpBar($('.jump', v), v);
  bindHealth(v, id);
  drawApps(vm);
  drawContainers(vm, portsChanged);
  drawUpdates(vm);
  drawSpace(vm);
  bindUsage(v, id, vm.engine === 'tart' ? [DISK] : [CPU, ram(vm.memoryMB), DISK, NET]);
  bindTemplate(page, redraw);
  drawDrives(page);
  drawStorage(page);
  drawActivity($('#activity-card'), id);
  drawShareLinks($('#links-card'), vm);
  linksSaved(vm);
  bindVmCards(page);
  bindPower(v, vm, powerSaved);
  bindAutoSnap(v, id, (r) => { page.vm = r; });
  bindBackups(v, page);
  bindSnapshots(page);
  bindSettings(page, redraw);
  bindDanger(page);
  const loadLog = logReader(id);
  loadLog();
  poll(() => { page.refresh(); loadLog(); }, 4000);
}
