// Runs a command that the owner typed, inside a VM, through its guest agent. Starting it and asking
// for its result are separate, so a long command doesn't keep the agent from its other work.
import crypto from 'node:crypto';
import { psString, exec, FULL_PATH } from './guestagent.js';
import { err } from './util.js';

const MAX_OUTPUT = 64 * 1024; // characters; the end is kept

// A Linux command of the owner's own runs apart from the guest agent. An update that it installs can restart
// the agent, and systemd then ends everything the agent started: apt stopped halfway, with packages left
// half installed. Its output and exit code are kept in the VM's memory, for when the agent is back.
// Without systemd the agent doesn't take its programs along, and they run as they did.
const APART = `d=/run/stackmini-run-$2
if [ -d /run/systemd/system ] && systemd-run --quiet --scope --collect true 2>/dev/null && mkdir -m 700 "$d" 2>/dev/null; then
  systemd-run --quiet --scope --collect --unit="stackmini-run-$2" /bin/sh -c '{ /bin/sh -c "$2" 2>&1; echo $? > "$1/code.new"; } | tail -c 262144 > "$1/out"; mv "$1/code.new" "$1/code"' sh "$d" "$1"
  code=$(cat "$d/code" 2>/dev/null || echo 1); cat "$d/out"; rm -rf "$d"; exit "$code"
fi
`;
/** After a restart of the agent. Exit 3: the command still runs. Exit 4: nothing is known of it. First line: its exit code. */
export const LEFT_BEHIND = `d=/run/stackmini-run-$1
if [ ! -e "$d/code" ]; then systemctl is-active --quiet "stackmini-run-$1.scope" && exit 3; [ -e "$d/code" ] || exit 4; fi
cat "$d/code" "$d/out"; rm -rf "$d"`;

/**
 * The program and arguments that run the command in the guest, with errors and output in one stream.
 * Windows: an error that was shown makes it fail, one that the command handled or silenced doesn't, and
 * neither does a line that a program wrote to its error output (PowerShell calls it a NativeCommandError).
 * apart: a name for it, when it has to outlive a restart of the guest agent.
 */
export function guestCommand(os, command, apart = null) {
  if (os === 'windows') {
    const script = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $global:LASTEXITCODE=$null; $global:failed=$false
try { & ([ScriptBlock]::Create(${psString(command)})) *>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -notlike 'NativeCommandError*') { $global:failed = $true }; $_ } | Out-String -Stream -Width 200 } catch { $_ | Out-String -Width 200; exit 1 }
if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }
if ($global:failed) { exit 1 }`;
    return { path: 'powershell.exe', arg: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
  }
  // the command is an argument, never part of the script around it
  return { path: '/bin/sh', arg: ['-c', `${FULL_PATH}export DEBIAN_FRONTEND=noninteractive; ${apart ? APART : ''}exec 2>&1; exec /bin/sh -c "$1"`, 'sh', command, ...(apart ? [apart] : [])] };
}

export async function startCommand(a, info, command, { apart = false } = {}) {
  if (typeof command !== 'string' || !command.trim() || command.length > 4000 || command.includes('\0')) throw err(400, 'bad command');
  const name = apart && info.os !== 'windows' ? crypto.randomBytes(8).toString('hex') : null;
  try {
    const { pid } = await a.cmd('guest-exec', { ...guestCommand(info.os, command, name), 'capture-output': true });
    return { pid, ...(name ? { apart: name } : {}) };
  } catch (e) {
    if (e.status === 501) throw err(501, "This VM's guest agent isn't allowed to run commands. Fedora, RHEL and their relatives switch that off (guest-exec) in the agent's settings.");
    throw e;
  }
}

const result = (code, text, cut) => ({ done: true, code, output: text.slice(-MAX_OUTPUT), truncated: text.length > MAX_OUTPUT || cut });
const clean = (text) => text.replace(/\r\n/g, '\n').trimEnd();

export async function commandResult(a, pid, apart = null) {
  let st;
  try {
    st = await a.cmd('guest-exec-status', { pid });
  } catch (e) {
    if (!/PID .*does not exist|invalid parameter 'pid'/i.test(e.message)) throw e;
    const left = apart ? await exec(a, '/bin/sh', ['-c', LEFT_BEHIND, 'sh', apart]) : { code: 4 };
    if (left.code === 3) return { done: false };
    if (left.code !== 0) throw err(404, 'the VM or its guest agent was restarted');
    const at = left.out.indexOf('\n');
    return result(Number(left.out.slice(0, at)), clean(left.out.slice(at + 1)), false);
  }
  if (!st.exited) return { done: false };
  const text = clean([st['out-data'], st['err-data']].map((b) => (b ? Buffer.from(b, 'base64').toString('utf8') : '')).join(''));
  return result(st.exitcode ?? (st.signal ? 128 + st.signal : -1), text, !!st['out-truncated'] || !!st['err-truncated']);
}
