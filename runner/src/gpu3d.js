// Experimental 3D acceleration: virtio-gpu with virglrenderer.
//
// macOS: stock Homebrew QEMU has no OpenGL. The community qemu-virgl tap
// (https://github.com/milesbuckton/homebrew-qemu-virgl) builds QEMU with virglrenderer,
// libepoxy and ANGLE (OpenGL ES on Metal). It gives guests:
//   opengl  - virtio-gpu-gl-pci (VirGL): OpenGL in Linux guests (Mesa's virgl driver)
//   vulkan  - plus Venus (venus=on,blob=on,hostmem=): Vulkan through MoltenVK; Windows on ARM
//             gets OpenGL, Direct3D 10/11 and Vulkan from the test-signed viogpu3d driver
//   neptune - neptune=on: Direct3D 11 for Windows on ARM, rendered on the Mac by DXMT
// Linux hosts: stock QEMU has VirGL when the host has a GPU render node (/dev/dri).
//
// The picture either goes to the browser console (egl-headless renders off-screen and
// copies frames back, so VNC, thumbnails and console sound keep working) or to a window
// on the Mac's own screen (cocoa, gl=es: lowest latency; no browser console).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { DATA_DIR, which } from './util.js';

export const MODES = ['opengl', 'vulkan', 'neptune'];
const err = (status, message) => Object.assign(new Error(message), { status });

function brewPrefixes() {
  return [process.env.HOMEBREW_PREFIX, '/opt/homebrew', '/usr/local'].filter(Boolean);
}

/** The QEMU binary that has 3D support, if any. */
export function find3dQemu(arch = 'aarch64') {
  const name = `qemu-system-${arch}`;
  if (process.env.VMM_QEMU_3D_DIR) {
    const p = path.join(process.env.VMM_QEMU_3D_DIR, name);
    return fs.existsSync(p) ? p : null;
  }
  if (process.platform === 'darwin') {
    for (const pre of brewPrefixes()) {
      const p = path.join(pre, 'opt', 'qemu-virgl', 'bin', name);
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  return which(name); // Linux: distribution QEMU usually has VirGL built in
}

const helpCache = new Map();
function help(bin, args) {
  const key = `${bin}\0${args.join(' ')}`;
  if (!helpCache.has(key)) {
    const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 10000 });
    helpCache.set(key, `${r.stdout || ''}${r.stderr || ''}`);
  }
  return helpCache.get(key);
}

/** What 3D support this host has, per guest architecture. */
export function gpu3dInfo(arch = 'aarch64') {
  const bin = find3dQemu(arch);
  const base = { available: false, bin: null, modes: [], displays: [], reason: null };
  if (!bin) {
    return { ...base, reason: process.platform === 'darwin'
      ? 'Needs the 3D-enabled QEMU: run ./runner/scripts/enable-3d-macos.sh on the Mac.'
      : `${`qemu-system-${arch}`} not found.` };
  }
  const dev = help(bin, ['-device', 'virtio-gpu-gl-pci,help']);
  if (!/virtio-gpu-gl-pci/.test(dev) || /not a valid device model/i.test(dev)) {
    return { ...base, reason: 'This QEMU was built without 3D support (no virtio-gpu-gl-pci).' };
  }
  const disp = help(bin, ['-display', 'help']);
  const displays = [];
  const renderNode = process.platform !== 'linux' || hasRenderNode();
  if (/egl-headless/.test(disp) && renderNode) displays.push('browser');
  // a window: Cocoa on a Mac, or any GL display set in VMM_GPU3D_WINDOW_DISPLAY (e.g. "sdl,gl=on"
  // on a Linux desktop)
  if (/cocoa/.test(disp) || process.env.VMM_GPU3D_WINDOW_DISPLAY) displays.push('window');
  if (!displays.length) {
    return { ...base, reason: process.platform === 'linux' && !renderNode
      ? 'No GPU render node (/dev/dri/renderD*) on this host.'
      : 'This QEMU has no display that supports 3D (egl-headless or cocoa).' };
  }
  const modes = ['opengl'];
  if (/\bvenus\b/.test(dev) && /\bblob\b/.test(dev)) modes.push('vulkan');
  if (/\bneptune\b/.test(dev)) modes.push('neptune');
  return { available: true, bin, modes, displays, reason: null };
}

function hasRenderNode() {
  try {
    return fs.readdirSync('/dev/dri').some((f) => f.startsWith('renderD'));
  } catch {
    return false;
  }
}

/** Which 3D setup a VM asks for, or null. */
export function gpu3dOf(spec) {
  const mode = MODES.includes(spec.gpu3d) ? spec.gpu3d : null;
  if (!mode) return null;
  return {
    mode,
    display: spec.gpu3dDisplay === 'window' ? 'window' : 'browser',
    hostmemMB: Math.max(256, Math.min(8192, parseInt(spec.gpu3dHostmemMB, 10) || 1024)),
  };
}

/**
 * The graphics device. x86 uses the VGA-compatible variant (as non-3D x86 VMs use virtio-vga):
 * with virtio-gpu-gl-pci, QEMU 8.2 on x86 aborts once the guest driver starts
 * ("Couldn't find current GLX or EGL context"). ARM has no VGA.
 */
export function gpuDevice(g, arch = 'aarch64') {
  const dev = arch === 'x86_64' ? 'virtio-vga-gl' : 'virtio-gpu-gl-pci';
  if (g.mode === 'vulkan') return `${dev},venus=on,blob=on,hostmem=${g.hostmemMB}M`;
  if (g.mode === 'neptune') return `${dev},neptune=on,blob=on,hostmem=${g.hostmemMB}M`;
  return dev;
}

