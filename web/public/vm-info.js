// What the Machines page and a VM's page both say about a VM: its state, address and buttons.
import { timerModal } from '/power.js';
import { $$, esc, state, api, toast, act, refreshHost } from '/common.js';

const NO_ADDRESS_TEXT = 'has no network address. A VPN app on the Mac (NordVPN and others) can block the address the Mac hands to VMs: allow local network traffic in it, or pause it; the VM retries within a few minutes. Bridged network avoids this.';
// macOS VMs and Linux VMs with Rosetta share Virtualization.framework's NAT, which a VPN can block
const ADDRESS_UNSEEN_LINUX = "StackMini can't see this VM's address. Open the console: its login screen shows it.";
const ADDRESS_UNSEEN_MACOS = "StackMini can't see this VM's address. In the VM, look in System Settings → Network.";
const ADDRESS_SILENT = "Your router lists this address for the VM, but the VM isn't answering from this Mac. Open the console to check its network.";
export const addressUnseenHint = (vm) => vm.status?.ipUnconfirmed ? ADDRESS_SILENT : (vm.os === 'linux' ? ADDRESS_UNSEEN_LINUX : ADDRESS_UNSEEN_MACOS);
/** What to do about a VM that QEMU froze because its disk couldn't be written. */
export const diskErrorHint = (s) => (s.diskError === 'full' ? 'The drive with this VM\'s disk is full, so the VM is frozen to keep its files safe. Free some space on the drive, then click Resume: it carries on where it was.'
  : 'This VM\'s disk couldn\'t be written, so the VM is frozen to keep its files safe. Check that its drive is connected, then click Resume: it carries on where it was.');
export const noAddressHint = (vm) => `This ${vm.os === 'linux' ? 'Linux VM (x86 apps, Rosetta)' : 'macOS VM'} ${NO_ADDRESS_TEXT}`;
export function sshCommand(vm) {
  const user = vm.cloudInit?.username || 'user';
  // bridged VMs and Linux VMs with Rosetta (Virtualization.framework NAT) are reached at their own address
  if (vm.network?.mode === 'bridged' || (vm.engine === 'tart' && vm.os === 'linux')) return vm.status?.ip ? `ssh ${user}@${vm.status.ip}` : null;
  const f = (vm.portForwards || []).find((x) => x.guest === 22 && x.proto === 'tcp');
  if (!f) return null;
  return `ssh -p ${f.host} ${user}@${location.hostname}`;
}

/** The VMs' own status shows the runner going away or coming back before the pill does. */
export function checkRunner(vms) {
  if (vms.some((vm) => vm.status?.error) === !!state.host?.connected) refreshHost();
}
export function statusOf(vm) {
  const s = vm.status || {};
  if (s.pending) {
    const p = s.pending;
    if (p.stage === 'error') return { cls: 'error', label: 'Setup failed' };
    if (p.stage === 'downloading') return { cls: 'installing', label: p.total ? `Downloading ${Math.floor((p.received / p.total) * 100)}%` : 'Downloading image' };
    if (p.stage === 'cloning') return { cls: 'installing', label: 'Cloning' };
    if (p.stage === 'restoring') return { cls: 'installing', label: 'Restoring backup' };
    if (p.stage === 'importing') return { cls: 'installing', label: 'Importing appliance' };
    if (p.stage === 'moving') return { cls: 'installing', label: 'Moving to new folder' };
    if (p.stage === 'migrating') return { cls: 'installing', label: 'Arriving from another Mac' };
    return { cls: 'installing', label: 'Preparing disk' };
  }
  if (s.error) return { cls: 'error', label: 'Runner offline' };
  if (s.install === 'creating') return { cls: 'installing', label: 'Installing macOS' };
  if (s.install === 'error') return { cls: 'error', label: 'Install failed' };
  if (vm.template) return { cls: 'template', label: 'Template' };
  if (s.running && vm.migration?.state === 'running') return { cls: 'installing', label: `Migrating${s.migration?.pct ? ` ${s.migration.pct}%` : ''}` };
  if (s.running && s.diskError) return { cls: 'error', label: s.diskError === 'full' ? 'Frozen: drive full' : 'Frozen: disk error' };
  if (s.running && s.paused) return { cls: 'paused', label: 'Paused' };
  if (s.running) return { cls: 'running', label: 'Running' };
  if (s.suspended) return { cls: 'suspended', label: 'Suspended' };
  return { cls: 'stopped', label: 'Stopped' };
}

