#!/usr/bin/env node
// Guardrails for coding assistants (Cline, Claude Code, Codex, local models) and for commits.
//
//   node scripts/guard.mjs before          may this edit or command run?   (Cline .clinerules/hooks/PreToolUse)
//   node scripts/guard.mjs after           did that edit break something?  (Cline .clinerules/hooks/PostToolUse)
//   node scripts/guard.mjs claude-before   the same for Claude Code          (.claude/settings.json PreToolUse)
//   node scripts/guard.mjs claude-after    the same for Claude Code          (.claude/settings.json PostToolUse)
//   node scripts/guard.mjs files           quick checks on all source files  (scripts/check.sh)
//   node scripts/guard.mjs commit          may this be committed?            (scripts/git-hooks/pre-commit)
//
// It stops the mistakes coding assistants really make here: replacing working code with
// "... rest of the code ...", deleting or skipping a failing test, adding packages, loosening
// security code, committing secrets, and running commands that erase VMs or uncommitted work.
//
// LOCKED FILE. Node's standard library only.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- what is locked ----------
// Anyone may read these. Changing them needs James, who can unlock them for an hour.
const GUARD = 'it is part of the guardrails';
const PACKAGES = "adding or changing packages needs James's OK";
const SECURITY = 'it protects logins, passwords, tokens or encrypted VMs';
const INSTALL = 'it installs or starts the services on the Mac';
const FIRMWARE = 'it is the checked firmware that Windows VMs boot';
export const LOCKED = {
  'AGENTS.md': GUARD,
  'CLAUDE.md': GUARD,
  'scripts/guard.mjs': GUARD,
  'scripts/check.sh': GUARD,
  'scripts/git-hooks/pre-commit': GUARD,
  '.clinerules/hooks/PreToolUse': GUARD,
  '.clinerules/hooks/PostToolUse': GUARD,
  '.claude/settings.json': GUARD,
  'runner/package.json': PACKAGES,
  'runner/package-lock.json': PACKAGES,
  'web/package.json': PACKAGES,
  'web/package-lock.json': PACKAGES,
  'web/src/security.js': SECURITY,
  'runner/src/crypt.js': SECURITY,
  'runner/src/fsbrowse.js': 'it decides which folders on the Mac the web page may see',
  'runner/firmware/aarch64-secboot-code.fd.gz': FIRMWARE,
  'runner/firmware/aarch64-ms-vars.fd.gz': FIRMWARE,
  'setup.sh': INSTALL,
  'runner/scripts/install-macos.sh': INSTALL,
  'docker-compose.yml': INSTALL,
  'web/Dockerfile': INSTALL,
  '.env.example': SECURITY,
  '.github/workflows/ci.yml': GUARD,
};
const BY_LOWER = Object.fromEntries(Object.keys(LOCKED).map((k) => [k.toLowerCase(), k])); // the Mac's drive ignores case
const UNLOCK = path.join(ROOT, '.unlock');
const HOW_TO_UNLOCK = `Only James can unlock it. If he wants this change, he runs this in Terminal (it lasts one hour):  touch "${UNLOCK}"`;

// Folders that are never edited or committed by hand, and what to do instead.
const NOT_SOURCE = {
  'node_modules/': 'Those are downloaded packages.',
  'runner/node_modules/': 'Those are downloaded packages.',
  'web/node_modules/': 'Those are downloaded packages.',
  '.git/': 'Use git commands instead.',
  '.env': 'It holds the real passwords and tokens. Never commit or rewrite it; .env.example is the template.',
};

