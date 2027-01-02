// A VM's network cards keep their place. QEMU gives each PCI device the next free slot, so a disk or
// sound added to a VM pushed the network card on. Its system then saw another card: an installed Linux
// has its network settings for enp0s4 and now found enp0s5, and Windows forgot a fixed IP address.
// So a card that would move is given the slot it had at the VM's last start.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile } from './util.js';
import { writeWhole } from './durable.js';

const FILE = 'card-places.json'; // { net0: 4, … }
const PCI = /^(?:qemu-xhci|nec-usb-xhci|piix3-usb-uhci|VGA|cirrus-vga|bochs-display|intel-hda|AC97|nvme|e1000e?|rtl8139|pcnet|virtio-(?:vga|\w+-pci))(?:,|$)/;
const cardOf = (x) => (PCI.test(x) ? /,netdev=(net\d)(?:,|$)/.exec(x)?.[1] : undefined);

const devices = (args) => args.filter((x, i) => args[i - 1] === '-device');

/** The slots that are taken before QEMU looks for free ones. */
function fixedSlots(args) {
  const old = /^pc(?:-i440fx[^,]*)?(?:,|$)/.test(args[args.indexOf('-machine') + 1]); // it has its disk controller in slot 1
  return [0, ...(old ? [1] : []), 0x1f, ...devices(args).map((x) => /,addr=(0x[\da-f]+)/.exec(x)?.[1]).filter(Boolean).map(Number)];
}

/** Where the network cards are with these arguments: { net0: 4, … }. Cards on USB have no slot. */
export function placesOf(args) {
  const taken = new Set(fixedSlots(args));
  const out = {};
  for (const x of devices(args)) {
    if (!PCI.test(x)) continue;
    let slot = Number(/,addr=(0x[\da-f]+)/.exec(x)?.[1]);
    if (!slot) for (slot = 1; taken.has(slot);) slot++;
    taken.add(slot);
    if (cardOf(x)) out[cardOf(x)] = slot;
  }
  return out;
}

/** The same arguments, with each card where it was. Nothing changes when no card would move. */
export function keepPlaces(args, were) {
  const now = placesOf(args);
  const taken = new Set(fixedSlots(args));
  const stay = Object.keys(now).filter((c) => Number.isInteger(were?.[c]) && were[c] > 0 && !taken.has(were[c]) && taken.add(were[c]));
  if (stay.every((c) => now[c] === were[c])) return args;
  const first = args.indexOf('-device');
  const isKept = (i) => args[i - 1] === '-device' && stay.includes(cardOf(args[i]));
  // they come first, so that the others take what is left
  const kept = args.filter((x, i) => isKept(i)).flatMap((x) => ['-device', `${x},addr=0x${were[cardOf(x)].toString(16)}`]);
  const rest = (from, to) => args.filter((x, i) => i >= from && i < to && !isKept(i) && !isKept(i + 1));
  return [...rest(0, first), ...kept, ...rest(first, args.length)];
}

/** Where the cards of the VM in this folder were at its last start, or null. */
export function lastPlaces(dir) {
  const noted = readJsonFile(path.join(dir, FILE));
  if (noted) return noted;
  try { // started last by an older StackMini
    return placesOf(fs.readFileSync(path.join(dir, 'last-command.txt'), 'utf8').trim().split(/\s+/));
  } catch { return null; }
}

export function notePlaces(dir, places) {
  if (places) writeWhole(path.join(dir, FILE), JSON.stringify(places));
}
