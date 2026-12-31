// Add or remove shared folders while a Linux VM runs.
//
// QEMU can't create a 9p shared folder at runtime (there's no QMP command for -fsdev, and
// virtiofsd doesn't run on macOS). So StackMini does what a laptop does on a dock change:
//   1. in the guest (guest agent): unmount the 9p shares (QEMU can't save a VM with one
//      mounted) and unplug the PCI devices of the shares being removed;
//   2. save the VM's memory to disk and quit QEMU (suspend);
//   3. start QEMU again with the new shared folders and load the saved memory (each share
//      has a fixed PCI slot, so no other device moves);
//   4. in the guest: rescan the PCI bus, mount the shares again where they were, and mount
//      new ones at /mnt/<name>.
// Programs keep running; the VM pauses for as long as saving and loading its memory takes.
import fs from 'node:fs';
import * as qemu from './qemu.js';
import * as ga from './guestagent.js';
import * as crypt from './crypt.js';
import { err } from './util.js';

const key = (s) => `${s.tag}\0${s.path}\0${!!s.readonly}`;
const sh = (a, script, values = [], opts) => ga.exec(a, '/bin/sh', ['-c', script, 'sh', ...values.map(String)], opts);

// A path from /proc/mounts ("\040" is a space) as it is. printf's %b wants \0040: from \0402024, "My 2024", it would take \0402
const REAL = `real() { printf '%b' "$(printf '%s' "$1" | sed 's/\\\\\\([0-7][0-7][0-7]\\)/\\\\0\\1/g')"; }`;

// Step 1: list the 9p mounts ("tag<TAB>mountpoint<TAB>ro|rw"), unmount them, unplug removed shares
export const PREPARE = `set -u
${REAL}
mounts=$(awk '$3=="9p" { ro = ($4 ~ /(^|,)ro(,|$)/) ? "ro" : "rw"; print $1 "\\t" $2 "\\t" ro }' /proc/mounts)
printf '%s\\n' "$mounts"
undo() { printf '%s\\n' "$mounts" | while IFS="$(printf '\\t')" read -r t m r; do [ -n "$t" ] && mount -t 9p -o "trans=virtio,version=9p2000.L,msize=524288,$r" "$t" "$(real "$m")" 2>/dev/null; done; }
for m in $(awk '$3=="9p" {print $2}' /proc/mounts); do
  if ! umount "$(real "$m")" 2>/dev/null; then
    echo "BUSY $(real "$m")" >&2
    undo
    exit 3
  fi
done
for t in "$@"; do
  for d in /sys/bus/virtio/devices/*; do
    [ "$(tr -d '\\000' < "$d/mount_tag" 2>/dev/null)" = "$t" ] || continue
    pci=$(dirname "$(readlink -f "$d")")
    echo 1 > "$pci/remove"
  done
  sed -i "/^$t[[:space:]]/d" /etc/fstab 2>/dev/null
done
exit 0`;

// Step 4: find the new devices, mount the shares that were mounted before
// (sysfs mount_tag ends in a NUL byte, hence the tr). The line end after the list matters: without it,
// read skips the last line, and that folder stays unmounted
export const FINISH = `${REAL}
echo 1 > /sys/bus/pci/rescan
modprobe 9pnet_virtio 2>/dev/null
sleep 1
printf '%s\\n' "$1" | while IFS="$(printf '\\t')" read -r t m r; do
  [ -n "$t" ] || continue
  ok=
  for d in /sys/bus/virtio/devices/*; do
    [ "$(tr -d '\\000' < "$d/mount_tag" 2>/dev/null)" = "$t" ] || continue
    mp=$(real "$m")
    mkdir -p "$mp"
    mount -t 9p -o "trans=virtio,version=9p2000.L,msize=524288,$r" "$t" "$mp" && ok=1
  done
  [ -n "$ok" ] || echo "FAILED $t" >&2
done
exit 0`;

/**
 * PCI slots for a live change. A device keeps its slot, and the slot of a removed folder stays
 * taken until the VM restarts (its device remains, empty): the VM's saved memory holds each
 * device's name, so only a folder with that same name may move back into it.
 * Returns the new shares with their slots, and the removed devices still in place.
 */
export function planSlots(newShares = [], oldShares = [], ghostsBefore = []) {
  const old = qemu.shareSlots(oldShares);
  const kept = new Set((newShares || []).map(key));
  const dead = new Map(ghostsBefore.map((g) => [g.slot, g.tag]));
  for (const o of old) if (!kept.has(key(o.sh))) dead.set(o.slot, o.sh.tag);
  const used = new Set();
  const out = (newShares || []).map((sh) => ({ ...sh }));
  const before = new Map(old.map((o) => [key(o.sh), o.slot]));
  for (const sh of out) {
    if (before.has(key(sh))) { sh.slot = before.get(key(sh)); used.add(sh.slot); }
  }
  for (const sh of out) {
    if (before.has(key(sh))) continue;
    const fits = (k) => !used.has(k) && (!dead.has(k) || dead.get(k) === sh.tag);
    let k = [...dead].find(([slot, t]) => t === sh.tag && !used.has(slot))?.[0] ?? (Number.isInteger(sh.slot) ? sh.slot : undefined);
    if (k === undefined || !fits(k)) {
      k = 0;
      while (k < qemu.MAX_SHARES && !fits(k)) k++;
    }
    if (k >= qemu.MAX_SHARES) throw err(409, 'This VM has no free place for another shared folder until it restarts (removed folders keep theirs until then). Restart the VM, then add it.');
    sh.slot = k;
    used.add(k);
  }
  const ghosts = [...dead].filter(([slot]) => !used.has(slot)).map(([slot, tag]) => ({ tag, slot }));
  return { shares: out, ghosts };
}

