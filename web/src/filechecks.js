// File checks: upload a file you don't trust; the runner opens it in a throwaway, isolated copy
// of a test template, takes screenshots while it runs, and deletes the VM (runner/src/filecheck.js).
import express from 'express';
import { db, runner, runnerStream, wrap, bad, specFor, audit } from './core.js';
import { checkTemplates } from './check-templates.js';

export const fileCheckRoutes = express.Router();

const LIVE = ['booting', 'copying', 'running']; // the check's VM has a screen

const runId = (req) => {
  if (!/^fck[a-f0-9]{8}$/.test(req.params.id)) throw bad('bad run id');
  return req.params.id;
};

fileCheckRoutes.get('/api/filechecks', wrap(async (req, res) => res.json(await runner('GET', '/api/filechecks'))));
fileCheckRoutes.get('/api/filechecks/:id', wrap(async (req, res) => res.json(await runner('GET', `/api/filechecks/${runId(req)}`))));
fileCheckRoutes.get('/api/filechecks/:id/log', wrap(async (req, res) => res.json(await runner('GET', `/api/filechecks/${runId(req)}/log`))));
fileCheckRoutes.get('/api/filechecks/:id/shots/:n', wrap(async (req, res) => {
  if (!/^\d{1,3}$/.test(req.params.n)) throw bad('bad screenshot number');
  await runnerStream('GET', `/api/filechecks/${runId(req)}/shots/${req.params.n}`, null, res);
}));
// everything the check's own page shows, asked again every other second
fileCheckRoutes.get('/api/filechecks/:id/live', wrap(async (req, res) => res.json(await runner('GET', `/api/filechecks/${runId(req)}/live`))));
// someone clicked or typed in its screen: StackMini's own mouse and keys stop
fileCheckRoutes.post('/api/filechecks/:id/takeover', wrap(async (req, res) => res.json(await runner('POST', `/api/filechecks/${runId(req)}/takeover`, {}))));
fileCheckRoutes.post('/api/filechecks/:id/cancel', wrap(async (req, res) => res.json(await runner('POST', `/api/filechecks/${runId(req)}/cancel`, {}))));
fileCheckRoutes.post('/api/filechecks/:id/time', wrap(async (req, res) => {
  const { addSec, finish } = req.body || {};
  res.json(await runner('POST', `/api/filechecks/${runId(req)}/time`, finish === true ? { finish: true } : { addSec }));
}));
/**
 * What console.html needs to show a check's live screen. Only the picture, the mouse and the keys:
 * no clipboard, files, USB or sound between this computer and the file. (Its WebSocket is
 * /ws/filecheck/:id, see checkUpgrade in console.js.)
 */
fileCheckRoutes.get('/api/filechecks/:id/console', wrap(async (req, res) => {
  const run = await runner('GET', `/api/filechecks/${runId(req)}`);
  const live = LIVE.includes(run.state);
  const st = live ? await runner('GET', `/api/vms/${run.id}/status?engine=qemu`) : {};
  res.json({
    ready: !!st.consoleReady, running: !!st.running, over: !!run.final, name: `Sandbox: ${run.fileName}`, engine: 'qemu',
    monitors: 1, audio: false, audioOff: false, clipboard: false, files: false, usb: false, resize: false, textConsole: false,
  });
}));
fileCheckRoutes.delete('/api/filechecks/:id', wrap(async (req, res) => res.json(await runner('DELETE', `/api/filechecks/${runId(req)}`))));

/**
 * Start a check: PUT /api/filechecks?template=ID&name=FILE&durationSec=300&network=none|fakenet&handsOn=1
 * with the file as the body. handsOn: someone will use its live screen, so StackMini leaves the mouse and keys alone. The file goes straight through to the runner.
 */
fileCheckRoutes.put('/api/filechecks', wrap(async (req, res) => {
  const tpls = checkTemplates();
  const tpl = tpls.find((t) => t.id === req.query.template) || (tpls.length === 1 && !req.query.template ? tpls[0] : null);
  if (!tpl) throw bad(tpls.length ? 'Pick a test template' : 'Make a test template first (Sandbox page → Test templates)');
  const network = req.query.network === 'fakenet' ? 'fakenet' : 'none';
  const helper = network === 'fakenet' ? db.vms.find((v) => v.fakenet) : null;
  if (network === 'fakenet') {
    if (helper?.fakenet?.stage !== 'ready') throw bad('Set up the fake internet first (Sandbox page → Fake internet)', 409);
    const st = await runner('GET', `/api/vms/${helper.id}/status?engine=qemu`);
    if (!st.running) await runner('POST', `/api/vms/${helper.id}/start`, specFor(helper), 120000);
  }
  const run = await runner('POST', '/api/filechecks', {
    template: { id: tpl.id, name: tpl.name, spec: specFor(tpl) },
    fileName: String(req.query.name || 'file').slice(0, 200),
    durationSec: req.query.durationSec, network, handsOn: req.query.handsOn === '1',
    fakenetHelper: helper?.id || null,
  });
  audit(req, 'filecheck', tpl, { run: run.id, network });
  await runnerStream('PUT', `/api/filechecks/${run.id}/file`, req, res);
}));
