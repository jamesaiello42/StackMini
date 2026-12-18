// Windows installs with working network and disks from the first boot.
//
// Windows has no built-in drivers for QEMU's VirtIO devices (network, disks, balloon…), so
// without help Setup can't see a VirtIO disk and OOBE gets stuck at "Let's connect you to a
// network". Windows Setup loads every driver it finds in a folder named $WinPEDriver$ at the
// root of any attached disc, and copies them into the installed Windows too. So for a Windows VM
// that boots its installer, we copy the drivers for its CPU (ARM64 or amd64) out of the
// virtio-win ISO into a small "VMM-DRIVERS" disc laid out that way, and attach it.

import fs from 'node:fs';
import path from 'node:path';
import { run, which, isoDir, dataPath } from './util.js';

const ARCH_DIR = { aarch64: 'ARM64', x86_64: 'amd64' };
const OS_DIRS = ['w11', '2k25', '2k22', 'w10'];
export const DRIVERS_ISO = 'win-drivers.iso';

const tarBin = () => which('bsdtar') || (process.platform === 'darwin' ? '/usr/bin/tar' : null);

/** The virtio-win ISO to take drivers from: the VM's drivers disc, else one in the library. */
export function findVirtioIso(spec) {
  const looksVirtio = (f) => /virtio-win/i.test(path.basename(f));
  if (spec.extraIso) {
    const f = dataPath(spec.extraIso);
    if (fs.existsSync(f) && looksVirtio(f)) return f;
  }
  try {
    const lib = isoDir();
    const hits = fs.readdirSync(lib).filter((n) => /^virtio-win.*\.iso$/i.test(n)).sort().reverse();
    // prefer the plain catalog download (virtio-win.iso), else the newest-looking versioned one
    const pick = hits.find((n) => n.toLowerCase() === 'virtio-win.iso') || hits[0];
    if (pick) return path.join(lib, pick);
  } catch {}
  return null;
}

/** Folders inside the virtio-win ISO to copy for this CPU: one per driver, newest Windows first. */
export function pickDriverDirs(listing, arch) {
  const a = ARCH_DIR[arch];
  if (!a) return [];
  const byDriver = new Map();
  for (const raw of listing) {
    const m = raw.replace(/^\.\//, '').match(/^([^/]+)\/([^/]+)\/([^/]+)\//);
    if (!m || m[3].toLowerCase() !== a.toLowerCase()) continue;
    const [, drv, osDir, archDir] = m;
    const rank = OS_DIRS.indexOf(osDir.toLowerCase());
    if (rank < 0) continue;
    const cur = byDriver.get(drv);
    if (!cur || rank < cur.rank) byDriver.set(drv, { rank, dir: `${drv}/${osDir}/${archDir}` });
  }
  return [...byDriver.values()].map((v) => v.dir).sort();
}

async function makeIso(srcDir, out, label) {
  if (process.platform === 'darwin' && which('hdiutil')) {
    await run(which('hdiutil'), ['makehybrid', '-iso', '-joliet', '-default-volume-name', label, '-o', out, srcDir]);
    return;
  }
  const x = which('xorriso');
  if (x) { await run(x, ['-as', 'mkisofs', '-quiet', '-J', '-R', '-V', label, '-o', out, srcDir]); return; }
  const g = which('genisoimage') || which('mkisofs');
  if (g) { await run(g, ['-quiet', '-J', '-R', '-V', label, '-o', out, srcDir]); return; }
  throw new Error('no ISO tool (hdiutil, xorriso or genisoimage) to build the drivers disc');
}

/**
 * Builds (or reuses) <vm>/win-drivers.iso for a Windows VM that boots its installer.
 * Returns { file } when there's a disc to attach, or { warning } saying why not.
 */
export async function windowsDriversDisc(spec, vmDirPath) {
  if (spec.os !== 'windows' || !spec.iso || spec.bootFromCd === false) return {};
  const out = path.join(vmDirPath, DRIVERS_ISO);
  const src = findVirtioIso(spec);
  if (!src) {
    return { file: fs.existsSync(out) ? out : null,
      warning: 'No VirtIO drivers ISO in the image library, so Windows Setup won\'t have network drivers. Download "VirtIO drivers for Windows" in the Image library, then restart the VM.' };
  }
  const st = fs.statSync(src);
  const stampFile = path.join(vmDirPath, 'win-drivers.json');
  const stamp = { src: path.basename(src), size: st.size, mtimeMs: Math.round(st.mtimeMs), arch: spec.arch };
  try {
    if (fs.existsSync(out) && JSON.stringify(JSON.parse(fs.readFileSync(stampFile, 'utf8'))) === JSON.stringify(stamp)) return { file: out };
  } catch {}
  const tar = tarBin();
  if (!tar) return { warning: 'bsdtar is missing, so the VirtIO drivers couldn\'t be prepared for Windows Setup.' };
  const listing = (await run(tar, ['-tf', src])).stdout.split('\n');
  const dirs = pickDriverDirs(listing, spec.arch);
  if (!dirs.some((d) => /^netkvm\//i.test(d))) {
    return { warning: `${path.basename(src)} has no ${ARCH_DIR[spec.arch] || spec.arch} network driver, so Windows Setup won't have network. Download the latest "VirtIO drivers for Windows".` };
  }
  const tmp = path.join(vmDirPath, '.win-drivers-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  const dest = path.join(tmp, '$WinPEDriver$');
  fs.mkdirSync(dest, { recursive: true });
  try {
    await run(tar, ['-xf', src, '-C', dest, ...dirs.map((d) => `${d}/`)]);
    // files on the ISO are read-only: make the copies deletable again
    await run('chmod', ['-R', 'u+w', tmp]);
    fs.writeFileSync(path.join(tmp, 'README.txt'), `VirtIO drivers for Windows (${ARCH_DIR[spec.arch]}), from ${path.basename(src)}.\r\nWindows Setup loads them from $WinPEDriver$ automatically. Added by VM Manager.\r\n`);
    const part = `${out}.part.iso`;
    fs.rmSync(part, { force: true });
    await makeIso(tmp, part, 'VMM-DRIVERS');
    fs.renameSync(part, out);
    fs.writeFileSync(stampFile, JSON.stringify(stamp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { file: out, drivers: dirs };
}
