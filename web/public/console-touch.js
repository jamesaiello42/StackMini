// Touch control for the console, modelled on mobile VNC viewers (RealVNC Viewer, Jump Desktop):
//
// Mouse mode (default): the screen is a trackpad.
//   drag = move the pointer · tap = click · double-tap and drag = drag (select, move windows)
//   two-finger tap = right-click · two-finger drag = scroll · three-finger tap = middle click
//   pinch = zoom in (the view follows the pointer)
// Touch mode: you touch what you want.
//   tap = click there · hold = right-click · drag = drag there
//   two-finger drag = scroll (or pan while zoomed in) · pinch = zoom
//
// Events are caught on the #screen container before noVNC's own gesture handler sees them,
// so the two never fight. Zoom is a CSS transform on noVNC's canvas; pointer positions are
// worked out from the canvas's on-screen box, so they stay right at any zoom.

const TAP_MS = 250, TAP_SLOP = 10, HOLD_MS = 550, DOUBLE_MS = 300;
const LEFT = 1, MIDDLE = 2, RIGHT = 4, WHEEL_UP = 8, WHEEL_DOWN = 16, WHEEL_LEFT = 32, WHEEL_RIGHT = 64;

// viewOnly (a view-only share link): pinch zoom and panning only; nothing is sent to the VM.
// Remote Desktop (rdp-phone.js) uses the same gestures on Guacamole's display:
//   getView = the element to zoom · drawPointer = false when the remote screen draws its own pointer
//   holdRightClick = in mouse mode, tap and hold is a right-click too
export function initTouch({ screen, getRfb, onZoom = () => {}, viewOnly = false, getView = () => screen.querySelector('canvas'),
  drawPointer = true, holdRightClick = false, storageKey = 'vmm-touch-mode' }) {
  let mode = viewOnly ? 'touch' : localStorage.getItem(storageKey) || 'mouse';
  let zoom = 1, tx = 0, ty = 0;      // view transform (screen px)
  let cx = null, cy = null;          // pointer, in canvas CSS px (unzoomed)
  let buttons = 0;
  let g = null;                      // current gesture
  let lastTap = { t: 0, x: 0, y: 0 };

  const cursor = document.createElement('div');
  cursor.id = 'touch-cursor';
  cursor.innerHTML = '<svg viewBox="0 0 16 24" width="16" height="24"><path d="M1 1v19l5-5 3.5 7.5 3-1.4L9 13.6h7z" fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  document.body.append(cursor);

  // the transform that is on the element now, so its unzoomed box can be worked out from the screen
  let shown = { el: null, zoom: 1, tx: 0, ty: 0 };
  const canvas = () => {
    const el = getView();
    if (el && el !== shown.el) shown = { el, zoom: 1, tx: 0, ty: 0 };
    return el;
  };
  const box = () => canvas()?.getBoundingClientRect();
  // canvas CSS size without zoom
  const size = () => { const r = box(); return r ? { w: r.width / shown.zoom, h: r.height / shown.zoom } : { w: 0, h: 0 }; };
  const toCanvas = (clientX, clientY) => { const r = box(); return { x: (clientX - r.left) / shown.zoom, y: (clientY - r.top) / shown.zoom }; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function send(x, y, mask) {
    const rfb = getRfb();
    if (viewOnly || !rfb || !canvas()) return;
    const { w, h } = size();
    rfb._sendMouse(clamp(x, 0, w - 1), clamp(y, 0, h - 1), mask);
  }
  const click = (x, y, b = LEFT) => { send(x, y, buttons | b); send(x, y, buttons); };
  function wheel(x, y, dx, dy) {
    const steps = (n, up, down) => { for (let i = 0; i < Math.abs(n); i++) click(x, y, n < 0 ? up : down); };
    steps(dy, WHEEL_UP, WHEEL_DOWN);
    steps(dx, WHEEL_LEFT, WHEEL_RIGHT);
  }

  // ---------- zoom and pan ----------
  // The canvas is scaled from its top-left corner and then moved by (tx, ty), so on screen it
  // sits at base.left + tx and is base.width * zoom wide.
  function baseBox() {
    const r = box();
    return r && { left: r.left - shown.tx, top: r.top - shown.ty, w: r.width / shown.zoom, h: r.height / shown.zoom };
  }
  function fitAxis(t, base, len, hostStart, hostLen) {
    if (len <= hostLen) return hostStart + (hostLen - len) / 2 - base; // smaller than the screen: centre it
    return clamp(t, hostStart + hostLen - len - base, hostStart - base); // bigger: no empty edges
  }
  // the picture is bigger than the space for it: zoomed in, or the phone's keyboard covers part of it
  function overflows() {
    const { w, h } = size();
    return zoom > 1 || h > screen.clientHeight + 1 || w > screen.clientWidth + 1;
  }
  function applyView() {
    const c = canvas();
    if (!c) return;
    const b = baseBox();
    const host = screen.getBoundingClientRect();
    if (zoom < 1) zoom = 1;
    if (!overflows()) { tx = 0; ty = 0; } else {
      tx = fitAxis(tx, b.left, b.w * zoom, host.left, host.width);
      ty = fitAxis(ty, b.top, b.h * zoom, host.top, host.height);
    }
    c.style.transformOrigin = '0 0';
    c.style.transform = zoom === 1 && !tx && !ty ? '' : `translate(${tx}px, ${ty}px) scale(${zoom})`;
    shown = { el: c, zoom, tx, ty };
    if (cx != null && b.w) { cx = clamp(cx, 0, b.w - 1); cy = clamp(cy, 0, b.h - 1); }
    drawCursor();
    onZoom(zoom);
  }
  function zoomAt(newZoom, clientX, clientY) {
    const b = baseBox();
    if (!b) return;
    // keep the point under the fingers still
    const lx = (clientX - b.left - tx) / zoom, ly = (clientY - b.top - ty) / zoom;
    zoom = clamp(newZoom, 1, 6);
    tx = clientX - b.left - lx * zoom;
    ty = clientY - b.top - ly * zoom;
    applyView();
  }
  function follow() {
    // in mouse mode the view scrolls to keep the pointer in sight
    if (cx == null || !canvas() || !overflows()) return;
    const r = box(), host = screen.getBoundingClientRect();
    const sx = r.left + cx * zoom, sy = r.top + cy * zoom, m = 40;
    if (sx < host.left + m) tx += host.left + m - sx;
    if (sx > host.right - m) tx -= sx - (host.right - m);
    if (sy < host.top + m) ty += host.top + m - sy;
    if (sy > host.bottom - m) ty -= sy - (host.bottom - m);
    applyView();
  }
  function drawCursor() {
    const r = box();
    if (!drawPointer || mode !== 'mouse' || cx == null || !r || !getRfb()) { cursor.style.display = 'none'; return; }
    cursor.style.display = 'block';
    cursor.style.transform = `translate(${r.left + cx * zoom - 1}px, ${r.top + cy * zoom - 1}px)`;
  }
  function centerPointer() {
    const { w, h } = size();
    if (w) { cx = w / 2; cy = h / 2; }
  }

  // ---------- gestures ----------
  const pts = (e) => [...e.touches].map((t) => ({ x: t.clientX, y: t.clientY }));
  const mid = (p) => ({ x: p.reduce((s, q) => s + q.x, 0) / p.length, y: p.reduce((s, q) => s + q.y, 0) / p.length });
  const dist = (p) => (p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y));

  function start(e) {
    if (!getRfb() || !canvas()) return;
    e.preventDefault();
    e.stopPropagation();
    const p = pts(e);
    if (!g) {
      const now = Date.now();
      const near = Math.hypot(p[0].x - lastTap.x, p[0].y - lastTap.y) < 40;
      g = { t0: now, start: p, last: p, fingers: p.length, moved: false, kind: null, hold: null,
        dragArmed: mode === 'mouse' && now - lastTap.t < DOUBLE_MS && near, scrollAcc: { x: 0, y: 0 } };
      if (mode === 'touch' && p.length === 1) {
        const at = toCanvas(p[0].x, p[0].y);
        cx = at.x; cy = at.y;
        send(cx, cy, 0);
        g.hold = setTimeout(() => { if (g && !g.moved && g.fingers === 1) { g.kind = 'held'; click(cx, cy, RIGHT); } }, HOLD_MS);
      }
      if (mode === 'mouse' && cx == null) centerPointer();
      if (mode === 'mouse' && holdRightClick && p.length === 1 && !g.dragArmed) {
        g.hold = setTimeout(() => { if (g && !g.moved && g.fingers === 1) { g.kind = 'held'; click(cx, cy, RIGHT); } }, HOLD_MS);
      }
    } else {
      g.fingers = Math.max(g.fingers, p.length);
      g.start = p; g.last = p;
      g.d0 = dist(p); g.z0 = zoom;
      clearTimeout(g.hold);
    }
  }

  function move(e) {
    if (!g) return;
    e.preventDefault();
    e.stopPropagation();
    const p = pts(e);
    const m0 = mid(g.last), m1 = mid(p);
    const total = Math.hypot(m1.x - mid(g.start).x, m1.y - mid(g.start).y);
    if (total > TAP_SLOP) { g.moved = true; clearTimeout(g.hold); }
    if (p.length === 1 && g.fingers === 1) {
      const dx = p[0].x - g.last[0].x, dy = p[0].y - g.last[0].y;
      if (mode === 'mouse') {
        if (g.dragArmed && !g.kind && g.moved) { g.kind = 'drag'; buttons = LEFT; send(cx, cy, buttons); }
        // pointer speed grows with finger speed, like a trackpad
        const v = Math.hypot(dx, dy), accel = (1 + Math.min(v, 30) / 12) / zoom;
        const { w, h } = size();
        cx = clamp(cx + dx * accel, 0, w - 1);
        cy = clamp(cy + dy * accel, 0, h - 1);
        send(cx, cy, buttons);
        follow();
      } else if (g.moved && g.kind !== 'held') {
        clearTimeout(g.hold);
        const at = toCanvas(p[0].x, p[0].y);
        if (!g.kind) { g.kind = 'drag'; const s = toCanvas(g.start[0].x, g.start[0].y); buttons = LEFT; send(s.x, s.y, buttons); }
        cx = at.x; cy = at.y;
        send(cx, cy, buttons);
      }
    } else if (p.length >= 2) {
      g.d0 ||= dist(g.start); g.z0 ||= zoom;
      const d = dist(p);
      if (!g.kind && g.d0 && Math.abs(d / g.d0 - 1) > 0.12) g.kind = 'pinch';
      else if (!g.kind && g.moved) g.kind = 'two-drag';
      if (g.kind === 'pinch') {
        tx += m1.x - m0.x; ty += m1.y - m0.y;
        zoomAt(g.z0 * (d / g.d0), m1.x, m1.y);
      } else if (g.kind === 'two-drag') {
        if (mode === 'touch' && overflows()) { tx += m1.x - m0.x; ty += m1.y - m0.y; applyView(); }
        else {
          // natural scrolling: fingers up = content up = wheel down
          g.scrollAcc.x += m0.x - m1.x; g.scrollAcc.y += m0.y - m1.y;
          const sx = Math.trunc(g.scrollAcc.x / 24), sy = Math.trunc(g.scrollAcc.y / 24);
          if (sx || sy) {
            g.scrollAcc.x -= sx * 24; g.scrollAcc.y -= sy * 24;
            if (mode === 'touch') { const at = toCanvas(m1.x, m1.y); cx = at.x; cy = at.y; }
            wheel(cx, cy, sx, sy);
          }
        }
      }
    }
    g.last = p;
    drawCursor();
  }

  function end(e) {
    if (!g) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.touches.length) { g.last = pts(e); return; }
    clearTimeout(g.hold);
    const quick = Date.now() - g.t0 < TAP_MS * (g.fingers > 1 ? 1.6 : 1);
    if (g.kind === 'drag') { buttons = 0; send(cx, cy, 0); }
    else if (!g.moved && !g.kind && quick && e.type !== 'touchcancel') { // the phone took the touch over: not a tap
      if (g.fingers === 1) {
        click(cx, cy, LEFT);
        lastTap = { t: Date.now(), x: g.start[0].x, y: g.start[0].y };
      } else if (g.fingers === 2) {
        if (mode === 'touch') { const at = toCanvas(mid(g.start).x, mid(g.start).y); cx = at.x; cy = at.y; }
        click(cx, cy, RIGHT);
      } else click(cx, cy, MIDDLE);
    }
    g = null;
    drawCursor();
  }

  for (const [type, fn] of [['touchstart', start], ['touchmove', move], ['touchend', end], ['touchcancel', end]]) {
    screen.addEventListener(type, fn, { capture: true, passive: false });
  }
  new ResizeObserver(() => applyView()).observe(screen);

  return {
    get mode() { return mode; },
    setMode(m) {
      mode = m === 'touch' ? 'touch' : 'mouse';
      localStorage.setItem(storageKey, mode);
      if (mode === 'mouse' && cx == null) centerPointer();
      drawCursor();
    },
    resetZoom() { zoom = 1; applyView(); },
    /** Zoom to z, around the pointer (mouse mode) or the middle of the screen. */
    setZoom(z) {
      const r = box(), host = screen.getBoundingClientRect();
      if (!r) return;
      const at = mode === 'mouse' && cx != null;
      zoomAt(z, at ? r.left + cx * shown.zoom : host.left + host.width / 2, at ? r.top + cy * shown.zoom : host.top + host.height / 2);
    },
    /** Puts the pointer on the remote screen (in the middle the first time) and keeps it in sight. */
    showPointer() {
      if (mode === 'mouse' && cx == null) centerPointer();
      if (cx == null) return;
      send(cx, cy, buttons);
      follow();
    },
    get zoom() { return zoom; },
    refresh() { applyView(); },
  };
}
