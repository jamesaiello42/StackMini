#!/usr/bin/env node
// vmm-sandbox: run a command on the current folder in a throwaway StackMini sandbox VM.
// Prints the output as it runs and exits with the command's exit code, so AI coding tools
// (and you) can use it as a safe test command. Needs Node 18+ and nothing else.
//
//   export VMM_URL=http://localhost:8080 VMM_TOKEN=vmm_…
//   node vmm-sandbox.mjs [options] -- <command…>
//
// Options:
//   --template NAME     sandbox template (default: the one set in StackMini, or the first)
//   --dir PATH          project folder (default: the current folder)
//   --git URL           clone this repository instead of copying a folder
//   --ref REF           branch, tag or commit for --git
//   --internet          let the VM use the internet, e.g. for npm ci (off unless you ask; --git needs it)
//   --timeout SECONDS   time limit (default 900)
//   --keep MODE         keep the VM: never (default), on-failure, always
//   --quiet             only print the command's output
//
// One quoted text is run as a shell line ("npm ci && npm test"); separate words stay the words they are.
//
// Exit codes: the command's own exit code; 124 on timeout; 125 if the sandbox itself failed.
import path from 'node:path';

const usage = () => {
  process.stderr.write('usage: vmm-sandbox [--template NAME] [--dir PATH | --git URL [--ref REF]] [--internet] [--timeout SEC] [--keep never|on-failure|always] [--quiet] -- <command…>\n');
  process.exit(125);
};

const commandOf = (words) => (words.length === 1 ? words[0] : words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' '));

const argv = process.argv.slice(2);
const opts = { dir: process.cwd(), network: 'none', timeoutSec: 900, keep: 'never' };
let command = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const val = () => (i + 1 < argv.length ? argv[++i] : usage());
  if (a === '--') { command = commandOf(argv.slice(i + 1)); break; }
  else if (a === '--template') opts.template = val();
  else if (a === '--dir') opts.dir = path.resolve(val());
  else if (a === '--git') opts.git = val();
  else if (a === '--ref') opts.ref = val();
  else if (a === '--internet') opts.network = 'internet';
  else if (a === '--no-internet') opts.network = 'none'; // how it is anyway; older scripts still pass it
  else if (a === '--timeout') opts.timeoutSec = parseInt(val(), 10);
  else if (a === '--keep') opts.keep = val();
  else if (a === '--quiet') opts.quiet = true;
  else if (a === '-h' || a === '--help') usage();
  else { command = commandOf(argv.slice(i)); break; }
}
if (!command) usage();
if (opts.git && opts.network === 'none') {
  process.stderr.write('vmm-sandbox: --git needs the internet to clone the repository in the VM: add --internet\n');
  process.exit(125);
}

const base = (process.env.VMM_URL || 'http://localhost:8080').replace(/\/$/, '');
const token = process.env.VMM_TOKEN;
if (!token) {
  process.stderr.write('vmm-sandbox: set VMM_TOKEN to an API token (StackMini → Settings & API)\n');
  process.exit(125);
}
if (process.env.VMM_INSECURE === '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // self-signed HTTPS

const info = (msg) => { if (!opts.quiet) process.stderr.write(`\x1b[2m[sandbox] ${msg}\x1b[0m\n`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Ends only when whoever reads the output has all of it: process.exit alone cuts it off at 64 KB. */
async function finish(code) {
  for (const s of [process.stdout, process.stderr]) await new Promise((r) => s.write('', r));
  process.exit(code);
}

async function ask(method, url, body) {
  let res;
  try {
    res = await fetch(base + url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-vmm': '1' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw Object.assign(new Error(`can't reach StackMini at ${base}: ${e.cause?.message || e.message}`), { away: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { away: res.status >= 502 });
  return data;
}
/** Asks about the run. It goes on while StackMini restarts, so that alone doesn't end this. */
async function api(method, url, body) {
  for (let tries = 1; ; tries++) {
    try { return await ask(method, url, body); } catch (e) {
      if (method !== 'GET' || !e.away || tries === 30) throw e;
      if (tries === 1) info(`${e.message}; trying again`);
      await wait(2000);
    }
  }
}

let run = null;
let stopping = false;
process.on('SIGINT', async () => {
  if (!run || stopping) process.exit(130);
  stopping = true;
  info('cancelling…');
  await api('POST', `/api/sandbox/runs/${run.id}/cancel`).catch(() => {});
});

try {
  run = await api('POST', '/api/sandbox/runs', {
    template: opts.template, command, timeoutSec: opts.timeoutSec, network: opts.network, keep: opts.keep,
    source: opts.git ? { type: 'git', url: opts.git, ref: opts.ref } : { type: 'folder', path: opts.dir },
    label: opts.git ? opts.git : path.basename(opts.dir),
  });
  info(`run ${run.id} on template "${run.template.name}" (${base}/#/sandbox)`);
  let from = 0;
  let inCommand = false;
  let ended = false;
  for (;;) {
    const log = await api('GET', `/api/sandbox/runs/${run.id}/log?from=${from}`);
    if (log.text) {
      from = log.next;
      // StackMini's own progress lines start with ▸; the rest is the command's output
      for (const line of log.text.split(/(?<=\n)/)) {
        if (line.startsWith('▸ ')) { info(line.slice(2).trimEnd()); if (line.startsWith('▸ Running as')) inCommand = true; }
        else if (inCommand) process.stdout.write(line);
      }
      if (log.next < log.size) continue;
    }
    run = await api('GET', `/api/sandbox/runs/${run.id}`);
    if (run.final && ended) break; // what was written until its end has been read too
    if (run.final) ended = true;
    else await wait(1000);
  }
  info(`${run.state}${run.exitCode != null ? ` (exit ${run.exitCode})` : ''} in ${run.durationSec ?? '?'} s`);
  if (run.state === 'failed' && run.network === 'none') info('this run had no internet; if the command downloads something, add --internet');
  if (run.state === 'passed') await finish(0);
  if (run.state === 'failed') await finish(run.exitCode || 1);
  if (run.state === 'timeout') await finish(124);
  if (run.state === 'cancelled') await finish(130);
  process.stderr.write(`vmm-sandbox: ${run.error || run.state}\n`);
  await finish(125);
} catch (e) {
  process.stderr.write(`vmm-sandbox: ${e.message}\n`);
  await finish(125);
}
