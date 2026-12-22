// Runs a command that the owner typed, inside a VM, through its guest agent. Starting it and asking
// for its result are separate, so a long command doesn't keep the agent from its other work.
import { psString } from './guestagent.js';

const MAX_OUTPUT = 64 * 1024; // characters; the end is kept
const err = (status, message) => Object.assign(new Error(message), { status });

/** The program and arguments that run the command in the guest, with errors and output in one stream. */
export function guestCommand(os, command) {
  if (os === 'windows') {
    const script = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $global:LASTEXITCODE=$null; $Error.Clear()
try { & ([ScriptBlock]::Create(${psString(command)})) *>&1 | Out-String -Stream -Width 200 } catch { $_ | Out-String -Width 200; exit 1 }
if ($null -ne $global:LASTEXITCODE) { exit $global:LASTEXITCODE }
if ($Error.Count) { exit 1 }`;
    return { path: 'powershell.exe', arg: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
  }
  // the command is an argument, never part of the script around it
  return { path: '/bin/sh', arg: ['-c', 'export DEBIAN_FRONTEND=noninteractive; exec 2>&1; exec /bin/sh -c "$1"', 'sh', command] };
}

export async function startCommand(a, info, command) {
  if (typeof command !== 'string' || !command.trim() || command.length > 4000 || command.includes('\0')) throw err(400, 'bad command');
  try {
    const { pid } = await a.cmd('guest-exec', { ...guestCommand(info.os, command), 'capture-output': true });
    return { pid };
  } catch (e) {
    if (e.status === 501) throw err(501, "This VM's guest agent isn't allowed to run commands. Fedora, RHEL and their relatives switch that off (guest-exec) in the agent's settings.");
    throw e;
  }
}

export async function commandResult(a, pid) {
  let st;
  try {
    st = await a.cmd('guest-exec-status', { pid });
  } catch (e) {
    throw /PID .*does not exist|invalid parameter 'pid'/i.test(e.message) ? err(404, 'the VM or its guest agent was restarted') : e;
  }
  if (!st.exited) return { done: false };
  const text = [st['out-data'], st['err-data']].map((b) => (b ? Buffer.from(b, 'base64').toString('utf8') : '')).join('').replace(/\r\n/g, '\n').trimEnd();
  return {
    done: true, code: st.exitcode ?? (st.signal ? 128 + st.signal : -1), output: text.slice(-MAX_OUTPUT),
    truncated: text.length > MAX_OUTPUT || !!st['out-truncated'] || !!st['err-truncated'],
  };
}
