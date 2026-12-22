// The last look before a picture is saved: does the page show anything about this computer or its
// user? The pictures are made from made-up machines, so nothing should ever be found. This is for
// the day a change to StackMini puts something real on a page.
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { HOME } from './demo-machines.mjs';

const ask = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
// names that say nothing about anyone, and are on StackMini's pages or in the demo anyway
const EVERYDAY = new Set(['root', 'admin', 'user', 'demo', 'dev', 'me', 'mac', 'vm', 'runner', 'node', 'ubuntu', 'linux', 'docker', 'localhost', 'server', 'host', 'home', 'test']);

/** [[what it is, the text]] of this computer. */
export function aboutThisComputer() {
  const names = [os.hostname(), ...(process.platform === 'darwin' ? ['ComputerName', 'LocalHostName', 'HostName'].map((k) => ask('scutil', ['--get', k])) : [])];
  const addresses = Object.values(os.networkInterfaces()).flat().filter((a) => !a.internal);
  return [
    ...names.flatMap((n) => [n, n.split('.')[0]]).map((n) => ["this computer's name", n]),
    ['your user name', os.userInfo().username],
    ['your name', process.platform === 'darwin' ? ask('id', ['-F']) : ''],
    ['your name', ask('git', ['config', 'user.name'])],
    ['your e-mail address', ask('git', ['config', 'user.email'])],
    ['your home folder', os.homedir()],
    ...addresses.flatMap((a) => [["this computer's network address", a.address.split('%')[0]], ["this computer's network card", a.mac]]),
  ].filter(([, t], i, all) => t.length > 2 && !EVERYDAY.has(t.toLowerCase()) && t !== '/root' && t !== '00:00:00:00:00:00' && all.findIndex((x) => x[1] === t) === i);
}

// what StackMini's own pages use as examples
const EXAMPLE_FOLDERS = [HOME, '/home/demo', '/Users/Shared', '/Users/you'];
const EXAMPLE_ADDRESS = /^(127\.|0\.0\.0\.0$|255\.|10\.0\.2\.|10\.10\.0\.[12]$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
const PATTERNS = [
  ['a network address', /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g, (t) => EXAMPLE_ADDRESS.test(t)],
  ['an e-mail address', /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi, (t) => /@example\.(com|org|net)$/i.test(t)],
  ['a home folder', /\/(?:Users|home)\/[\w.-]+/g, (t) => EXAMPLE_FOLDERS.includes(t)],
  ['an API token', /\bvmm_[\w-]{20,}/g, () => false],
];

/** What in this text is private: a list of kinds, without the text itself, because logs get shared too. */
export function privateIn(text, mine = aboutThisComputer()) {
  const plain = text.replace(/[’‘]/g, "'").toLowerCase();
  const found = [];
  for (const [what, word] of mine) {
    const w = word.replace(/[’‘]/g, "'").toLowerCase();
    // a whole word: a user called "ann" is not in "channel"
    for (let i = plain.indexOf(w); i >= 0; i = plain.indexOf(w, i + 1)) {
      if (!/[\p{L}\p{N}]/u.test(plain[i - 1] || ' ') && !/[\p{L}\p{N}]/u.test(plain[i + w.length] || ' ')) { found.push(what); break; }
    }
  }
  for (const [what, re, fine] of PATTERNS) if ([...text.matchAll(re)].some((m) => !fine(m[0]))) found.push(what);
  return [...new Set(found)];
}
