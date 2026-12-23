// QEMU on Apple's hypervisor (seen in 11.1): once a VM's memory was saved while it ran (a live
// snapshot, a suspend or a move that failed), its firmware's flash chip no longer answers, and the VM
// hangs at its next restart, with one CPU at 100%. Only a new QEMU helps. So such a QEMU is told to
// end at a restart instead, and StackMini starts the VM again (web/src/reboots.js).
import fs from 'node:fs';
import path from 'node:path';
import { paths, status } from './qemu-paths.js';

/**
 * There while a VM needs this. QEMU writes a line in it when it's asked to turn off or gets a signal (the
 * Mac shuts down, or someone quits it in Activity Monitor), and none for a restart.
 */
const logOf = (id) => path.join(paths(id).dir, 'restart.log');
const TURNED_OFF = 'qemu_system_shutdown_request';
const SIGNALLED = 'terminating on signal';

const onHvf = (dir) => { try { return /-accel hvf\b/.test(fs.readFileSync(path.join(dir, 'last-command.txt'), 'utf8')); } catch { return false; } };

/** Call it before the memory of a running VM is saved. s: a QmpSession. */
export async function endAtRestart(s, id, needed = onHvf(paths(id).dir)) {
  if (!needed) return;
  const monitor = async (line) => {
    const said = await s.cmd('human-monitor-command', { 'command-line': line });
    const wrong = said.split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('warning:')); // QEMU 11.2 warns about its own option
    if (wrong.length) throw new Error(wrong.join(' '));
  };
  try {
    await monitor(`trace-event ${TURNED_OFF} on`);
    await monitor(`logfile "${logOf(id).replace(/["\\]/g, '\\$&')}"`);
    if (!fs.existsSync(logOf(id))) throw new Error('QEMU made no log');
    await s.cmd('set-action', { reboot: 'shutdown' });
  } catch (e) {
    // without the log a restart can't be told from turning it off
    console.error(`VM ${id}: may hang at its next restart, turn it off and on instead: ${e.message}`);
  }
}

/** Did it end because it wanted to restart? */
export function wantsStart(id) {
  let said;
  try { said = fs.readFileSync(logOf(id), 'utf8'); } catch { return false; }
  if (said.includes(TURNED_OFF) || said.includes(SIGNALLED)) return false;
  const st = status(id);
  return !st.running && !st.crashed && !st.suspended;
}

export const forget = (id) => fs.rmSync(logOf(id), { force: true });
