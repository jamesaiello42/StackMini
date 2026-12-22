// Names and folders from a request: what they may look like.
import { bad } from './core.js';

// ---------- VMs ----------
export const NAME_RE = /^[\w .\-()]{1,64}$/;
export const NAME_MSG = 'Names use letters, numbers, spaces and . _ - ( ) (up to 64)';
export const ISO_RE = /^[\w.\-]+\.(iso|img|qcow2|vmdk|vdi|vhdx|raw)$/i;
// everything the image library can hold: discs, disk images and appliances (.ova)
export const LIB_RE = /^[\w.\-]+\.(iso|img|qcow2|vmdk|vdi|vhdx|raw|ova)$/i;

/** A VM's folder location chosen by the user: an absolute host path, or null for the default. */
export function cleanLocation(x) {
  if (x === undefined || x === null || x === '') return null;
  const p = String(x).trim();
  if (!p.startsWith('/') || p.length > 1024 || p.split('/').includes('..') || /[\u0000-\u001f]/.test(p)) throw bad('Location must be an absolute folder path, e.g. /Volumes/External/VMs');
  return p;
}
export const DISK_RE = /\.(img|qcow2|vmdk|vdi|vhdx|raw)$/i;

export function cleanName(name) {
  const n = String(name || '').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '');
  if (!LIB_RE.test(n)) throw bad('File name must end in .iso, .img, .qcow2, .vmdk, .vdi, .vhdx, .raw or .ova');
  return n;
}
