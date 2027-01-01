// The Machines page.
import { powerTag } from '/power.js';
import { drawGroupBar } from '/groups.js';
import { runCommandModal } from '/run-command.js';
import {
  $, $$, esc, fmtBytes, OS_LABEL, OS_ICON, ARCH_LABEL, state, copyText, sparkline, REFRESH_TIMEOUT, api, poll, toast, opt,
} from '/common.js';
import { importApplianceModal } from '/import-appliance.js';
import { diskErrorHint, noAddressHint, sshCommand, checkRunner, statusOf, vmActions, bindVmActions, userTags, recentVms } from '/vm-info.js';
import { linkChips } from '/links.js';
import { SORTS, sortVms, savedSort, saveSort } from '/vm-sort.js';
import { appServerModal } from '/app-server.js';
import { newVmModal, quickCreateModal, deployModal } from '/new-vm.js';

/** Dashboard filter: every search word must appear somewhere; every selected tag must be on the VM. */
function matchesFilter(vm) {
  const tags = (vm.tags || []).map((t) => t.toLowerCase());
  if ((state.vmTags || []).some((t) => !tags.includes(t.toLowerCase()))) return false;
  const words = (state.vmSearch || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [vm.name, vm.notes, ...(vm.tags || []), OS_LABEL[vm.os], vm.os, vm.arch, vm.status?.ip, vm.iso, statusOf(vm).label, vm.template ? 'template' : '']
    .filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The size of a VM and its tags (protected, autostart, no network…) on its card. */
function vmSpecs(vm) {
  const { status, lastBackup } = vm;
  const disks = (vm.disks || []).length;
  const full = (status?.space || []).find((d) => d.low);
  const tag = (text, kind = '', title = '') => `<span class="tag${kind && ` ${kind}`}"${title && ` title="${esc(title)}"`}>${text}</span>`;
  return [
    `<span><b>${vm.cpus}</b> vCPU</span>`,
    `<span><b>${(vm.memoryMB / 1024).toFixed(vm.memoryMB % 1024 ? 1 : 0)}</b> GB RAM</span>`,
    `<span><b>${vm.diskGB}</b> GB disk</span>`,
    vm.protected && tag('protected', '', "It can't be deleted, forced off or put back to a snapshot"),
    vm.autostart && tag('autostart'),
    powerTag(vm),
    vm.updates?.count && !vm.template && tag(`${vm.updates.count} update${vm.updates.count === 1 ? '' : 's'}`, '', `Updates waiting, seen ${new Date(vm.updates.at).toLocaleString()}`),
    full && tag('nearly full', 'warn-tag', `Little space is left on ${full.mount} in the VM`),
    status?.notAnswering && tag('not answering', 'err-tag', 'Its health check gets no answer'),
    vm.network?.mode === 'bridged' && tag(status?.ip ? esc(status.ip) : 'bridged', 'accent'),
    status?.noAddress && tag('no network', 'warn-tag', noAddressHint(vm)),
    vm.baseTemplate && tag('linked'),
    disks && tag(`+${disks} disk${disks > 1 ? 's' : ''}`),
    status?.backup && tag(`backing up ${Math.round(status.backup.progress)}%`, 'warn-tag'),
    lastBackup && !lastBackup.ok && tag('backup failed', 'err-tag', 'Last backup failed'),
  ].filter(Boolean).join('');
}

export async function viewMachines() {
  const v = $('#view');
  v.innerHTML = `
    <div class="page-head">
      <div><h1>Machines</h1><div class="sub" id="machines-sub">Create, start and connect to your virtual machines.</div></div>
      <div class="btn-row" data-compact><button class="btn" id="quick-vm" title="Ready-to-SSH Linux in about a minute">⚡ Quick create</button>
      <button class="btn" id="app-server" title="A Linux server with the Docker apps you pick">📦 App server</button>
      <button class="btn" id="import-ova" title="Import a VirtualBox or VMware appliance (.ova)">Import appliance…</button>
      <button class="btn primary" id="new-vm">+ New machine</button></div>
    </div>
    <div id="host-strip" class="host-strip"></div>
    <div class="vm-filter"><input type="search" id="vm-search" placeholder="Search name, notes, tags, IP…" value="${esc(state.vmSearch || '')}" aria-label="Search machines">
      <div id="tag-chips" class="tag-chips"></div>
      <select id="vm-sort" aria-label="Sort machines">${opt(...SORTS, savedSort())}</select>
      <button type="button" class="btn small ghost" id="run-command">Run a command…</button></div>
    <div id="group-bar"></div>
    <div id="vm-list"><div class="hint">Loading…</div></div>`;
  $('#vm-search').oninput = (e) => { state.vmSearch = e.target.value; render(); };
  $('#vm-sort').onchange = (e) => { sort = e.target.value; saveSort(sort); render(); };
  $('#new-vm').onclick = () => newVmModal();
  $('#run-command').onclick = () => runCommandModal();
  $('#import-ova').onclick = () => importApplianceModal();
  $('#quick-vm').onclick = () => quickCreateModal();
  $('#app-server').onclick = () => appServerModal();
  let sort = savedSort();
  let drawn = ''; // what the cards on the page were made from
  const render = async () => {
    let vms;
    let allVms;
    try { vms = allVms = await api('GET', '/api/vms', undefined, { timeoutMs: REFRESH_TIMEOUT }); } catch (e) {
      const box = $('#vm-list');
      // the machines already on the page stay while the connection is gone
      if (box && !(e.offline && $('.vm-card', box))) { drawn = ''; box.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
      return;
    }
    const list = $('#vm-list');
    if (!list) return;
    checkRunner(allVms);
    machines = allVms.filter((v) => !v.template);
    drawTagChips(allVms);
    const filtered = vms.filter(matchesFilter);
    drawGroupBar(filtered, render);
    const hiding = filtered.length !== vms.length;
    let templates = filtered.filter((v) => v.template);
    vms = filtered.filter((v) => !v.template);
    vms = sortVms(vms, sort, recentVms());
    templates = sortVms(templates, sort === 'name' ? sort : 'added');
    if (hiding && !vms.length && !templates.length) {
      if (drawn === 'no match') return;
      drawn = 'no match';
      list.innerHTML = `<div class="card empty u-p30"><p class="u-m0">No machines match. <a href="#" id="clear-filter">Clear the search</a></p></div>`;
      $('#clear-filter').onclick = (e) => { e.preventDefault(); clearFilter(); };
      return;
    }
    if (!vms.length && !templates.length) {
      if (drawn === 'none yet') return;
      drawn = 'none yet';
      list.innerHTML = `<div class="card empty"><h2>No machines yet</h2>
        <p>Spin up a ready-to-SSH Linux server in about a minute, or install any OS from an ISO.</p>
        <div class="btn-row u-center"><button class="btn primary" id="empty-quick">⚡ Quick create Linux</button>
        <button class="btn" id="empty-apps">📦 App server</button>
        <button class="btn" id="empty-new">Install from ISO</button></div></div>`;
      $('#empty-new').onclick = () => newVmModal();
      $('#empty-quick').onclick = () => quickCreateModal();
      $('#empty-apps').onclick = () => appServerModal();
      return;
    }
    const html = (vms.length ? '' : `<div class="card empty u-p30"><p class="u-m0">${hiding ? 'No machines match.' : 'No machines yet. Deploy one from a template below.'}</p></div>`) + `<div class="vm-grid">${vms.map((vm) => {
      const st = statusOf(vm);
      const live = vm.status?.running && vm.engine === 'qemu';
      const ssh = vm.status?.running && sshCommand(vm);
      return `<div class="card vm-card" data-id="${vm.id}">
        ${live ? `<a class="thumb" href="#" data-act="console" title="Open console"><img alt="" data-shot="${vm.id}"></a>` : ''}
        <div class="vm-top">
          <div class="os-badge os-${vm.os}">${OS_ICON[vm.os] || '?'}</div>
          <div class="u-minw0"><div class="vm-name"><a href="#/vm/${vm.id}" class="u-inherit">${esc(vm.name)}</a></div>
          <div class="vm-meta">${OS_LABEL[vm.os]} · ${ARCH_LABEL[vm.arch] || vm.arch}${vm.iso && vm.bootFromCd ? ' · boots from ISO' : ''}</div></div>
          <span class="status ${st.cls}"><span class="dot"></span>${st.label}</span>
          <button type="button" class="fav${vm.favorite ? ' on' : ''}" data-fav="${vm.id}" aria-pressed="${!!vm.favorite}" aria-label="Keep ${esc(vm.name)} at the top" title="Keep at the top">${vm.favorite ? '★' : '☆'}</button>
        </div>
        <div class="specs">${vmSpecs(vm)}</div>
        ${userTags(vm)}
        ${linkChips(vm)}
        ${vm.notes ? `<div class="vm-notes" title="${esc(vm.notes)}">${esc(vm.notes.split('\n')[0])}</div>` : ''}
        ${vm.status?.pending?.stage === 'error' ? `<div class="error">${esc(vm.status.pending.error)}</div>` : ''}
        ${vm.status?.diskError ? `<div class="error">${esc(diskErrorHint(vm.status))}</div>` : ''}
        ${vm.status?.startError ? `<div class="error">Couldn't start: ${esc(vm.status.startError)}</div>` : ''}
        ${vm.status?.pending?.stage === 'downloading' && vm.status.pending.total ? `<div class="progress"><div data-pct="${(vm.status.pending.received / vm.status.pending.total) * 100}"></div></div>` : ''}
        ${vm.status?.running ? `<div class="live-stats" data-stats="${vm.id}"></div>` : ''}
        ${ssh ? `<div class="ssh-line"><code>${esc(ssh)}</code><button class="btn small ghost" data-copy="${esc(ssh)}">Copy</button></div>` : ''}
        <div class="btn-row">${vmActions(vm)}<a class="btn small ghost u-ml-auto" href="#/vm/${vm.id}">Details</a></div>
      </div>`;
    }).join('')}</div>` + (templates.length ? `<div class="section"><h2>Templates</h2><div class="vm-grid">${templates.map((t) => `
      <div class="card vm-card tpl-card" data-tpl="${t.id}">
        <div class="vm-top"><div class="os-badge os-${t.os}">${OS_ICON[t.os] || '?'}</div>
          <div class="u-minw0"><div class="vm-name"><a href="#/vm/${t.id}" class="u-inherit">${esc(t.name)}</a></div>
          <div class="vm-meta">${OS_LABEL[t.os]} · ${ARCH_LABEL[t.arch] || t.arch}${t.cloudInit ? ' · cloud-init' : ''}</div></div>
          <span class="status template"><span class="dot"></span>Template</span></div>
        <div class="specs"><span><b>${t.cpus}</b> vCPU</span><span><b>${(t.memoryMB / 1024).toFixed(t.memoryMB % 1024 ? 1 : 0)}</b> GB RAM</span><span><b>${t.diskGB}</b> GB disk</span>
          <span class="tag">${allVms.filter((v) => v.baseTemplate === t.id).length} linked</span></div>
        ${userTags(t)}
        <div class="btn-row"><button class="btn small primary" data-deploy="${t.id}">Deploy</button><a class="btn small ghost u-ml-auto" href="#/vm/${t.id}">Details</a></div>
      </div>`).join('')}</div></div>` : '');
    // Cards that didn't change stay as they are: replacing them would swallow a tap at that moment
    const from = html + JSON.stringify(allVms);
    if (from === drawn) return drawStats(vms);
    drawn = from;
    list.innerHTML = html;
    $$('img[data-shot]', list).forEach((img) => {
      const shot = state.shots?.[img.dataset.shot];
      if (shot) { img.src = shot; img.classList.add('loaded'); }
    });
    vms.forEach((vm) => bindVmActions($(`[data-id="${vm.id}"]`, list), vm, render));
    $$('[data-fav]', list).forEach((b) => (b.onclick = async () => {
      const vm = vms.find((x) => x.id === b.dataset.fav);
      b.disabled = true;
      try { await api('PATCH', `/api/vms/${vm.id}`, { favorite: !vm.favorite }); } catch (e) { toast(e.message, 'err'); }
      b.disabled = false;
      render();
    }));
    $$('[data-deploy]', list).forEach((b) => (b.onclick = () => deployModal(templates.find((t) => t.id === b.dataset.deploy))));
    $$('[data-copy]', list).forEach((b) => (b.onclick = () => copyText(b.dataset.copy, b)));
    $$('[data-tagfilter]', list).forEach((b) => (b.onclick = (e) => { e.preventDefault(); toggleTag(b.dataset.tagfilter); }));
    refreshShots();
    drawStats(vms);
  };
  const clearFilter = () => {
    state.vmSearch = '';
    state.vmTags = [];
    $('#vm-search').value = '';
    render();
  };
  const toggleTag = (t) => {
    const on = (state.vmTags ||= []);
    state.vmTags = on.some((x) => x.toLowerCase() === t.toLowerCase()) ? on.filter((x) => x.toLowerCase() !== t.toLowerCase()) : [...on, t];
    render();
  };
  const drawTagChips = (all) => {
    const box = $('#tag-chips');
    if (!box) return;
    const counts = new Map();
    for (const vm of all) for (const t of vm.tags || []) {
      const k = t.toLowerCase();
      counts.set(k, { name: counts.get(k)?.name || t, n: (counts.get(k)?.n || 0) + 1 });
    }
    const on = (state.vmTags || []).map((x) => x.toLowerCase());
    const chips = [...counts.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
    const html = chips.map(([k, c]) => `<button type="button" class="tag-chip ${on.includes(k) ? 'on' : ''}" data-chip="${esc(c.name)}" aria-pressed="${on.includes(k)}">${esc(c.name)} <span>${c.n}</span></button>`).join('')
      + (on.length || state.vmSearch ? '<button type="button" class="btn small ghost" id="chip-clear">Clear</button>' : '');
    if (box.dataset.html === html) return; // as with the cards: the same chips stay, so a tap isn't lost
    box.dataset.html = html;
    box.innerHTML = html;
    $$('[data-chip]', box).forEach((b) => (b.onclick = () => toggleTag(b.dataset.chip)));
    if ($('#chip-clear')) $('#chip-clear').onclick = clearFilter;
  };
  const refreshShots = () => $$('img[data-shot]').forEach((img) => {
    const next = new Image();
    next.onload = () => { img.src = next.src; img.classList.add('loaded'); (state.shots ||= {})[img.dataset.shot] = next.src; };
    next.src = `/api/vms/${img.dataset.shot}/screenshot?t=${Date.now()}`;
  });
  // RAM on a card: what the VM's own OS says it uses. Without a guest agent only the Mac's figure
  // for the QEMU process is left. macOS can count the VM's memory twice in it (see the runner's
  // guestmem.js), so it's an upper limit. More than twice the VM's size is not double counting.
  const ramStat = (v, allocMB) => {
    const gb = (mb) => (mb / 1024).toFixed(1);
    const size = `${+(allocMB / 1024).toFixed(1)} GB`;
    const tooBig = v.rssMB > allocMB * 2 + 2048
      ? `<span class="tag warn-tag" title="The program running this VM holds much more memory than the VM's size explains. Shutting the VM down and starting it again frees it.">Host: ${gb(v.rssMB)} GB</span>` : '';
    if (v.guestMemoryMB != null) return `<span title="Reported by the VM's own system">RAM <b>${gb(v.guestMemoryMB)}</b> of ${size}</span>${tooBig}`;
    if (!v.rssMB) return `<span>RAM <b>–</b> of ${size}</span>`;
    return `<span title="Measured from outside the VM, so it can read high. Install the guest agent in the VM to see what it really uses.">RAM <b>up to ${gb(Math.min(v.rssMB, allocMB))}</b> of ${size}</span>${tooBig}`;
  };
  let lastVms = [];
  let machines = [];
  const drawStats = (vms) => {
    if (vms) lastVms = vms;
    const s = state.lastStats;
    if (!s) return;
    const strip = $('#host-strip');
    if (strip && s.host) {
      const h = s.host;
      const memUsed = h.usedMemoryMB ?? h.memoryMB - h.freeMemoryMB;
      const running = machines.filter((v) => v.status?.running).length; // all of them, also while a search hides some
      strip.innerHTML = `<div class="stat"><span>Host CPU</span><b>${h.cpuPct ?? '–'}%</b>${sparkline(state.history.host || [])}</div>
        <div class="stat"><span>Memory used${h.memoryPressure && h.memoryPressure !== 'normal' ? ` <span class="tag warn-tag">${h.memoryPressure === 'critical' ? 'pressure high' : 'pressure rising'}</span>` : ''}</span><b>${(memUsed / 1024).toFixed(1)} / ${(h.memoryMB / 1024).toFixed(0)} GB</b>${h.cachedMemoryMB != null ? `<span class="hint">+ ${(h.cachedMemoryMB / 1024).toFixed(1)} GB cached files (given back when needed)</span>` : ''}</div>
        <div class="stat stat-load"><span>Load</span><b>${h.load.join(' · ')}</b></div>
        <div class="stat"><span>Running</span><b>${running} / ${machines.length}</b></div>`;
    }
    for (const vm of lastVms) {
      const el = $(`[data-stats="${vm.id}"]`);
      const v = s.vms?.[vm.id];
      if (!el || !v) continue;
      const pct = v.cpuPct == null ? null : Math.round(v.cpuPct / vm.cpus);
      el.innerHTML = vm.engine === 'qemu'
        ? `<span class="cpu">CPU <b>${pct ?? '–'}%</b></span>${sparkline(state.history[vm.id] || [])}${ramStat(v, vm.memoryMB)}<span class="disk">Disk <b>${fmtBytes(v.diskBytes)}</b></span>`
        : '';
    }
  };
  const pollStats = async () => {
    const s = await api('GET', '/api/stats', undefined, { timeoutMs: REFRESH_TIMEOUT }).catch(() => null);
    if (!s) return;
    state.lastStats = s;
    const push = (k, v) => { (state.history[k] ||= []).push(v); if (state.history[k].length > 40) state.history[k].shift(); };
    if (s.host.cpuPct != null) push('host', s.host.cpuPct);
    for (const [id, v] of Object.entries(s.vms || {})) {
      const vm = lastVms.find((x) => x.id === id);
      if (v.cpuPct != null && vm) push(id, Math.min(100, v.cpuPct / vm.cpus));
    }
    drawStats();
  };
  await render();
  pollStats();
  let tick = 0;
  poll(() => { pollStats(); refreshShots(); if (++tick % 2 === 0) render(); }, 2500);
}