// ---------- commands that are never right for an assistant ----------
const ERASES = 'it could erase virtual machines, their disks or backups';
const DISCARDS = "it would throw away work that isn't committed yet";
const SKIPS = 'it would skip the safety checks';
const ALWAYS_BLOCKED = [
  [/\bgit\s+reset\s+.*--hard\b|\bgit\s+clean\b|\bgit\s+stash\s+(drop|clear)\b/i, DISCARDS],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/i, DISCARDS],
  [/\bgit\s+push\b.*(\s--force\b|\s-f\b|--force-with-lease)/i, "it would overwrite the project's history"],
  [/--no-verify\b|\bgit\s+commit\b.*\s-[a-z]*n[a-z]*\b|\bcore\.hookspath\b|\bHUSKY=0\b/i, SKIPS],
  [/(^|[\s/"'])\.unlock\b/i, 'only James may unlock the locked files'],
  [/^\s*sudo\b/i, 'administrator commands are for James to run'],
  [/\bdocker\s+(system|volume|image)\s+prune\b|\bdocker\s+volume\s+rm\b|\bcompose\b.*\bdown\b.*\s(-v|--volumes)\b/i, ERASES],
  [/\btart\s+delete\b|\bqemu-img\s+(amend|rebase|commit|snapshot\s+-d)\b/i, ERASES],
  [/\blaunchctl\s+(unload|bootout|remove)\b/i, 'it would stop the VM runner for good'],
  [/\bcat\s+[^|;&]*\.env\b|\bprintenv\b.*(TOKEN|PASSWORD)/i, 'it would print the real passwords and tokens'],
];
const BLOCKED_UNTIL_UNLOCKED = [
  [/\bnpm\s+(i|install|add|update|uninstall|remove|audit\s+fix)\b(?!\s*$)(?!.*\bci\b)|\b(yarn|pnpm)\s+(add|remove)\b/i, PACKAGES],
  [/\bbrew\s+(install|uninstall|upgrade|tap)\b/i, 'changing programs on the Mac needs James'],
];
const SAFE_TO_DELETE = new Set(['node_modules', '.cache', 'coverage', 'tmp']);
const DATA_DIR = /(^|\/)VMManager(\/|$)/; // the default VM data folder on the Mac

/** Is this path something inside the Mac's temporary folder? /tmp and /private/tmp are the same folder, and ".." or a link may lead out of it. */
function inTmp(t) {
  if (/[$`]/.test(t)) return false; // a variable could stand for any folder
  if (/[*?[{].*\//.test(t)) return false; // a pattern with a / after it could go through a link
  let there = path.posix.normalize(t).replace(/\/+$/, ''), rest = '';
  while (there.length > 1 && !fs.existsSync(there)) { // the end may be missing or a pattern such as x*
    rest = path.posix.join(path.posix.basename(there), rest);
    there = path.posix.dirname(there);
  }
  try { there = fs.realpathSync(there); } catch { return false; }
  return /^(\/private)?\/tmp\/[^/*?[{]/.test(path.posix.join(there, rest));
}

// ---------- signs of unfinished code ----------
const LAZY = new RegExp([
  String.raw`^[ \t]*(?:#|\/\/|\/\*+|\{\/\*|<!--|\*)[ \t]*(?:`,
  String.raw`(?:\.{3}|…)[ \t]*(?:\*\/\}?|-->)?[ \t]*$`,
  String.raw`|(?:\.{3}|…|\[).*\b(?:existing|rest|remaining|previous|other|same|unchanged|omitted)\b.*`,
  String.raw`|.*\b(?:rest|remainder) of (?:the |your |this )?(?:\w+ )?(?:code|file|function|method|class|component|imports?|logic|styles?|implementation)\b.*`,
  String.raw`|.*\b(?:existing|previous|original|other) (?:\w+ )?(?:code|imports?|functions?|methods?|logic|styles?|implementation|content) (?:here|goes|remains?|stays?|unchanged|above|below|continues?)\b.*`,
  String.raw`|.*\b(?:code|file|everything else|rest) (?:remains?|stays?|is) (?:the same|unchanged|as before)\b.*`,
  String.raw`|.*\b(?:your|add|code|implementation|logic) (?:\w+ )?(?:goes )?here\b[ \t.]*(?:\*\/\}?|-->)?[ \t]*$`,
  String.raw`|.*\bTODO:? *(?:implement|add|finish|write)\b.*`,
  ')',
].join(''), 'gim');
const LEFTOVERS = /^(?:<{7}|>{7}|={7}$|-{7} SEARCH|\+{7} REPLACE|```)/gm;

// ---------- house rules: [folder, pattern, files where it is fine, what to do instead] ----------
const HOUSE_RULES = [
  [['runner/src/', 'web/src/'], /\bimport\s*\{[^}]*\bexec(Sync)?\b[^}]*\}\s*from\s*['"](node:)?child_process['"]|\bshell:\s*true\b/g, [],
    'run programs with execFile or spawn and a list of arguments; a shell string lets a VM name or path run commands on the Mac'],
  [['runner/src/', 'web/src/', 'web/public/'], /\beval\(|\bnew Function\(/g, [], 'never run text as code'],
  [['runner/src/', 'web/src/'], /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/g, ['runner/src/migrate.js'],
    'never turn off certificate checks'],
  [['runner/src/', 'web/src/'], /console\.(log|error|warn|info)\([^;]*\$\{\s*(TOKEN|RUNNER_TOKEN|process\.env\.(RUNNER_TOKEN|ADMIN_PASSWORD)|req\.body\??\.password|password|token)\s*\}/g,
    ['web/src/server.js'], // web/src/server.js prints the generated first-login password once, on purpose
    'never write passwords or tokens to the logs'],
  [['runner/src/', 'web/src/', 'web/public/'], /\.only\(|\bdebugger\b/g, [], 'remove debugging leftovers'],
];
const SOURCE_FOLDERS = ['runner/src', 'runner/test', 'runner/scripts', 'web/src', 'web/public', 'web/test', 'scripts', 'setup.sh', 'docs'];
const SOURCE_TYPES = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.sh', '.json', '.yml', '.yaml', '.md', '.webmanifest']);
const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git']);

// ============================================================================
//  helpers
// ============================================================================
export function unlocked() {
  try { return Date.now() - fs.statSync(UNLOCK).mtimeMs < 3600_000; } catch { return false; }
}

/** "/Volumes/Mac/vm-manager/AGENTS.md" or "./AGENTS.md" -> "agents.md"; "" when outside the project. */
export function inProject(p, folder = ROOT) {
  const s = String(p || '').trim().replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, process.env.HOME || '~');
  const full = path.normalize(path.isAbsolute(s) ? s : path.join(folder, s));
  if (!full.toLowerCase().startsWith(ROOT.toLowerCase() + path.sep)) return '';
  return full.slice(ROOT.length + 1).split(path.sep).join('/').toLowerCase();
}

export function lockedReason(place) {
  for (const [folder, instead] of Object.entries(NOT_SOURCE)) {
    if (place === folder || place.startsWith(folder.endsWith('/') ? folder : `${folder}/`) || (folder === '.env' && /(^|\/)\.env$/.test(place))) {
      return `${place} must not be edited. ${instead}`;
    }
  }
  const name = BY_LOWER[place];
  if (name && !unlocked()) return `${name} is locked: ${LOCKED[name]}. ${HOW_TO_UNLOCK}`;
  return '';
}

const short = (t, n = 110) => { const s = String(t).split(/\s+/).join(' ').trim(); return s.length <= n ? s : `${s.slice(0, n)}...`; };

// ============================================================================
//  before an edit or a command
// ============================================================================
/** [[file, new text]] for everything an edit tool is about to write. */
export function edits(tool, params) {
  const patch = params.input || params.patch || '';
  if (tool === 'apply_patch' || String(patch).trimStart().startsWith('*** Begin Patch')) {
    const found = [];
    for (const line of String(patch).split('\n')) {
      const h = line.match(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)/);
      if (h) found.push([h[1], '']);
      else if (line.startsWith('+') && found.length) found[found.length - 1][1] += `${line.slice(1)}\n`;
    }
    return found;
  }
  const editTools = new Set(['editor', 'write_to_file', 'replace_in_file', 'edit_file', 'create_file', 'new_rule',
    'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'str_replace_editor', 'str_replace_based_edit_tool']);
  if (!editTools.has(tool)) return [];
  const p = ['path', 'file_path', 'filePath', 'absolutePath', 'notebook_path'].map((k) => params[k]).find(Boolean) || '';
  let text = ['new_text', 'content', 'diff', 'text', 'new_string', 'file_text', 'new_str', 'new_source'].map((k) => params[k]).find(Boolean) || '';
  if (Array.isArray(params.edits)) text += params.edits.map((e) => e.new_string || '').join('\n');
  return p ? [[p, String(text)]] : [];
}

/** The shell commands inside a tool call, whatever shape the model used. */
export function commandsOf(params) {
  const found = [];
  const collect = (v) => {
    if (typeof v === 'string') {
      if (/^\s*[[{]/.test(v)) { try { return collect(JSON.parse(v)); } catch {} }
      found.push(v);
    } else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === 'object') {
      if ('args' in v) found.push([v.command || '', ...(v.args || [])].join(' '));
      else for (const k of ['commands', 'command', 'cmd']) if (k in v) collect(v[k]);
    }
  };
  collect(params);
  return found;
}

/** "cd x && rm y" -> [["cd","x"],["rm","y"]]; quoted text stays whole. */
export function splitShell(text) {
  const parts = [[]];
  let cur = '', q = null, has = false;
  const push = () => { if (has) parts[parts.length - 1].push(cur); cur = ''; has = false; };
  for (const ch of String(text).replace(/\n/g, ' ; ')) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { push(); continue; }
    if (';|&()'.includes(ch)) { push(); if (parts[parts.length - 1].length) parts.push([]); continue; }
    if ('<>'.includes(ch)) { push(); parts[parts.length - 1].push(ch); continue; }
    cur += ch; has = true;
  }
  push();
  return parts.filter((p) => p.length).map((p) => p.reduce((a, w) => (w === '>' && a[a.length - 1] === '>' ? (a[a.length - 1] = '>>', a) : (a.push(w), a)), []));
}

export function commandProblem(text) {
  const open = unlocked();
  let folder = ROOT;
  for (let words of splitShell(text)) {
    while (words.length && (/^\w+=/.test(words[0]) || ['time', 'env', 'nohup', 'command', 'exec'].includes(words[0]))) words = words.slice(1);
    if (!words.length) continue;
    const name = path.basename(words[0]);
    const line = words.join(' ');
    if (['grep', 'rg', 'ag', 'echo', 'printf'].includes(name) && !words.some((w) => ['>', '>>'].includes(w))) continue; // searching for a word is fine
    if (name === 'cd' && words[1]) { folder = path.normalize(path.isAbsolute(words[1]) ? words[1] : path.join(folder, words[1])); continue; }
    for (const [re, why] of [...ALWAYS_BLOCKED, ...(open ? [] : BLOCKED_UNTIL_UNLOCKED)]) {
      if (re.test(line)) return `\`${short(line, 80)}\` is not allowed: ${why}.`;
    }
    const targets = words.slice(1).filter((w) => !w.startsWith('-'));
    const flags = words.slice(1).filter((w) => /^-[A-Za-z]+$/.test(w)).join('');
    if (['rm', 'mv', 'rmdir', 'unlink', 'trash'].includes(name) && targets.some((t) => DATA_DIR.test(t))) {
      return `\`${short(line, 80)}\` is not allowed: ${ERASES}.`;
    }
    if (name === 'rm' && /[rR]/.test(flags)) {
      const risky = targets.filter((t) => /^(\/private)?\/tmp\/*$/.test(t) || (!SAFE_TO_DELETE.has(t.replace(/\/+$/, '').split('/').pop()) && !inTmp(t)));
      if (risky.length) return `\`${short(line, 80)}\` is not allowed: deleting whole folders is for James to do.`;
    }
    const changed = words.flatMap((w, i) => (['>', '>>'].includes(w) && words[i + 1] ? [words[i + 1]] : []));
    if (['rm', 'mv', 'tee', 'truncate', 'unlink', 'patch', 'ln', 'chmod'].includes(name)) changed.push(...targets);
    else if (['cp', 'install', 'rsync'].includes(name)) changed.push(...targets.slice(-1));
    else if ((name === 'sed' || name === 'perl') && /i/.test(flags)) changed.push(...targets);
    else if (/^(python\d*|node)$/.test(name) && /write|['"][wa]\+?['"]/.test(line)) changed.push(...(line.match(/[\w./-]+\.\w+/g) || []));
    for (const t of changed) {
      let place = inProject(t, folder);
      const tail = t.toLowerCase().replace(/^\.\//, '');
      if (tail.includes('/')) place = Object.keys(BY_LOWER).find((p) => p.endsWith(`/${tail}`)) || place;
      const why = place ? lockedReason(place) : '';
      if (why) return `\`${short(line, 80)}\` is not allowed: ${why}`;
    }
  }
  return '';
}

export function beforeProblem(tool, params) {
  for (const [p, text] of edits(tool, params)) {
    const place = inProject(p);
    if (!place) continue;
    if (place === '.unlock') return 'only James may unlock the locked files.';
    const why = lockedReason(place);
    if (why) return why;
    LAZY.lastIndex = 0;
    const lazy = LAZY.exec(text);
    if (lazy) return `the new text for ${place} has a placeholder: "${short(lazy[0], 70)}". That would delete real code. Write out the complete code, in a small edit.`;
  }
  if (['run_commands', 'execute_command', 'bash', 'Bash', 'shell', 'run_terminal_cmd'].includes(tool)) {
    for (const c of commandsOf(params)) { const why = commandProblem(c); if (why) return why; }
  }
  return '';
}

// ============================================================================
//  after an edit, and for the full check
// ============================================================================
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;
function withoutComments(text, ext) {
  if (!['.js', '.mjs', '.cjs', '.css'].includes(ext)) return text;
  return text.replace(/(?<![:'"`\\])\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

export function checkFile(file) {
  const place = path.relative(ROOT, file).split(path.sep).join('/');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  if (text.includes('\uFFFD')) return [`${place}: is not plain text any more`];
  if (place === 'scripts/guard.mjs') return syntaxProblems(file, place); // it contains the very patterns it looks for
  const found = [];
  const ext = path.extname(file);
  if (ext !== '.md') {
    for (const m of text.matchAll(LAZY)) found.push(`${place} line ${lineOf(text, m.index)}: unfinished code: "${short(m[0], 60)}"`);
    for (const m of text.matchAll(LEFTOVERS)) found.push(`${place} line ${lineOf(text, m.index)}: leftover marks from an edit: "${m[0]}"`);
  } else {
    for (const m of text.matchAll(/^(?:<{7}|>{7}|={7}$)/gm)) found.push(`${place} line ${lineOf(text, m.index)}: leftover merge marks: "${m[0]}"`);
  }
  const plain = withoutComments(text, ext);
  for (const [folders, re, fineIn, instead] of HOUSE_RULES) {
    if (!folders.some((f) => place.startsWith(f)) || fineIn.includes(place) || place.includes('/vendor/')) continue;
    for (const m of plain.matchAll(re)) found.push(`${place} line ${lineOf(plain, m.index)}: \`${short(m[0], 50)}\` is not allowed here: ${instead}`);
  }
  found.push(...syntaxProblems(file, place, text));
  return found;
}

function syntaxProblems(file, place, text = null) {
  const ext = path.extname(file);
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) {
      const msg = (r.stderr || '').split('\n').filter(Boolean);
      const where = msg[0]?.match(/:(\d+)$/)?.[1];
      return [`${place}${where ? ` line ${where}` : ''}: ${msg.find((l) => /Error/.test(l)) || 'syntax error'}`];
    }
  } else if (ext === '.json' || ext === '.webmanifest') {
    try { JSON.parse(text ?? fs.readFileSync(file, 'utf8')); } catch (e) { return [`${place}: not valid JSON: ${e.message}`]; }
  } else if (ext === '.sh' || (!ext && /^#!.*\b(bash|sh)\b/.test(text ?? ''))) {
    const r = spawnSync('/bin/bash', ['-n', file], { encoding: 'utf8' });
    return (r.stderr || '').split('\n').filter(Boolean).slice(0, 3).map((l) => `${place}: ${l}`);
  }
  return [];
}

export function afterProblem(tool, params) {
  const found = [];
  for (const [p] of edits(tool, params)) {
    const place = inProject(p);
    if (!place) continue;
    const real = realPath(p);
    if (real && fs.existsSync(real) && fs.statSync(real).isFile() && (SOURCE_TYPES.has(path.extname(real)) || /hooks\//.test(place))) found.push(...checkFile(real));
  }
  if (!found.length) return '';
  return `Your last edit has problems. Fix them now, before anything else:\n${found.slice(0, 8).map((f) => `- ${f}`).join('\n')}`;
}

function realPath(p) {
  const s = String(p).trim().replace(/^["']|["']$/g, '');
  return path.normalize(path.isAbsolute(s) ? s : path.join(ROOT, s));
}

function allFiles() {
  const out = [];
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(p).sort()) if (!SKIP_DIRS.has(n) && !n.startsWith('._')) walk(path.join(p, n));
    } else if (SOURCE_TYPES.has(path.extname(p)) && !path.basename(p).startsWith('._')) out.push(p);
  };
  for (const f of SOURCE_FOLDERS) walk(path.join(ROOT, f));
  return out;
}

// ============================================================================
//  before a commit
// ============================================================================
const git = (...args) => {
  try { return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; }
};

const TEST_NAME = /^\s*(?:test|it|describe)\(\s*(['"`])(.+?)\1/gm;
const TEST_OFF = /\b(?:test|it|describe)\.(?:skip|todo|only)\(|\{\s*(?:skip|todo)\s*:\s*(?!false)/g;
const SECRET_LINE = /^\+.*\b(RUNNER_TOKEN|ADMIN_PASSWORD|SESSION_SECRET)\s*[=:]\s*['"]?[A-Za-z0-9+/_-]{12,}/m;
const SECRET_FILE = /(^|\/)(\.env(\..+)?|.*\.(pem|key|p12)|id_(rsa|ed25519)|runner-token)$/i;

export function commitProblems() {
  const open = unlocked();
  const found = [];
  const parts = git('diff', '--cached', '--name-status', '--no-renames', '-z').split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i], name = parts[i + 1];
    const place = name.toLowerCase();
    if (status !== 'D' && SECRET_FILE.test(name) && !/\.env\.example$/i.test(name)) { found.push(`${name} looks like a password, key or token file. Never commit it.`); continue; }
    if (status !== 'D' && Object.keys(NOT_SOURCE).some((f) => place.startsWith(f))) found.push(`${name} must not be committed.`);
    else if (BY_LOWER[place] && !open) found.push(`${name} is locked: ${LOCKED[BY_LOWER[place]]}.`);
    if (status !== 'D' && /\.(js|mjs|json|sh|yml|md|example)$/.test(name) && SECRET_LINE.test(git('diff', '--cached', '-U0', '--', name))) {
      found.push(`${name}: a real-looking password or token is being added. Keep secrets in .env only.`);
    }
    if (open || !/(^|\/)test\/.+\.(test\.)?m?js$/.test(place)) continue;
    const old = git('show', `HEAD:${name}`);
    const now = status === 'D' ? '' : git('show', `:${name}`);
    const names = (t) => new Set([...t.matchAll(TEST_NAME)].map((m) => m[2]));
    const gone = [...names(old)].filter((n) => !names(now).has(n));
    if (gone.length) found.push(`${name}: tests were removed or renamed (${gone.slice(0, 3).map((g) => `"${short(g, 40)}"`).join(', ')}). Fix the code, not the test.`);
    if ((now.match(TEST_OFF) || []).length > (old.match(TEST_OFF) || []).length) found.push(`${name}: tests were switched off (skip/todo/only). Fix the code, not the test.`);
  }
  if (found.length) found.push(HOW_TO_UNLOCK.replace('unlock it', 'unlock these'));
  return found;
}

// ============================================================================
async function readStdin() {
  let s = '';
  for await (const c of process.stdin) s += c;
  return s;
}

async function main() {
  const mode = process.argv[2] || 'files';
  if (mode === 'before' || mode === 'after') {
    // Cline: JSON in, JSON out
    let answer = { cancel: false };
    try {
      const event = JSON.parse(await readStdin() || '{}');
      const call = (mode === 'before' ? event.preToolUse || event.tool_call : event.postToolUse || event.tool_result) || {};
      const tool = call.toolName || call.tool || call.name || '';
      let params = call.parameters || call.input || {};
      if (typeof params !== 'object') params = { input: String(params) };
      const text = mode === 'before' ? beforeProblem(tool, params) : afterProblem(tool, params);
      if (text && mode === 'before') answer = { cancel: true, errorMessage: `BLOCKED by scripts/guard.mjs: ${text}` };
      else if (text) answer = { cancel: false, contextModification: text };
    } catch (e) {
      console.error(`guard.mjs: ${e.message}`); // a broken guard must not stop all work; the commit check still runs
    }
    process.stdout.write(JSON.stringify(answer));
    return 0;
  }
  if (mode === 'claude-before' || mode === 'claude-after') {
    // Claude Code hooks: exit code 2 with a message on stderr blocks (before) or reports back (after)
    try {
      const event = JSON.parse(await readStdin() || '{}');
      const tool = event.tool_name || '';
      const params = event.tool_input || {};
      const text = mode === 'claude-before' ? beforeProblem(tool, params) : afterProblem(tool, params);
      if (text) { process.stderr.write(mode === 'claude-before' ? `BLOCKED by scripts/guard.mjs: ${text}` : text); return 2; }
    } catch (e) {
      console.error(`guard.mjs: ${e.message}`);
    }
    return 0;
  }
  const problems = mode === 'commit' ? commitProblems() : allFiles().flatMap(checkFile);
  for (const p of problems.slice(0, 25)) console.log(`  - ${p}`);
  if (problems.length > 25) console.log(`  ... and ${problems.length - 25} more`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
