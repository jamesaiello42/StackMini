// VM encryption (like VMware's "Encrypt" and VirtualBox's disk encryption).
//
// Every disk of an encrypted VM is a LUKS-encrypted qcow2 (AES-256-XTS), and its TPM state is
// encrypted by swtpm with a key derived from the same password. The password is never written
// to the VM's folder: the runner keeps it in memory once the VM is unlocked (until "Lock" or
// until the runner restarts), and hands it to qemu-img / QEMU / swtpm through a short-lived
// 0600 file that is deleted as soon as they've read it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { run, which, vmDir, sleep } from './util.js';

export const KEY_ID = 'vmmkey';
const MARKER = 'encryption.json';
const keys = new Map(); // vm id -> password (memory only)

const err = (msg, status) => Object.assign(new Error(msg), { status });

export function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 256) throw err('The password must be 8 to 256 characters', 400);
  if (/[\r\n\0]/.test(pw)) throw err("The password can't contain line breaks", 400);
  return pw;
}

export const isEncrypted = (id) => fs.existsSync(path.join(vmDir(id), MARKER));
export const isUnlocked = (id) => keys.has(id);
export const info = (id) => (isEncrypted(id) ? { encrypted: true, locked: !keys.has(id) } : { encrypted: false, locked: false });

export function markEncrypted(id, on) {
  const f = path.join(vmDir(id), MARKER);
  if (on) fs.writeFileSync(f, JSON.stringify({ disks: 'luks (aes-256-xts)', tpm: 'aes-256-cbc', since: new Date().toISOString() }, null, 2));
  else fs.rmSync(f, { force: true });
}

/** A 0600 file holding `pw`, in a private temp folder. Remove it with the returned function. */
export function secretFile(pw, dir = null) {
  const base = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-key-'));
  const f = path.join(base, `.key-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(f, pw, { mode: 0o600 });
  return { file: f, remove: () => { try { fs.rmSync(f, { force: true }); if (!dir) fs.rmdirSync(base); } catch {} } };
}

const esc = (s) => String(s).replace(/,/g, ',,');

/**
 * qemu-img arguments for one key: `objects` go first, `open(file)` names an existing
 * encrypted image, `create` makes the output of create/convert encrypted.
 */
export function imgKey(file, id = KEY_ID) {
  return {
    objects: ['--object', `secret,id=${id},file=${esc(file)}`],
    open: (img) => ['--image-opts', `driver=qcow2,file.filename=${esc(img)},encrypt.key-secret=${id}`],
    create: ['-o', `encrypt.format=luks,encrypt.key-secret=${id}`],
  };
}

/** The unlocked VM's password, or a "locked" error. */
export function passwordFor(id) {
  if (!keys.has(id)) throw err('This VM is encrypted and locked. Unlock it with its password first.', 423);
  return keys.get(id);
}

/**
 * Run fn(k) with the VM's key: k is null for a VM that isn't encrypted, else an imgKey()
 * plus `file` (the secret file) and `password`. The secret file is removed afterwards.
 */
export async function withKey(id, fn, { password = null } = {}) {
  if (!isEncrypted(id) && !password) return fn(null);
  const pw = password || passwordFor(id);
  const s = secretFile(pw);
  try {
    return await fn({ ...imgKey(s.file), file: s.file, password: pw });
  } finally {
    s.remove();
  }
}

/** Arguments that name `file` for qemu-img: plain, or with the key when encrypted. */
export const imgArgs = (k, file) => (k ? k.open(file) : [file]);

/** Does `pw` open the encrypted image `file`? */
export async function tryPassword(file, pw) {
  const s = secretFile(pw);
  try {
    const k = imgKey(s.file);
    await run(which('qemu-img'), ['check', '-U', '-q', ...k.objects, ...k.open(file)]);
    return true;
  } catch (e) {
    if (/Invalid password|cannot unlock/i.test(e.message)) return false;
    // check reports leaks etc. with exit 2/3: the key worked
    if (e.code === 2 || e.code === 3) return true;
    throw e;
  } finally {
    s.remove();
  }
}

export async function unlock(id, diskFile, pw) {
  if (!isEncrypted(id)) return { ok: true, encrypted: false };
  if (typeof pw !== 'string' || !pw) throw err('Enter the password', 400);
  if (!(await tryPassword(diskFile, pw))) {
    await sleep(1000); // slow down guessing
    throw err('Wrong password', 403);
  }
  keys.set(id, pw);
  return { ok: true, encrypted: true, locked: false };
}

export function lock(id) {
  keys.delete(id);
  return { ok: true, ...info(id) };
}

export const remember = (id, pw) => keys.set(id, pw);
export const forget = (id) => keys.delete(id);

// ---------- TPM state ----------
/** swtpm arguments that encrypt the TPM state with the key in `file` (removed once read). */
export const swtpmKeyArgs = (file) => ['--key', `pwdfile=${file},mode=aes-256-cbc,remove=true`];

/**
 * Re-encrypt a TPM state folder: read it with `fromPw` (null = not encrypted) and write it to
 * a fresh folder with `toPw` (null = not encrypted), then swap the folders.
 */
export async function rekeyTpm(tpmDir, fromPw, toPw) {
  if (!fs.existsSync(tpmDir) || !fs.readdirSync(tpmDir).some((f) => f.startsWith('tpm2-'))) return false;
  const swtpm = which('swtpm');
  const ioctl = which('swtpm_ioctl');
  if (!swtpm || !ioctl) throw err('Changing the encryption of a VM with a TPM needs swtpm_ioctl (brew install swtpm)', 409);
  const work = fs.mkdtempSync(path.join(path.dirname(tpmDir), '.tpm-rekey-'));
  fs.chmodSync(work, 0o700);
  const ctrl = path.join(work, 'ctrl.sock');
  const blob = path.join(work, 'permanent.blob');
  const out = path.join(work, 'state');
  fs.mkdirSync(out, { mode: 0o700 });
  const startTpm = async (dir, pw) => {
    fs.rmSync(ctrl, { force: true });
    const extra = [];
    let s = null;
    if (pw) { s = secretFile(pw, work); extra.push(...swtpmKeyArgs(s.file)); }
    try {
      await run(swtpm, ['socket', '--tpm2', '--tpmstate', `dir=${dir}`, '--ctrl', `type=unixio,path=${ctrl}`, '--daemon', '--flags', 'startup-clear', ...extra]);
    } finally { s?.remove(); }
    for (let i = 0; i < 50 && !fs.existsSync(ctrl); i++) await sleep(100);
  };
  try {
    await startTpm(tpmDir, fromPw);
    try {
      await run(ioctl, ['--unix', ctrl, '--save', 'permanent', blob]);
    } catch (e) {
      await run(ioctl, ['--unix', ctrl, '-s']).catch(() => {});
      throw err(fromPw ? "The TPM state couldn't be read with this password" : `The TPM state couldn't be read: ${e.message}`, 409);
    }
    await run(ioctl, ['--unix', ctrl, '-s']).catch(() => {});
    await startTpm(out, toPw);
    await run(ioctl, ['--unix', ctrl, '--stop']);
    await run(ioctl, ['--unix', ctrl, '--load', 'permanent', blob]);
    await run(ioctl, ['--unix', ctrl, '-s']);
    for (let i = 0; i < 30 && fs.existsSync(ctrl); i++) await sleep(100);
    fs.rmSync(blob, { force: true });
    const old = `${tpmDir}.old`;
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(tpmDir, old);
    fs.renameSync(out, tpmDir);
    fs.rmSync(old, { recursive: true, force: true });
    return true;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
