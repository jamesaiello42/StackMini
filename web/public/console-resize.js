// VM screen size in the console: the VM can follow the window (it changes its own resolution,
// like a remote desktop app), take a fixed size, or keep whatever it has.
//
// QEMU VMs with the VirtIO GPU (Linux; Windows on ARM doesn't boot with it yet) change size
// through the VNC "SetDesktopSize" message. Displays that can't (macOS VMs through Tart,
// Windows on ARM's ramfb, standard VGA) say so and point to where the size is set instead.

export const PRESETS = [[1280, 800], [1440, 900], [1920, 1080], [2560, 1440]];
const MIN_W = 640, MIN_H = 480, MAX_W = 5120, MAX_H = 2880;

/**
 * The size to ask the VM for, or null to leave it.
 *  mode: 'fit' (the window's size), 'fit-hidpi' (the window's size in device pixels: sharp on
 *  Retina screens, smaller text), 'WxH' (fixed), 'keep'.
 *  box: the console area in CSS pixels; dpr: window.devicePixelRatio.
 */
export function targetSize(mode, box, dpr = 1, keepShape = true) {
  let w, h;
  if (mode === 'fit' || mode === 'fit-hidpi') {
    const k = mode === 'fit-hidpi' ? Math.max(1, Math.min(3, dpr || 1)) : 1;
    w = Math.floor((box?.w || 0) * k);
    h = Math.floor((box?.h || 0) * k);
    if (!(w > 0 && h > 0)) return null;
    // a phone held upright is narrower than any guest allows: grow both sides, so the VM keeps
    // the window's shape and fills it, instead of a wide picture with empty space below
    if (keepShape && w < MIN_W && h >= w) {
      h = Math.round(h * (MIN_W / w));
      w = MIN_W;
    }
  } else {
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(mode || ''));
    if (!m) return null;
    w = Number(m[1]);
    h = Number(m[2]);
  }
  // even sizes: some guests and encoders dislike odd widths
  w = Math.min(MAX_W, Math.max(MIN_W, w)) & ~1;
  h = Math.min(MAX_H, Math.max(MIN_H, h)) & ~1;
  return { w, h };
}

/** Why this VM's size can't follow the window, and where to change it instead (null = it can). */
export function cannotResize(info, supported) {
  if (supported || info?.perm === 'view') return null; // a view-only guest can't change it anyway
  if (info?.engine === 'tart' && info.os === 'linux') return "Linux VMs with Rosetta have one screen size.";
  if (info?.engine === 'tart') return "macOS VMs keep the size set in the VM's settings (Screen size, applied at the next start).";
  // Windows 95, 98 and Me change the size in the old Control Panel, not the Settings app
  if (info?.os === 'windows' && info?.winVersion === '9x') return "This Windows VM's display has no driver for following the window. Change its size in Windows: right-click the desktop › Properties › Settings › Screen area.";
  if (info?.os === 'windows' && ['xp', '7'].includes(info.winVersion)) return `This Windows VM's display has no driver for following the window. Change its size in Windows: right-click the desktop › ${info.winVersion === 'xp' ? 'Properties › Settings › Screen resolution' : 'Screen resolution'}.`;
  if (info?.os === 'windows' && info.arch === 'x86_64') return "This Windows VM's display has no driver for following the window. Change its size in Windows: Settings › System › Display › Display resolution.";
  if (info?.os === 'windows') return "Windows on ARM's standard display (ramfb) has one size, set in the VM's firmware: turn on Boot menu at start, press Esc when the VM starts, then Device Manager › OVMF Platform Configuration › Change Preferred Resolution (up to 1024 × 768). The VirtIO GPU display isn't an option yet: Windows 11 on ARM (build 26300) with its viogpudo driver stopped at the firmware screen.";
  return "This VM's display can't change size from the console. Choose the VirtIO GPU display in its settings.";
}

