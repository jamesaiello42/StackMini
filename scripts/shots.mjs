#!/usr/bin/env node
// Takes screenshots and demo GIFs of StackMini with made-up machines, so nothing of yours is in them.
//
//   node scripts/shots.mjs                          what there is to take
//   node scripts/shots.mjs dashboard phone          these pictures
//   node scripts/shots.mjs demo                     this recording (.gif)
//   node scripts/shots.mjs all                      every picture and recording
//   node scripts/shots.mjs picture NAME STEPS       a picture of anything else
//   node scripts/shots.mjs gif NAME STEPS           a recording of anything else
//
//   --out FOLDER   where they go; without it, the folder shots/ in the project, which git ignores
//
// Steps, in the order they happen (--phone first, for a phone):
//   node scripts/shots.mjs picture new-snapshot --open vm:web-server --click "text=Take snapshot"
//
// It needs Chrome, Chromium, Edge or Brave and the web app's packages. It starts no VMs, never talks
// to the StackMini that runs on this computer, and deletes its scratch folder when it's done.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PICTURES, RECORDINGS } from './shots/scenes.mjs';
import { STEPS, openStudio } from './shots/studio.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What the command line asks for: { out, jobs: [{ name, film, steps }] }. No jobs: show the list. */
export function readArgs(args) {
  const words = [...args];
  let out = path.join(ROOT, 'shots');
  const at = words.indexOf('--out');
  if (at >= 0) {
    if (!words[at + 1] || words[at + 1].startsWith('--')) throw new Error('--out needs a folder');
    out = path.resolve(words[at + 1]);
    words.splice(at, 2);
  }
  if (words[0] === 'picture' || words[0] === 'gif') {
    const [kind, name, ...rest] = words;
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(name || '')) throw new Error(`Give the ${kind} a name first, with letters, digits and dashes: ${kind} my-${kind} --open "#/"`);
    const steps = [];
    while (rest.length) {
      const step = rest.shift().replace(/^--/, '');
      if (!Object.hasOwn(STEPS, step)) throw new Error(`There is no step --${step}. There are: ${Object.keys(STEPS).map((s) => `--${s}`).join(', ')}`);
      const [needs, what] = STEPS[step];
      if (rest.length < needs) throw new Error(`--${step} needs ${what}`);
      steps.push([step, ...rest.splice(0, needs)]);
    }
    if (!steps.some(([s]) => s === 'open')) throw new Error('Say which page: --open "#/"');
    return { out, jobs: [{ name, film: kind === 'gif', steps }] };
  }
  const names = words.includes('all') ? [...Object.keys(PICTURES), ...Object.keys(RECORDINGS)] : [...new Set(words)];
  return { out, jobs: names.map((name) => {
    const film = Object.hasOwn(RECORDINGS, name);
    if (!film && !Object.hasOwn(PICTURES, name)) throw new Error(`There is no picture or recording called "${name}". Run node scripts/shots.mjs to see them all.`);
    return { name, film, steps: (film ? RECORDINGS : PICTURES)[name][1] };
  }) };
}

function list() {
  const lines = (all) => Object.entries(all).map(([name, [what]]) => `  ${name.padEnd(18)}${what}`).join('\n');
  return `Pictures:\n${lines(PICTURES)}\n\nRecordings:\n${lines(RECORDINGS)}\n\nSteps for your own (node scripts/shots.mjs picture NAME --open "#/" …):\n${
    Object.entries(STEPS).map(([name, [, what]]) => `  ${`--${name}`.padEnd(18)}${what}`).join('\n')}`;
}

async function main() {
  const { out, jobs } = readArgs(process.argv.slice(2));
  if (!jobs.length) { console.log(list()); return; }
  const studio = await openStudio();
  try {
    fs.mkdirSync(out, { recursive: true });
    for (const { name, film, steps } of jobs) {
      let made;
      try { made = await studio[film ? 'recording' : 'picture'](steps); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
      const file = path.join(out, `${name}.${film ? 'gif' : 'png'}`);
      fs.writeFileSync(file, made);
      console.log(`${path.relative(process.cwd(), file)}  ${Math.round(made.length / 1024)} KB`);
    }
  } finally { await studio.close(); }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
