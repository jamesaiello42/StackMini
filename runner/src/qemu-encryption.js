// Encrypting and decrypting a VM: its disks and its TPM.
import * as crypt from './crypt.js';
import fs from 'node:fs';
import path from 'node:path';
import { which, run, vmProcessAlive } from './util.js';
import { paths, allDisks, requireStopped, err409 } from './qemu-paths.js';
import { diskSnapshots } from './qemu-disks.js';
import { onDisk } from './durable.js';

// ---------- encryption ----------
async function requireNoSnapshots(id, what) {
  for (const d of allDisks(id)) {
    if ((await diskSnapshots(d.file)).length) throw err409(`Delete this VM's snapshots before you ${what} (they can't be carried over)`);
  }
}

function requireTpmStopped(p) {
  // said now, not after the disks have been copied
  if (fs.existsSync(path.join(p.tpmDir, 'tpm2-00.permall')) && !which('swtpm_ioctl')) throw err409('Changing the encryption of a VM with a TPM needs swtpm_ioctl (brew install swtpm)');
  if (vmProcessAlive(p.tpmPid, path.basename(p.dir))) throw err409('The VM\'s TPM is still running. Try again in a moment.');
}

/**
 * Re-write every disk: plain -> encrypted (toPw) or encrypted -> plain (toPw = null). The copies can take
 * long, so everything else (the TPM, then the disks) only changes over when they're all there:
 * a runner that stops halfway leaves the VM as it was.
 */
async function rewriteDisks(id, fromPw, toPw) {
  const { tpmDir } = paths(id);
  const img = which('qemu-img');
  const done = [];
  const from = fromPw ? crypt.secretFile(fromPw) : null;
  const to = toPw ? crypt.secretFile(toPw) : null;
  try {
    const kf = from ? crypt.imgKey(from.file, 'vmmfrom') : null;
    const kt = to ? crypt.imgKey(to.file, 'vmmto') : null;
    for (const d of allDisks(id)) {
      const tmp = `${d.file}.crypt`;
      fs.rmSync(tmp, { force: true });
      done.push({ file: d.file, tmp });
      await run(img, ['convert', ...(kf ? kf.objects : []), ...(kt ? kt.objects : []), '-O', 'qcow2', ...(kt ? kt.create : []), ...crypt.imgArgs(kf, d.file), tmp]);
      await onDisk(tmp);
    }
    await crypt.rekeyTpm(tpmDir, fromPw, toPw);
  } catch (e) {
    for (const x of done) fs.rmSync(x.tmp, { force: true });
    throw e;
  } finally {
    from?.remove();
    to?.remove();
  }
  for (const x of done) {
    fs.chmodSync(x.tmp, fs.statSync(x.file).mode & 0o777);
    fs.renameSync(x.tmp, x.file);
  }
}

/** Encrypt a shut-down VM's disks and TPM with `password`. */
export async function encrypt(id, password) {
  crypt.checkPassword(password);
  requireStopped(id, 'encrypt it');
  if (crypt.isEncrypted(id)) throw err409('This VM is already encrypted');
  const p = paths(id);
  requireTpmStopped(p);
  await requireNoSnapshots(id, 'encrypt it');
  fs.rmSync(p.snapDir, { recursive: true, force: true });
  await rewriteDisks(id, null, password);
  crypt.markEncrypted(id, true);
  crypt.remember(id, password);
  return { ok: true, ...crypt.info(id) };
}

/** Remove the encryption (the VM must be unlocked or `password` given). */
export async function decrypt(id, password = null) {
  requireStopped(id, 'remove its encryption');
  if (!crypt.isEncrypted(id)) return { ok: true, encrypted: false };
  const p = paths(id);
  requireTpmStopped(p);
  if (password) await crypt.unlock(id, p.disk, password);
  const pw = crypt.passwordFor(id);
  await requireNoSnapshots(id, 'remove its encryption');
  await rewriteDisks(id, pw, null);
  crypt.markEncrypted(id, false);
  crypt.forget(id);
  return { ok: true, encrypted: false, locked: false };
}

/** Change the password: adds the new key to every disk, then removes the old one. */
export async function changePassword(id, oldPw, newPw) {
  crypt.checkPassword(newPw);
  if (!crypt.isEncrypted(id)) throw err409('This VM is not encrypted');
  requireStopped(id, 'change its password', { allowSuspended: false });
  const p = paths(id);
  requireTpmStopped(p);
  if (!(await crypt.tryPassword(p.disk, oldPw || ''))) throw Object.assign(new Error('Wrong password'), { status: 403 });
  const img = which('qemu-img');
  const o = crypt.secretFile(oldPw);
  const n = crypt.secretFile(newPw);
  try {
    const ko = crypt.imgKey(o.file, 'vmmold');
    const kn = crypt.imgKey(n.file, 'vmmnew');
    for (const d of allDisks(id)) {
      await run(img, ['amend', ...ko.objects, ...kn.objects, '-o', 'encrypt.state=active,encrypt.new-secret=vmmnew', ...ko.open(d.file)]);
    }
    for (const d of allDisks(id)) {
      await run(img, ['amend', ...ko.objects, ...kn.objects, '-o', 'encrypt.state=inactive,encrypt.old-secret=vmmold', ...kn.open(d.file)]);
    }
  } finally {
    o.remove();
    n.remove();
  }
  await crypt.rekeyTpm(p.tpmDir, oldPw, newPw);
  crypt.remember(id, newPw);
  return { ok: true, ...crypt.info(id) };
}

export const unlock = (id, password) => crypt.unlock(id, paths(id).disk, password);
export const lock = (id) => crypt.lock(id);
