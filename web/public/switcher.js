// The quick switcher (⌘K, Ctrl+K, or the search button): type part of a VM's name to open its
// console or page, start it, shut it down, or go to another page.
import { $, $$, esc, state, api, toast, OS_ICON, REFRESH_TIMEOUT } from '/common.js';
import { statusOf, runVmAction, openConsole, openRdp, rdpReady, recentVms } from '/vm-info.js';

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const PAGES = [
  ['Machines', '#/', 'vms home'], ['Image library', '#/isos', 'iso images downloads'], ['Sandbox', '#/sandbox', 'tests file check'],
  ['Host', '#/host', 'mac runner'], ['Activity', '#/activity', 'log history events'], ['Storage', '#/space', 'space disk full size'], ['Settings, Backups & API', '#/settings', 'storage tokens'],
];

let vms = []; // as of the last time the switcher was open, shown until the new list is here
let close = null;

const go = (hash) => { location.hash = hash; };
const act = async (vm, action, first) => {
  if (first) toast(first);
  await runVmAction(vm, action);
};

/** What can be done with a VM now, as [label, words to find it by, what it does]. Force off isn't offered: one wrong Enter would lose work. */
function commands(vm) {
  const s = vm.status || {};
  if (vm.template || s.error || s.pending || s.install === 'creating' || s.install === 'error') return [];
  const qemu = vm.engine === 'qemu';
  if (!s.running) return [[s.suspended ? 'Resume' : 'Start', 'start resume boot', () => act(vm, 'start')]];
  return [
    ['Open page', 'details page settings', () => go(`#/vm/${vm.id}`)],
    ...(rdpReady(vm) ? [['Remote Desktop', 'rdp remote desktop', () => openRdp(vm.id)]] : []),
    ...(qemu && s.paused ? [['Resume', 'resume', () => act(vm, 'resume')]] : []),
    ...(qemu && !s.paused ? [['Suspend', 'suspend sleep save', () => act(vm, 'suspend', `Suspending ${vm.name}…`)]] : []),
    ...(s.paused ? [] : [['Shut down', 'shut down stop off', () => act(vm, 'stop')]]),
  ];
}

/** The rows for what is typed. Every word must match; words match the start of a word first, then any part. */
function rowsFor(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const recent = recentVms();
  const place = (vm) => { const i = recent.indexOf(vm.id); return i < 0 ? recent.length : i; };
  const sorted = [...vms].sort((a, b) => place(a) - place(b) || !!b.status?.running - !!a.status?.running || a.name.localeCompare(b.name));
  const first = [];
  const inside = [];
  const more = [];
  for (const vm of sorted) {
    const s = vm.status || {};
    const text = [vm.name, ...(vm.tags || []), vm.os, s.ip].filter(Boolean).join(' ').toLowerCase();
    const console = s.running && !s.error && !s.pending && s.install !== 'creating';
    const main = { key: vm.id, vm, label: vm.name, does: console ? 'Console' : 'Open page', run: () => (console ? openConsole(vm.id) : go(`#/vm/${vm.id}`)) };
    const mainText = `${text} ${console ? 'console' : 'page'}`;
    if (words.every((w) => mainText.includes(w))) (words.every((w) => ` ${mainText.replace(/[-_.]/g, ' ')}`.includes(` ${w}`)) ? first : inside).push(main);
    // the other actions only once something typed names the VM, so "s" can't put "Shut down" on top
    if (!words.some((w) => text.includes(w))) continue;
    for (const [label, find, run] of commands(vm)) {
      if (words.every((w) => text.includes(w) || find.split(' ').some((f) => f.startsWith(w)))) more.push({ key: `${vm.id} ${label}`, vm, label: vm.name, does: label, run });
    }
  }
  const pages = PAGES.filter(([label, , find]) => words.every((w) => `${label} ${find}`.toLowerCase().includes(w)))
    .map(([label, hash]) => ({ key: hash, label, does: 'Go to', run: () => go(hash) }));
  return [...first, ...inside, ...more, ...pages];
}