/**
 * Wire the console's "VM screen" picker.
 *  select: the <select>; hint: an element for the explanation; RFB: noVNC's RFB class;
 *  getRfb(): the current connection; screen: the console area; isZoomed(): pinch zoom is on
 *  (the window size then isn't the view size, so following it would fight the zoom);
 *  onHidpi(on): the picture must be scaled to the window (HiDPI sizes are bigger than it).
 */
export function initResize({ select, hint, RFB, getRfb, screen, info, isZoomed = () => false, onHidpi = () => {}, key, canSend = () => true }) {
  const store = `vmm-screen-${key}`;
  const opts = [['fit', 'VM follows the window'], ['fit-hidpi', 'Follow the window, sharp (HiDPI)'], ['keep', "Keep the VM's size"],
    ...PRESETS.map(([w, h]) => [`${w}x${h}`, `${w} × ${h}`])];
  select.innerHTML = '';
  for (const [v, label] of opts) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    select.append(o);
  }
  select.value = opts.some(([v]) => v === localStorage.getItem(store)) ? localStorage.getItem(store) : 'fit';
  let timer = null;
  let supported = false;

  const box = () => ({ w: screen.clientWidth, h: screen.clientHeight });
  function apply() {
    const rfb = getRfb();
    const mode = select.value;
    onHidpi(mode === 'fit-hidpi');
    if (!rfb || !supported || !canSend() || rfb.viewOnly) return;
    if (mode.startsWith('fit') && isZoomed()) return;
    const t = targetSize(mode, box(), window.devicePixelRatio);
    if (!t || (t.w === rfb._fbWidth && t.h === rfb._fbHeight)) return;
    send(rfb, t);
    // a guest may refuse a size taller than it started with (a Linux text console can't grow):
    // then ask for the narrowest size the window allows instead of keeping the old one
    const plain = targetSize(mode, box(), window.devicePixelRatio, false);
    if (plain && (plain.w !== t.w || plain.h !== t.h)) {
      setTimeout(() => {
        if (getRfb() === rfb && select.value === mode && (rfb._fbWidth !== t.w || rfb._fbHeight !== t.h)) send(rfb, plain);
      }, 1500);
    }
  }
  function send(rfb, t) {
    try {
      RFB.messages.setDesktopSize(rfb._sock, t.w, t.h, rfb._screenID, rfb._screenFlags);
    } catch { /* the connection closed meanwhile */ }
  }
  const later = (ms = 400) => { clearTimeout(timer); timer = setTimeout(apply, ms); };
  function showSupport() {
    const why = cannotResize(info(), supported);
    select.disabled = !!why;
    select.title = why || 'How big the VM\'s screen is. "Follows the window" changes the VM\'s resolution when this window changes size.';
    if (hint) {
      hint.textContent = why || '';
      hint.classList.toggle('hidden', !why);
    }
  }

  select.onchange = () => { localStorage.setItem(store, select.value); apply(); };
  new ResizeObserver(() => { if (select.value.startsWith('fit')) later(); }).observe(screen);
  addEventListener('orientationchange', () => later(600));

  return {
    /** Call when a connection opens: the server tells noVNC whether it can resize a moment later. */
    connected() {
      supported = false;
      // a Linux text console keeps the rows it booted with, so a smaller screen hides the last lines
      if (info()?.textConsole && !localStorage.getItem(store)) select.value = 'keep';
      showSupport();
      for (const ms of [300, 1000, 2500]) {
        setTimeout(() => {
          const rfb = getRfb();
          if (!rfb || supported) return;
          // the server says whether the display follows (QEMU offers SetDesktopSize to every display)
          supported = !!rfb._supportsSetDesktopSize && info()?.resize !== false;
          showSupport();
          if (supported) apply();
        }, ms);
      }
    },
    /** Pinch zoom ended: catch up with the window. */
    refresh: () => later(),
    get mode() { return select.value; },
    get supported() { return supported; },
  };
}