/** Why this VM's shared folders can't change while it runs, or null. */
export function cannotChangeLive(spec) {
  if (spec.engine === 'tart') return "macOS and Rosetta VMs (Tart) get their shared folders when they start. Shut the VM down to change them.";
  if (spec.os === 'windows') return "Windows has no driver for this kind of shared folder. Shut the VM down to change them.";
  if (crypt.isEncrypted(spec.id)) return "Encrypted VMs can't save their memory to disk, which a live change needs. Shut the VM down to change shared folders.";
  return null;
}

/**
 * Change a running VM's shared folders. spec: the VM with its new shares; oldShares: what it
 * runs with now; agentDo(id, fn): runs fn(agent, guestInfo) through the guest agent.
 */
export async function sharesLive(spec, oldShares, agentDo) {
  const st = qemu.status(spec.id);
  if (!st.running) return { ok: true, live: false };
  const why = cannotChangeLive(spec);
  if (why) throw err(409, why);
  for (const s of spec.shares || []) qemu.checkSharePath(s.path);
  const p = qemu.paths(spec.id);
  let next = null;
  try { next = JSON.parse(fs.readFileSync(p.stateInfo + '.next', 'utf8')); } catch {}
  if (!next?.baseHash) throw err(409, 'This VM was started by an older StackMini. Restart it once, then its shared folders can change while it runs.');
  const now = new Set((spec.shares || []).map(key));
  const removed = (oldShares || []).filter((o) => !now.has(key(o)));
  const before = new Set((oldShares || []).map(key));
  const added = (spec.shares || []).filter((n) => !before.has(key(n)));
  if (!removed.length && !added.length) return { ok: true, live: true, changed: false };
  const t0 = Date.now();

  // 1. guest side, before the VM is saved
  const mounted = await agentDo(spec.id, async (a, info) => {
    if (info.os === 'windows') throw err(409, cannotChangeLive({ os: 'windows' }));
    const r = await sh(a, PREPARE, removed.map((s) => s.tag), { timeoutMs: 60000 });
    if (r.code === 3) throw err(409, `A program in the VM is using ${(r.err.match(/BUSY (.*)/) || [])[1] || 'a shared folder'}. Close it (or leave that folder in the terminal), then try again.`);
    if (r.code !== 0) throw err(500, `Couldn't prepare the VM: ${(r.err || r.out).trim()}`);
    return r.out.split('\n').filter(Boolean).map((l) => l.split('\t')).filter((x) => x.length === 3);
  }).catch((e) => {
    if (e.status === 503) throw err(409, "The VM's guest agent isn't answering, so StackMini can't unmount the shared folders safely. Install qemu-guest-agent in the VM, or shut it down to change them.");
    throw e;
  });
  const removedTags = new Set(removed.map((s) => s.tag));
  const keep = mounted.filter(([t]) => !removedTags.has(t) && (spec.shares || []).some((s) => s.tag === t));

  // 2-3. save, restart QEMU with the new shared folders, load. A removed folder's device stays
  // (pointing at an empty folder) until the VM restarts: the saved memory has a place for it.
  const ghostsBefore = qemu.removedShares(spec.id);
  const { shares, ghosts } = planSlots(spec.shares, oldShares, ghostsBefore);
  spec = { ...spec, shares };
  const untilAgent = async () => {
    for (let i = 0; i < 40; i++) {
      if (await agentDo(spec.id, () => true, { fresh: true }).catch(() => false)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const mountAsBefore = () => agentDo(spec.id, (a) => sh(a, FINISH, [mounted.map((x) => x.join('\t')).join('\n')], { timeoutMs: 60000 })).catch(() => {});
  try {
    await qemu.suspend(spec.id);
  } catch (e) {
    await mountAsBefore(); // still running as it was
    throw e;
  }
  qemu.setRemovedShares(spec.id, ghosts);
  try {
    await qemu.start(spec, { shareChange: true });
  } catch (e) {
    // couldn't come back with the new folders: come back as it was
    qemu.setRemovedShares(spec.id, ghostsBefore);
    const back = await qemu.start({ ...spec, shares: oldShares }, { shareChange: true }).then(() => true, () => false);
    if (back) { await untilAgent(); await mountAsBefore(); }
    throw err(500, `Couldn't change the shared folders: ${e.message}. ${back ? 'The VM carries on as it was.' : 'Its memory is saved: start it to carry on.'}`);
  }

  // 4. guest side, after
  let mountedNew = [];
  let warning = null;
  try {
    await untilAgent();
    const r = await agentDo(spec.id, (a) => sh(a, FINISH, [keep.map((x) => x.join('\t')).join('\n')], { timeoutMs: 60000 }));
    const lost = [...r.err.matchAll(/^FAILED (.+)$/gm)].map((m) => m[1]);
    if (lost.length) warning = `The shared folders changed, but ${lost.join(', ')} couldn't be mounted in the VM again. Restart the VM to get ${lost.length > 1 ? 'them' : 'it'} back.`;
    for (const s of added) {
      const r = await agentDo(spec.id, (a, info) => ga.mountShare(a, info, { tag: s.tag, mountpoint: `/mnt/${s.tag}`, readonly: !!s.readonly })).catch((e) => ({ error: e.message }));
      mountedNew.push({ tag: s.tag, mountpoint: r.mountpoint || null, error: r.error || null });
    }
  } catch (e) {
    warning = `The shared folders changed, but mounting them in the VM failed: ${e.message}`;
  }
  return { ok: true, live: true, changed: true, slots: Object.fromEntries(shares.map((x) => [x.tag, x.slot])), seconds: Math.round((Date.now() - t0) / 100) / 10, added: mountedNew, removed: removed.map((s) => s.tag), ...(warning ? { warning } : {}) };
}
