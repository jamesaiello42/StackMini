// File-check templates: the VMs that the sandbox's file checks start throwaway copies of.
//
// Set one up like any VM (Windows or Linux) while it has internet, install the QEMU guest agent
// and what the files you'll test need, then ask for a readiness check while it runs. Shut it
// down and "Make test template": it becomes a template that is isolated for good, so every
// copy made from it is isolated too (no network to the Mac, LAN or internet; nothing shared).
import express from 'express';
import { db, saveDb, runner, wrap, bad, findVm, qemuVmFor } from './core.js';
import { validateVm } from './vm-fields.js';
import { withStatus } from './provision.js';

export const checkTemplateRoutes = express.Router();

export const checkTemplates = () => db.vms.filter((v) => v.checkTemplate && v.template && !v.pending);

checkTemplateRoutes.get('/api/check-templates', wrap(async (req, res) => {
  res.json(checkTemplates().map((t) => ({ id: t.id, name: t.name, os: t.os, arch: t.arch, readiness: t.checkReadiness || null })));
}));

// while the VM runs: what's ready and what's missing (the result is kept for the template)
checkTemplateRoutes.get('/api/vms/:id/check-readiness', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  if (!['windows', 'linux'].includes(vm.os)) throw bad('File checks run in Windows or Linux VMs');
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=qemu`);
  if (!st.running) throw bad('Start the VM first: the check asks the guest agent inside it', 409);
  const r = await runner('GET', `/api/vms/${vm.id}/check-readiness`, null, 90000);
  vm.checkReadiness = { ...r, checkedAt: new Date().toISOString() };
  saveDb();
  res.json(vm.checkReadiness);
}));

// Windows signs in by itself from the next start, so a file's windows show in the screenshots.
// It stores the account's password in the VM: the runner checks the password before it does.
checkTemplateRoutes.post('/api/vms/:id/auto-signin', wrap(async (req, res) => {
  const vm = qemuVmFor(req);
  if (vm.os !== 'windows') throw bad('Auto sign-in is for Windows VMs');
  const off = req.body?.off === true;
  const fromSetup = !off && req.body?.fromSetup === true; // the account StackMini made at install
  const { user, password } = req.body || {};
  if (!off && !fromSetup && (typeof user !== 'string' || !user.trim() || user.length > 20)) throw bad('Give the name of a local Windows account');
  if (!off && !fromSetup && (typeof password !== 'string' || password.length > 127)) throw bad("Give that account's password (empty if it has none)");
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=qemu`);
  if (!st.running) throw bad('Start the VM first: the guest agent inside it turns auto sign-in on', 409);
  const r = await runner('POST', `/api/vms/${vm.id}/auto-signin`, off ? { off: true } : fromSetup ? { fromSetup: true } : { user: user.trim(), password }, 90000);
  // the saved readiness no longer says what's true: check again before making a template
  if (vm.checkReadiness) { delete vm.checkReadiness; saveDb(); }
  res.json(r);
}));

checkTemplateRoutes.post('/api/vms/:id/check-template', wrap(async (req, res) => {
  const vm = findVm(req.params.id);
  if (!vm) throw bad('not found', 404);
  if (vm.pending) throw bad('This VM is still being set up', 409);
  if (vm.engine !== 'qemu' || !['windows', 'linux'].includes(vm.os)) throw bad('A test template is a Windows or Linux QEMU VM');
  if (vm.checkTemplate && vm.template) return res.json(await withStatus(vm));
  if (vm.template) throw bad('Turn the template back into a VM first, then make it a test template', 409);
  if (!vm.checkReadiness?.ready) throw bad('Run the readiness check while the VM runs first: it must find the guest agent', 409);
  if (db.vms.some((v) => v.baseTemplate === vm.id)) throw bad('Other VMs are linked to this one', 409);
  const st = await runner('GET', `/api/vms/${vm.id}/status?engine=qemu`);
  if (st.running) throw bad('Shut the VM down first', 409);
  // isolated for good (network off, nothing shared), then a template; copies inherit both
  const next = validateVm({ isolated: true }, vm);
  await runner('POST', `/api/vms/${vm.id}/template?engine=qemu`, { on: true });
  Object.assign(vm, next, {
    template: true, checkTemplate: true, autostart: false, power: null, bootFromCd: false,
    backup: { ...(vm.backup || {}), schedule: 'off' },
    tags: [...new Set([...(vm.tags || []), 'test-template'])],
  });
  saveDb();
  res.json(await withStatus(vm));
}));