/** The -display value. */
export function gpuDisplay(g, platform = process.platform) {
  if (g.display === 'window') return process.env.VMM_GPU3D_WINDOW_DISPLAY || 'cocoa,gl=es';
  // ANGLE provides OpenGL ES on macOS; Linux uses desktop GL
  return platform === 'darwin' ? 'egl-headless,gl=es' : 'egl-headless';
}

/** Environment for QEMU: Venus needs a host Vulkan driver (MoltenVK on macOS). */
export function gpuEnv(g) {
  if (g.mode === 'opengl' || process.platform !== 'darwin' || process.env.VK_DRIVER_FILES) return {};
  for (const pre of brewPrefixes()) {
    const icd = path.join(pre, 'etc', 'vulkan', 'icd.d', 'MoltenVK_icd.json');
    if (fs.existsSync(icd)) return { VK_DRIVER_FILES: icd, VK_ICD_FILENAMES: icd };
  }
  return {};
}

// ---------- Windows guest driver (viogpu3d) ----------
// Test-signed ARM64 driver from https://github.com/milesbuckton/kvm-guest-drivers-windows,
// published with a .sha256 file next to each package.

const DRIVER_BASE = process.env.VMM_VIOGPU3D_BASE || 'https://github.com/milesbuckton/kvm-guest-drivers-windows/releases/latest/download';
export const DRIVER_PACKAGES = { vulkan: 'viogpu3d-arm64-win11.zip', neptune: 'viogpu3d-neptune-arm64-win11.zip' };

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'user-agent': 'vm-manager' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(err(502, `Download failed (${res.statusCode}): ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', (e) => reject(err(502, `Download failed: ${e.message}`)));
  });
}

/** Download (or reuse) the driver package for a mode, checked against its published SHA-256. */
export async function driverPackage(mode, { fetchFn = get } = {}) {
  const name = DRIVER_PACKAGES[mode];
  if (!name) throw err(400, 'The Windows 3D driver is for the "vulkan" and "neptune" modes');
  const sumText = (await fetchFn(`${DRIVER_BASE}/${name}.sha256`)).toString('utf8');
  const want = (sumText.match(/\b[0-9a-f]{64}\b/i) || [])[0]?.toLowerCase();
  if (!want) throw err(502, `No checksum published for ${name}`);
  const dir = path.join(DATA_DIR, 'cache', 'viogpu3d');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${want}-${name}`);
  if (!fs.existsSync(file)) {
    const buf = await fetchFn(`${DRIVER_BASE}/${name}`);
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (got !== want) throw err(502, `Checksum mismatch for ${name}; try again`);
    fs.writeFileSync(`${file}.part`, buf);
    fs.renameSync(`${file}.part`, file);
  }
  return { file, name, sha256: want };
}

/**
 * PowerShell (run as SYSTEM by the guest agent) that installs the driver from a zip:
 * trust the test certificate, turn on test signing, turn off hibernation/Fast Startup
 * (the alpha driver doesn't survive it), and add the driver.
 */
export function installScript(zipPath) {
  const zip = `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(zipPath).toString('base64')}')))`;
  return `
$ErrorActionPreference = 'Stop'
$dir = 'C:\\viogpu3d'
if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
Expand-Archive -Force -LiteralPath ${zip} -DestinationPath $dir
$cer = Join-Path $dir 'VirtIOTestCert.cer'
$inf = Join-Path $dir 'viogpu3d.inf'
if (!(Test-Path $inf)) { throw 'viogpu3d.inf missing from the package' }
& certutil.exe -addstore -f Root $cer | Out-Null
& certutil.exe -addstore -f TrustedPublisher $cer | Out-Null
& bcdedit.exe /set testsigning on | Out-Null
& powercfg.exe /hibernate off | Out-Null
# The virtio-win guest tools' 2D display driver (viogpudo) is Microsoft-signed, so Windows
# would keep preferring it over viogpu3d for the same GPU: take it out of the driver store.
try {
  foreach ($d in (Get-WindowsDriver -Online | Where-Object { $_.OriginalFileName -match 'viogpudo\\.inf$' })) {
    & pnputil.exe /delete-driver $d.Driver /uninstall /force | Out-Null
  }
} catch { "Couldn't check for the 2D display driver: $_" }
# Windows PowerShell 5.1 turns a native program's stderr into errors under 'Stop'; pnputil's
# exit code is checked instead.
$ErrorActionPreference = 'Continue'
$out = & pnputil.exe /add-driver $inf /install 2>&1 | Out-String
Remove-Item -Force -LiteralPath ${zip} -ErrorAction SilentlyContinue
"PNPUTIL:$LASTEXITCODE"
$out
`;
}

/** PowerShell that reports test signing and the active display driver. */
export const STATUS_SCRIPT = `
$ts = [bool](& bcdedit.exe /enum '{current}' | Select-String -Pattern 'testsigning\\s+Yes')
$svc = Get-CimInstance Win32_SystemDriver -Filter "Name='VioGpu3D'"
$gpu = Get-CimInstance Win32_VideoController | Select-Object -First 1 Name
[pscustomobject]@{ testSigning = $ts; adapter = $gpu.Name; service = [bool]$svc; running = ($svc.State -eq 'Running') } | ConvertTo-Json -Compress
`;

/** Interpret STATUS_SCRIPT output. */
export function parseDriverStatus(text) {
  let s = {};
  try {
    s = JSON.parse(String(text).trim().split('\n').pop());
  } catch {}
  const active = !!s.running;
  return {
    testSigning: !!s.testSigning,
    adapter: s.adapter || null,
    installed: !!s.service,
    active,
    // installed or test signing on, but the 3D driver isn't running yet: Windows needs a restart
    rebootNeeded: !active && (!!s.service || !!s.testSigning),
  };
}
