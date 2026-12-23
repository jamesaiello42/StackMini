// USB sound (what Windows on ARM gets) can't be saved: QEMU refuses to suspend a VM that has it, or to
// take or load a live snapshot. So it is unplugged for that moment and plugged in again, as you
// would with a USB headset. It has a port of its own, so that no other device moves without it.
import fs from 'node:fs';
import { QmpSession } from './qmp.js';
import { sleep } from './util.js';

const ID = 'usbsnd';
const DEVICE = { driver: 'usb-audio', bus: 'xhci.0', audiodev: 'snd0', port: '15', id: ID };
export const USB_SOUND = Object.entries(DEVICE).map(([k, v]) => (k === 'driver' ? v : `${k}=${v}`)).join(',');

const isSound = (args, i) => args[i] === '-device' && args[i + 1] === USB_SOUND;
export const hasUsbSound = (args) => args.some((x, i) => isSound(args, i));
/** The arguments for loading a saved state, which never has the sound device in it. */
export const withoutUsbSound = (args) => args.filter((x, i) => !isSound(args, i) && !isSound(args, i - 1));

const plugged = async (s) => (await s.cmd('qom-list', { path: '/machine/peripheral' })).some((x) => x.name === ID);

/** Was this VM started with it? */
function wanted(p) {
  try { return !!JSON.parse(fs.readFileSync(p.stateInfo + '.next', 'utf8')).usbSound; } catch { return false; }
}

/** Unplugs it. True when it was there. */
export async function unplugSound(s, p) {
  if (!wanted(p) || !await plugged(s)) return false;
  await s.cmd('device_del', { id: ID });
  for (let i = 0; i < 50 && await plugged(s); i++) await sleep(50);
  return true;
}

/** Plugs it in again. A VM without sound is better than a job that failed over it: only logged. */
export async function plugSound(s) {
  try {
    if (!await plugged(s)) await s.cmd('device_add', DEVICE);
  } catch (e) {
    console.error(`USB sound couldn't be plugged in again: ${e.message}`);
  }
}

/** After a saved state was loaded, or a runner that ended halfway: a VM that should have it gets it back. */
export async function restoreSound(p) {
  if (!wanted(p)) return;
  const s = await QmpSession.open(p.qmp).catch(() => null);
  if (!s) return;
  try { await plugSound(s); } finally { s.close(); }
}

/** For a VM that was started by an older StackMini, whose sound device can't be unplugged. */
export const SOUND_BLOCKS = /usb-audio/i;
export const SOUND_BLOCKS_WHY = 'its USB sound device is in the way. Shut the VM down and start it once: from then on this works';