export function openSwitcher() {
  if (close || $('#app').classList.contains('hidden') || $('.modal-backdrop, .sheet-backdrop')) return;
  const before = document.activeElement;
  const back = document.createElement('div');
  back.className = 'qs-backdrop';
  back.innerHTML = `<div class="qs" role="dialog" aria-label="Quick switcher">
    <div class="qs-top"><input type="text" id="qs-input" placeholder="Find a machine or page" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go"
      role="combobox" aria-expanded="true" aria-controls="qs-list" aria-label="Find a machine or page"><button type="button" class="btn ghost small" id="qs-close">Close</button></div>
    <div id="qs-list" role="listbox" aria-label="Results"></div>
    <div class="qs-foot">Add an action after the name, like <b>dev start</b></div></div>`;
  document.body.append(back);
  const input = $('#qs-input', back);
  const list = $('#qs-list', back);
  let rows = [];
  let at = 0;
  let loading = true;

  const mark = () => {
    $$('.qs-row', list).forEach((el, i) => {
      el.classList.toggle('on', i === at);
      el.setAttribute('aria-selected', i === at);
      if (i === at) el.scrollIntoView({ block: 'nearest' });
    });
    if (rows.length) input.setAttribute('aria-activedescendant', `qs-${at}`); else input.removeAttribute('aria-activedescendant');
  };
  const draw = (keep) => {
    rows = rowsFor(input.value);
    at = Math.max(0, rows.findIndex((r) => r.key === keep));
    list.innerHTML = rows.map((r, i) => {
      const st = r.vm && statusOf(r.vm);
      return `<div class="qs-row" role="option" id="qs-${i}" data-row="${i}">
        <span class="qs-icon ${r.vm ? `os-${esc(r.vm.os)}` : 'os-other'}" aria-hidden="true">${r.vm ? OS_ICON[r.vm.os] || '?' : '→'}</span>
        <span class="qs-name">${esc(r.label)}</span>
        ${st ? `<span class="status ${st.cls}"><span class="dot"></span><span class="qs-state">${esc(st.label)}</span></span>` : ''}
        <span class="qs-does">${esc(r.does)}</span></div>`;
    }).join('') || `<div class="qs-none">${loading ? 'Loading…' : 'Nothing matches.'}</div>`;
    mark();
  };
  const run = (i) => {
    const r = rows[i];
    if (!r) return;
    shut();
    r.run();
  };
  const onKey = (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); shut(); }
    else if (e.key === 'Enter') { if (e.target.id !== 'qs-close') { e.preventDefault(); run(at); } }
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && rows.length) {
      e.preventDefault();
      at = (at + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
      mark();
    } else if (e.key === 'Tab') { // stay inside the dialog
      e.preventDefault();
      (document.activeElement === input ? $('#qs-close', back) : input).focus();
    }
  };
  const shut = () => {
    close = null;
    back.remove();
    window.removeEventListener('hashchange', shut);
    if (before?.isConnected) before.focus?.({ preventScroll: true });
  };
  close = shut;
  back.addEventListener('keydown', onKey);
  back.addEventListener('mousedown', (e) => { if (e.target === back) { e.preventDefault(); shut(); } });
  $('#qs-close', back).onclick = shut;
  list.addEventListener('click', (e) => { const row = e.target.closest('.qs-row'); if (row) run(Number(row.dataset.row)); });
  input.oninput = () => draw();
  window.addEventListener('hashchange', shut);
  draw();
  input.focus(); // at once: an iPhone only shows its keyboard during the tap itself

  api('GET', '/api/vms', undefined, { timeoutMs: REFRESH_TIMEOUT, anyPage: true }).then((v) => { vms = v; }, (e) => {
    if ($('#app').classList.contains('hidden')) shut(); // signed out
    else if (close === shut) toast(e.message, 'err');
  }).finally(() => {
    loading = false;
    if (close === shut) draw(at ? rows[at]?.key : null); // a row picked with the arrows stays picked
  });
}

export function initSwitcher() {
  const button = $('#switcher');
  $('kbd', button).textContent = MAC ? '⌘K' : 'Ctrl K';
  button.onclick = openSwitcher;
  document.addEventListener('keydown', (e) => {
    // on a Mac, Ctrl+K belongs to text fields (delete to the end of the line)
    if (e.key.toLowerCase() !== 'k' || !(MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey || e.shiftKey || !state.host) return;
    if ($('#app').classList.contains('hidden')) return;
    e.preventDefault();
    if (close) close(); else openSwitcher();
  });
}
