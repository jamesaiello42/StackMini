// Sandbox: runs code in a throwaway VM.
import express from 'express';
import { db, saveDb, findVm, runner, specFor, wrap, bad } from './core.js';

export const sandboxRoutes = express.Router();

// ---------- sandbox: test code in a throwaway VM ----------
// isolated templates (file-check templates) can't have the internet a test run may need
const sandboxTemplates = () => db.vms.filter((v) => v.template && v.engine === 'qemu' && ['linux', 'other'].includes(v.os) && !v.pending && !v.isolated);
const sandboxUser = (tpl) => tpl.cloudInit?.username || (tpl.cloudInit ? 'dev' : 'root');

export async function refuseIfSandboxBusy(tpl) {
  const runs = await runner('GET', `/api/sandbox/runs?template=${tpl.id}`).catch(() => []);
  if (runs.some((r) => !r.final)) throw bad('Sandbox runs are using this template right now. Wait for them to finish or cancel them.', 409);
  const checks = await runner('GET', '/api/filechecks').catch(() => []);
  if (Array.isArray(checks) && checks.some((r) => !r.final && r.template?.id === tpl.id)) {
    throw bad('A file check is using this template right now. Wait for it to finish or cancel it.', 409);
  }
}

/** A run that kept its VM: add that VM to the Machines page (once). */
function adoptKept(run) {
  const k = run.keptVm;
  if (!k || findVm(k.id)) return;
  const tpl = findVm(run.template.id);
  db.vms.push({
    id: k.id, name: k.name, engine: 'qemu', os: k.spec.os || 'linux', arch: k.spec.arch, cpus: k.spec.cpus, memoryMB: k.spec.memoryMB,
    diskGB: k.spec.diskGB, firmware: k.spec.firmware, tpm: k.spec.tpm, ...(typeof k.spec.secureBoot === 'boolean' ? { secureBoot: k.spec.secureBoot } : {}), nic: k.spec.nic, display: k.spec.display,
    diskBus: k.spec.diskBus, cdBus: k.spec.cdBus, disks: structuredClone(tpl?.disks || []), cloudInit: k.spec.cloudInit, portForwards: [], shares: [], usb: [],
    // it held untrusted code, so it stays without any network, also when its run had internet
    clipboard: false, audio: 'off', bootFromCd: false, autostart: false,
    isolated: true, network: { mode: 'none' },
    baseTemplate: run.template.id, template: false, tags: ['sandbox', 'isolated'], backup: { schedule: 'off' },
    notes: `Kept from sandbox run ${run.id} (${run.state}).\nCommand: ${run.command}\nThe project is in /work.`,
    createdAt: new Date().toISOString(),
  });
  saveDb();
}

async function syncSandbox() {
  const runs = await runner('GET', '/api/sandbox/runs').catch(() => null);
  if (!Array.isArray(runs)) return null;
  runs.forEach(adoptKept);
  return runs;
}
setInterval(() => syncSandbox().catch(() => {}), 10000).unref();

sandboxRoutes.get('/api/sandbox/templates', (req, res) => {
  res.json(sandboxTemplates().map((t) => ({ id: t.id, name: t.name, user: sandboxUser(t), default: t.id === db.settings.sandboxTemplate })));
});

function sandboxRequest(b) {
  const tpls = sandboxTemplates();
  const want = b.template;
  // the default may be deleted, or a VM again, since it was chosen
  const tpl = want ? tpls.find((t) => t.id === want || t.name === want) : tpls.find((t) => t.id === db.settings.sandboxTemplate) || tpls[0];
  if (!tpl) {
    throw bad(want ? `No Linux template called "${want}". Templates: ${tpls.map((t) => t.name).join(', ') || 'none'}`
      : 'Make a Linux template first: Quick create Ubuntu, install your tools (git, node, python…), shut it down, then "Make template…".', 400);
  }
  return {
    template: { id: tpl.id, name: tpl.name, spec: specFor(tpl) }, user: sandboxUser(tpl),
    source: b.source, command: b.command, timeoutSec: b.timeoutSec, network: b.network, keep: b.keep, label: b.label,
  };
}

sandboxRoutes.post('/api/sandbox/runs', wrap(async (req, res) => {
  res.json(await runner('POST', '/api/sandbox/runs', sandboxRequest(req.body || {}), 60000));
}));
sandboxRoutes.get('/api/sandbox/runs', wrap(async (req, res) => res.json(await syncSandbox() || [])));
sandboxRoutes.get('/api/sandbox/runs/:id', wrap(async (req, res) => {
  const run = await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`);
  adoptKept(run);
  res.json(run);
}));
sandboxRoutes.get('/api/sandbox/runs/:id/log', wrap(async (req, res) => {
  res.json(await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}/log?from=${parseInt(req.query.from, 10) || 0}`));
}));
sandboxRoutes.post('/api/sandbox/runs/:id/cancel', wrap(async (req, res) => {
  res.json(await runner('POST', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}/cancel`, {}));
}));
sandboxRoutes.post('/api/sandbox/runs/:id/rerun', wrap(async (req, res) => {
  const old = await runner('GET', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`);
  if (!sandboxTemplates().some((t) => t.id === old.template.id)) throw bad(`The template of this run (${old.template.name}) isn't there any more. Start a new run with another one.`, 409);
  const body = { template: old.template.id, source: old.source, command: old.command, timeoutSec: old.timeoutSec, network: old.network, keep: old.keep, label: old.label };
  res.json(await runner('POST', '/api/sandbox/runs', sandboxRequest(body), 60000));
}));
sandboxRoutes.delete('/api/sandbox/runs/:id', wrap(async (req, res) => {
  res.json(await runner('DELETE', `/api/sandbox/runs/${encodeURIComponent(req.params.id)}`));
}));
sandboxRoutes.put('/api/sandbox/settings', wrap(async (req, res) => {
  const id = req.body?.template || null;
  if (id && !sandboxTemplates().some((t) => t.id === id)) throw bad('Not a Linux template');
  db.settings.sandboxTemplate = id || undefined;
  saveDb();
  res.json({ ok: true, template: id });
}));
