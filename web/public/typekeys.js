// Typing text into the VM, one key at a time (console "Paste" and "Type clipboard").
//
// QEMU's VNC server turns each key into a PC scancode. Sent as a bare keysym, a character that
// needs Shift (":" "A" "?") becomes its unshifted key (";" "a" "/"), so Shift has to be pressed
// around it, with the physical key's KeyboardEvent.code. Laid out for a US keyboard in the VM.

const SHIFT = [0xffe1, 'ShiftLeft'];
const PUNCT = {
  ' ': ['Space'], '-': ['Minus'], '_': ['Minus', true], '=': ['Equal'], '+': ['Equal', true],
  '[': ['BracketLeft'], '{': ['BracketLeft', true], ']': ['BracketRight'], '}': ['BracketRight', true],
  '\\': ['Backslash'], '|': ['Backslash', true], ';': ['Semicolon'], ':': ['Semicolon', true],
  "'": ['Quote'], '"': ['Quote', true], ',': ['Comma'], '<': ['Comma', true], '.': ['Period'], '>': ['Period', true],
  '/': ['Slash'], '?': ['Slash', true], '`': ['Backquote'], '~': ['Backquote', true],
};
const SHIFTED_DIGITS = ')!@#$%^&*(';

/**
 * Lets go of the ⌘ key, which is the Windows key in the VM. Let go by itself, it counts as a tap, and
 * a tap opens Ubuntu's search or Windows' Start menu. With another key pressed meanwhile it doesn't.
 */
export const LET_GO_OF_META = [
  [0xffe3, 'ControlLeft', true], [0xffeb, 'MetaLeft', false], [0xffec, 'MetaRight', false], [0xffe3, 'ControlLeft', false],
];

/** The key presses for one character: [keysym, code, down] events, Shift included when needed. */
export function keyEvents(ch) {
  if (ch === '\r') return [];
  if (ch === '\n') return [[0xff0d, 'Enter', true], [0xff0d, 'Enter', false]];
  if (ch === '\t') return [[0xff09, 'Tab', true], [0xff09, 'Tab', false]];
  const cp = ch.codePointAt(0);
  const keysym = cp < 256 ? cp : 0x01000000 + cp;
  let code = null;
  let shift = false;
  if (/^[a-z]$/.test(ch)) code = `Key${ch.toUpperCase()}`;
  else if (/^[A-Z]$/.test(ch)) { code = `Key${ch}`; shift = true; }
  else if (/^[0-9]$/.test(ch)) code = `Digit${ch}`;
  else if (SHIFTED_DIGITS.includes(ch)) { code = `Digit${SHIFTED_DIGITS.indexOf(ch)}`; shift = true; }
  else if (PUNCT[ch]) [code, shift = false] = PUNCT[ch];
  const press = [[keysym, code, true], [keysym, code, false]];
  return shift ? [[...SHIFT, true], ...press, [...SHIFT, false]] : press;
}

// An emulated guest (x86-64 Windows on Apple Silicon) misses keys sent back to back and repeats
// ones whose release comes late, so it gets each key held briefly and more time between them
// (found in a Windows 10 x64 install, 2026-12-20). About 40 characters a second, or 12 when slow.
//
// QEMU's USB keyboard takes one key event every 8 ms and queues only 16: sent faster, a text of
// more than about 150 characters lost keys, or left one held down and repeating. So every event,
// Shift included, waits its turn.
export const PACE = { normal: { eventMs: 11, holdMs: 0, gapMs: 0 }, slow: { eventMs: 11, holdMs: 30, gapMs: 50 } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sends [keysym, code, down] events, each in its turn, through a noVNC RFB connection. */
export async function sendKeys(rfb, events, { slow = false } = {}) {
  const { eventMs, holdMs, gapMs } = slow ? PACE.slow : PACE.normal;
  for (const [keysym, code, down] of events) {
    if (!down && holdMs) await wait(holdMs);
    rfb.sendKey(keysym, code, down);
    await wait(eventMs);
  }
  if (gapMs) await wait(gapMs);
}

const typing = new WeakMap(); // console connection -> the last text's typing
/** Types text into the VM. */
export function typeInto(rfb, text, how) {
  // a second text waits for the first: typed at the same time, their letters would mix
  const typed = (typing.get(rfb) || Promise.resolve()).catch(() => {}).then(async () => {
    for (const ch of text) await sendKeys(rfb, keyEvents(ch), how);
  });
  typing.set(rfb, typed);
  return typed;
}