export function vmActions(vm, { full = false } = {}) {
  const s = vm.status || {};
  const busy = s.install === 'creating' || s.install === 'error' || s.error || s.pending;
  const qemu = vm.engine === 'qemu';
  if (s.running) {
    return `<button class="btn small primary" data-act="console">Console</button>
      ${qemu ? (s.paused ? '<button class="btn small primary" data-act="resume" title="Carry on where it was">▶ Resume</button>'
        : '<button class="btn small" data-act="pause" title="Freeze the VM in memory">⏸ Pause</button>') : ''}
      ${qemu && full ? '<button class="btn small" data-act="suspend" title="Save the VM\'s memory to disk and stop it; Start carries on where it was">Suspend</button>' : ''}
      <button class="btn small" data-act="stop" title="Send ACPI shutdown">Shut down</button>
      ${full || s.paused ? '' : `<button class="btn small" data-act="timer" title="Suspend it or shut it down later">⏳ ${vm.timer ? 'Change timer…' : 'Timer…'}</button>`}
      ${vm.protected ? '' : '<button class="btn small danger" data-act="kill" title="Pull the plug">Force off</button>'}`;
  }
  if (s.suspended) {
    return `<button class="btn small primary" data-act="start" ${busy ? 'disabled' : ''} title="Load the saved state and carry on">▶ Resume</button>
      ${full && !vm.protected ? '<button class="btn small danger" data-act="discard" title="Throw away the saved memory; the next start boots fresh">Discard saved state</button>' : ''}`;
  }
  return `<button class="btn small primary" data-act="start" ${busy ? 'disabled' : ''}>Start</button>`;
}

/** Do one of vmActions' actions. b: its button, if it has one. after: called when it's done, unless the user said no. */
export async function runVmAction(vm, a, b = null, after = () => {}) {
  if (a === 'console') return openConsole(vm.id);
  if (a === 'timer') return timerModal(vm, after);
  if (a === 'kill' && !confirm(`Force off "${vm.name}"? Unsaved data in the VM will be lost.`)) return;
  if (a === 'reset' && !confirm(`Hard-reset "${vm.name}"?`)) return;
  if (a === 'discard') {
    if (!confirm(`Discard the saved state of "${vm.name}"?\n\nWhatever was open in the VM is lost, like pulling the plug. The next start boots it fresh.`)) return;
    await act(b, () => api('DELETE', `/api/vms/${vm.id}/suspend`), 'Saved state discarded');
    return after();
  }
  const msg = { start: vm.status?.suspended ? 'Resuming…' : 'Starting…', stop: 'Shutdown signal sent', kill: 'Powered off', reset: 'Reset',
    pause: 'Paused', resume: 'Resumed', suspend: 'Suspended: Start carries on where it was' }[a];
  if (a === 'suspend' && b) b.textContent = 'Saving…';
  const r = await act(b, () => api('POST', `/api/vms/${vm.id}/${a}`), msg);
  if (r?.start?.warning) toast(r.start.warning, 'err');
  if (r?.stop?.note) toast(r.stop.note);
  if (r && a === 'start') setTimeout(() => openConsole(vm.id), 600);
  after();
}

export function bindVmActions(root, vm, after) {
  $$('[data-act]', root).forEach((b) => b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    runVmAction(vm, b.dataset.act, b, after);
  }));
}

export function userTags(vm) {
  if (!(vm.tags || []).length) return '';
  return `<div class="user-tags">${vm.tags.map((t) => `<a href="#" class="tag user-tag" data-tagfilter="${esc(t)}" title="Show only “${esc(t)}”">${esc(t)}</a>`).join('')}</div>`;
}

const RECENT = 'vmm.recentVms';
/** Ids of the VMs used last in this browser, newest first. */
export function recentVms() {
  try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch { return []; }
}
export function noteRecent(id) {
  try { localStorage.setItem(RECENT, JSON.stringify([id, ...recentVms().filter((x) => x !== id)].slice(0, 20))); } catch { /* storage is off or full: no order then */ }
}

/** Remote Desktop in the browser can be opened now. */
export const rdpReady = (vm) => vm.engine === 'qemu' && vm.os === 'windows' && !!vm.rdp?.enabled && (vm.network?.mode || 'nat') === 'nat' && !!vm.status?.running;
export function openRdp(id) {
  noteRecent(id);
  const url = `/rdp.html?vm=${encodeURIComponent(id)}`;
  // on a phone it stays in the same tab, like the button on the VM's page
  if (matchMedia('(pointer: coarse)').matches) location.href = url;
  else window.open(url, '_blank', 'noopener');
}

export function openConsole(id) {
  noteRecent(id);
  const url = `/console.html?id=${encodeURIComponent(id)}`;
  // Added to the iPhone home screen, a new window would open in Safari: stay in the app instead
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  if (standalone) location.href = url;
  else window.open(url, `console-${id}`);
}
