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

/** Types text into the VM through a noVNC RFB connection. */
export async function typeInto(rfb, text) {
  for (const ch of text) {
    for (const [keysym, code, down] of keyEvents(ch)) rfb.sendKey(keysym, code, down);
    await new Promise((r) => setTimeout(r, 8));
  }
}
