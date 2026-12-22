// Remote Desktop on a phone or tablet: a phone-shaped Windows desktop with StackMini's small
// floating bar on it.
//
//   zoom      tap = zoom in or back out · hold = choose how much
//   StackMini the session menu: mouse pointer or touch, Start, Ctrl+Alt+Del, disconnect
//   keyboard  the phone's keyboard, with a row of the keys it lacks
//
// The bar can be dragged along the top and side edges. Gestures come from console-touch.js.
import { initTouch } from '/console-touch.js';
import { KEYS, keysymOf, phoneDesktop, wordChange } from '/rdp-phone-util.js';

const $ = (s) => document.querySelector(s);
const HOLD_MS = 450, SLOP = 8;
const HINTS = {
  mouse: 'Drag to move the pointer and tap to click. Tap with two fingers, or hold, to right-click. Double-tap and drag to drag. Two fingers scroll; pinch to zoom.',
  touch: 'Tap what you want to click. Hold to right-click. Drag to drag. Two fingers scroll; pinch to zoom.',
};
export function initPhone({ Guacamole, getClient, getName, onHome, onDisconnect }) {
  document.body.classList.add('rdp-phone');
  const screen = $('#rdp-screen'), bar = $('#rdp-bar'), field = $('#rdp-type'), keyRow = $('#rdp-keys');
  const zoomer = $('#rdp-zoomer'), range = $('#rdp-zoom-range'), sheet = $('#rdp-sheet');
  let keyboardUp = false;
  let closedAt = 0; // when the keyboard last closed
  let full = null; // the space for the desktop without the keyboard

  // ---------- pointer and gestures ----------
  const pointer = {
    _sendMouse(x, y, mask) {
      const c = getClient();
      if (!c) return;
      c.sendMouseState(new Guacamole.Mouse.State({
        x, y, left: !!(mask & 1), middle: !!(mask & 2), right: !!(mask & 4), up: !!(mask & 8), down: !!(mask & 16),
      }), true);
      c.getDisplay().showCursor(touch.mode === 'mouse');
    },
  };
  const touch = initTouch({
    screen,
    getRfb: () => (getClient() ? pointer : null),
    getView: () => getClient()?.getDisplay().getElement() || null,
    drawPointer: false, // Windows' own pointer is on the picture
    holdRightClick: true,
    storageKey: 'vmm-rdp-touch-mode',
    onZoom: (z) => {
      $('#rdp-zoom').classList.toggle('on', z > 1);
      $('#rdp-zoom').setAttribute('aria-label', z > 1 ? 'Zoom out' : 'Zoom in');
      range.value = Math.round(z * 100);
      $('#rdp-zoom-out').textContent = `${Math.round(z * 100)}%`;
    },
  });

  // ---------- space ----------
  function room() {
    // Some iPhone browsers (Brave) shrink the page for the keyboard, and it is still small for a
    // moment after the keyboard closes: the desktop must not shrink with it
    if ((keyboardUp || Date.now() - closedAt < 500) && full) return full;
    const wasHidden = screen.classList.contains('hidden'); // on the sign-in form: show it just to measure
    screen.classList.remove('hidden');
    full = { width: screen.clientWidth, height: screen.clientHeight };
    screen.classList.toggle('hidden', wasHidden);
    return full;
  }

  // ---------- the bar: taps, holds and dragging ----------
  let place = { edge: 'top', at: 0.5 };
  try {
    const p = JSON.parse(localStorage.getItem('vmm-rdp-bar'));
    if (['top', 'left', 'right'].includes(p?.edge) && p.at >= 0 && p.at <= 1) place = { edge: p.edge, at: p.at };
  } catch { /* never moved: top middle */ }
  function placeBar() {
    bar.classList.toggle('side', place.edge !== 'top');
    const s = screen.getBoundingClientRect(), gap = 4;
    const w = bar.offsetWidth, h = bar.offsetHeight;
    const along = (start, len, size) => Math.max(start + gap, Math.min(start + len - size - gap, start + len * place.at - size / 2));
    bar.style.left = `${place.edge === 'top' ? along(s.left, s.width, w) : place.edge === 'left' ? s.left + gap : s.right - w - gap}px`;
    bar.style.top = `${place.edge === 'top' ? s.top + gap : along(s.top, s.height, h)}px`;
  }
  let grab = null; // a finger on the bar
  let tapped = null; // the button it tapped, for the click that follows
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault(); // the typing field keeps its focus, so the keyboard stays up
    if (grab) return;
    tapped = null;
    const button = e.target.closest('button');
    grab = { id: e.pointerId, x: e.clientX, y: e.clientY, button, moved: false, held: false };
    bar.setPointerCapture(e.pointerId);
    if (button?.id === 'rdp-zoom') {
      grab.timer = setTimeout(() => { if (grab) { grab.held = true; showZoomer(true); } }, HOLD_MS);
    }
  });
  bar.addEventListener('pointermove', (e) => {
    if (!grab || e.pointerId !== grab.id || grab.held) return;
    if (!grab.moved && Math.hypot(e.clientX - grab.x, e.clientY - grab.y) < SLOP) return;
    grab.moved = true;
    clearTimeout(grab.timer);
    showZoomer(false);
    const s = screen.getBoundingClientRect();
    const x = e.clientX - s.left, y = e.clientY - s.top;
    const near = Math.min(x, y, s.width - x);
    const edge = near === y ? 'top' : near === x ? 'left' : 'right';
    const at = edge === 'top' ? x / s.width : y / s.height;
    place = { edge, at: Math.max(0, Math.min(1, at)) };
    placeBar();
  });
  const drop = (e) => {
    if (!grab || e.pointerId !== grab.id) return;
    clearTimeout(grab.timer);
    if (grab.moved) localStorage.setItem('vmm-rdp-bar', JSON.stringify(place));
    const g = grab;
    grab = null;
    if (e.type === 'pointerup' && !g.moved && !g.held && g.button) tapped = g.button.id;
  };
  bar.addEventListener('pointerup', drop);
  bar.addEventListener('pointercancel', drop);
  // On an iPhone, the mouse events and click that follow a tap take the focus from the typing field,
  // which closes the keyboard. So a tap acts here and those never come.
  bar.addEventListener('touchend', (e) => {
    if (e.cancelable) e.preventDefault();
    const id = tapped;
    tapped = null;
    press(id);
  });
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  // a mouse, or VoiceOver and hardware keyboards, which click without a pointer (detail 0)
  bar.addEventListener('click', (e) => {
    const id = tapped || (e.detail === 0 ? e.target.closest('button')?.id : null);
    tapped = null;
    press(id);
  });
  function press(id) {
    if (id === 'rdp-zoom') { showZoomer(false); touch.setZoom(touch.zoom > 1 ? 1 : 2); }
    if (id === 'rdp-menu') openSheet();
    if (id === 'rdp-kbd') { if (keyboardUp) field.blur(); else field.focus({ preventScroll: true }); }
  }

  // ---------- zoom slider ----------
  let zoomerTimer = null;
  function showZoomer(on) {
    clearTimeout(zoomerTimer);
    zoomer.classList.toggle('hidden', !on);
    if (on) zoomerTimer = setTimeout(() => showZoomer(false), 4000);
  }
  range.addEventListener('input', () => { touch.setZoom(range.value / 100); showZoomer(true); });

  // ---------- keyboard ----------
  const SENTINEL = '__'; // keeps something to delete, so Backspace on an "empty" field still fires
  const mods = new Set(); // Ctrl / Alt / Shift / Win held for the next key
  let word = ''; // what a predictive keyboard has typed of the current word
  function setMod(m, on) {
    if (on) mods.add(m); else mods.delete(m);
    keyRow.querySelector(`[data-mod="${m}"]`).classList.toggle('on', on);
  }
  function key(...syms) {
    const c = getClient();
    if (!c) return;
    const all = [...[...mods].map((m) => KEYS[m]), ...syms];
    for (const k of all) c.sendKeyEvent(1, k);
    for (const k of all.reverse()) c.sendKeyEvent(0, k);
    for (const m of [...mods]) setMod(m, false);
  }
  const type = (text) => { for (const ch of text.replace(/\r\n?/g, '\n')) key(keysymOf(ch)); };
  function resetField() { field.value = SENTINEL; field.setSelectionRange(SENTINEL.length, SENTINEL.length); }
  field.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'insertCompositionText') { // can't be cancelled: send what changed
      const d = wordChange(word, e.data || '');
      for (let i = 0; i < d.back; i++) key(KEYS.back);
      type(d.type);
      word = e.data || '';
      return;
    }
    e.preventDefault();
    if (/^delete.*Backward$/.test(e.inputType)) key(KEYS.back);
    else if (e.inputType === 'deleteContentForward') key(KEYS.del);
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') key(KEYS.enter);
    else type(e.data ?? e.dataTransfer?.getData('text/plain') ?? '');
    resetField();
  });
  field.addEventListener('compositionend', () => { word = ''; resetField(); });
  // these make no input event
  field.addEventListener('keydown', (e) => {
    const name = { Escape: 'esc', Tab: 'tab', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[e.key];
    if (name) { e.preventDefault(); key(KEYS[name]); }
  });
  field.addEventListener('focus', () => { room(); resetField(); setKeyboard(true); });
  field.addEventListener('blur', () => setKeyboard(false)); // also the phone's own "Done"
  function setKeyboard(up) {
    if (keyboardUp && !up) closedAt = Date.now();
    keyboardUp = up;
    if (!up) { word = ''; for (const m of [...mods]) setMod(m, false); }
    keyRow.classList.toggle('hidden', !up);
    $('#rdp-kbd').classList.toggle('on', up);
    $('#rdp-kbd').setAttribute('aria-pressed', String(up));
    layout();
  }
  // The row must not take the focus, or the phone's keyboard closes and the row with it, before the
  // click arrives. An iPhone only leaves the focus alone when the touch itself is handled, so a tap
  // acts when the finger lifts; a finger that moved was scrolling the row.
  function pressRow(b) {
    if (b?.dataset.mod) setMod(b.dataset.mod, !mods.has(b.dataset.mod));
    else if (b) key(KEYS[b.dataset.key]);
  }
  let rowTap = null;
  keyRow.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    rowTap = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, button: e.target.closest('button') } : null;
  }, { passive: true });
  keyRow.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (rowTap && Math.hypot(t.clientX - rowTap.x, t.clientY - rowTap.y) > SLOP) rowTap = null;
  }, { passive: true });
  keyRow.addEventListener('touchcancel', () => { rowTap = null; });
  keyRow.addEventListener('touchend', (e) => {
    if (e.cancelable) e.preventDefault(); // no mouse events or click after this
    const b = rowTap?.button;
    rowTap = null;
    pressRow(b);
  });
  keyRow.addEventListener('mousedown', (e) => e.preventDefault());
  keyRow.addEventListener('click', (e) => pressRow(e.target.closest('button'))); // a mouse or VoiceOver
  // The phone's keyboard covers the page's bottom. The desktop keeps its size and slides so the
  // pointer stays in sight, instead of shrinking.
  function layout() {
    const v = window.visualViewport;
    const covered = keyboardUp && v ? Math.max(0, window.innerHeight - v.height - v.offsetTop) : 0;
    document.body.style.setProperty('--rdp-covered', `${covered}px`);
    screen.style.bottom = keyboardUp ? `${covered + keyRow.offsetHeight}px` : '';
    placeBar();
    if (getClient()) { touch.refresh(); touch.showPointer(); }
  }
  window.visualViewport?.addEventListener('resize', layout);
  window.visualViewport?.addEventListener('scroll', layout);
  window.addEventListener('resize', layout);

  // ---------- session menu ----------
  function drawMode() {
    for (const b of sheet.querySelectorAll('[data-touch]')) b.setAttribute('aria-pressed', String(b.dataset.touch === touch.mode));
    $('#rdp-touch-hint').textContent = HINTS[touch.mode];
  }
  function openSheet() {
    field.blur();
    showZoomer(false);
    $('#rdp-sheet-vm').textContent = getName();
    drawMode();
    sheet.classList.remove('hidden');
  }
  const closeSheet = () => sheet.classList.add('hidden');
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) return closeSheet();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.touch) {
      touch.setMode(b.dataset.touch);
      touch.showPointer();
      return drawMode();
    }
    closeSheet();
    ({
      start: () => key(KEYS.win),
      tasks: () => key(KEYS.win, KEYS.tab),
      cad: () => key(KEYS.ctrl, KEYS.alt, KEYS.del),
      home: onHome,
      disconnect: onDisconnect,
      close: () => {},
    })[b.dataset.do]();
  });

  return {
    room,
    desktopSize: () => { const r = room(); return phoneDesktop(r.width, r.height); },
    typing: () => keyboardUp,
    /** The desktop was scaled to the screen: put the zoom, the pointer and the bar back in place. */
    fitted() { touch.refresh(); touch.showPointer(); placeBar(); },
    start() {
      bar.classList.remove('hidden');
      field.classList.remove('hidden');
      touch.resetZoom();
      placeBar();
    },
    stop() {
      field.blur();
      for (const el of [bar, field, keyRow]) el.classList.add('hidden');
      showZoomer(false);
      closeSheet();
    },
  };
}
