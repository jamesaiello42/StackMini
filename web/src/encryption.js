// Encrypted VMs: unlock, lock, encrypt, decrypt and change the password.
import express from 'express';
import { LONG, saveDb, runner, wrap, bad, audit, qemuVmFor } from './core.js';
import { withStatus } from './provision.js';

export const encryptionRoutes = express.Router();

// ---------- encryption (QEMU VMs: disks + TPM, password to unlock) ----------
const pwOf = (v) => (typeof v === 'string' ? v : '');
encryptionRoutes.post('/api/vms/:id/unlock', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  await runner('POST', `/api/vms/${vm.id}/unlock`, { password: pwOf(req.body?.password) });
  res.json(await withStatus(vm));
}));
encryptionRoutes.post('/api/vms/:id/lock', wrap(async (req, res) => {
  const vm = qemuVmFor(req, { template: true });
  await runner('POST', `/api/vms/${vm.id}/lock`, {});
  res.json(await withStatus(vm));
}));
encryptionRoutes.post('/api/vms/:id/encrypt', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const password = pwOf(req.body?.password);
  if (password.length < 8) throw bad('The password must be at least 8 characters');
  if (password !== pwOf(req.body?.confirm)) throw bad("The passwords don't match");
  await runner('POST', `/api/vms/${vm.id}/encrypt`, { password }, LONG);
  audit(req, 'encrypt', vm);
  // the disks were rewritten as full copies: a linked clone no longer needs its template
  if (vm.baseTemplate) vm.baseTemplate = null;
  vm.encrypted = true;
  saveDb();
  res.json(await withStatus(vm));
}));
encryptionRoutes.post('/api/vms/:id/decrypt', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  await runner('POST', `/api/vms/${vm.id}/decrypt`, { password: pwOf(req.body?.password) || null }, LONG);
  audit(req, 'decrypt', vm);
  vm.encrypted = false;
  saveDb();
  res.json(await withStatus(vm));
}));
encryptionRoutes.post('/api/vms/:id/password', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  const b = req.body || {};
  if (pwOf(b.newPassword).length < 8) throw bad('The new password must be at least 8 characters');
  if (pwOf(b.newPassword) !== pwOf(b.confirm)) throw bad("The new passwords don't match");
  await runner('POST', `/api/vms/${vm.id}/password`, { oldPassword: pwOf(b.oldPassword), newPassword: pwOf(b.newPassword) }, LONG);
  audit(req, 'password-change', vm);
  res.json(await withStatus(vm));
}));
