// The parts of rdp-phone.js that need no page: key symbols, desktop size, predictive typing.

// X11 key symbols, which guacd takes
export const KEYS = {
  esc: 0xff1b, tab: 0xff09, enter: 0xff0d, back: 0xff08, left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54,
  del: 0xffff, home: 0xff50, end: 0xff57, pgup: 0xff55, pgdn: 0xff56,
  ctrl: 0xffe3, alt: 0xffe9, shift: 0xffe1, win: 0xffeb,
};
for (let i = 1; i <= 12; i++) KEYS[`f${i}`] = 0xffbd + i;

/**
 * How big a desktop to ask Windows for, given the space on the phone in CSS px. An iPhone's 402 px
 * get about 764 Windows pixels, so text is small but a window fits. Bigger
 * screens (tablets) get their own size. Widths are multiples of 4, which RDP needs.
 */
export function phoneDesktop(width, height) {
  const k = Math.max(1, Math.min(2, 764 / Math.max(1, Math.min(width, height))));
  return { width: Math.max(320, Math.round((width * k) / 4) * 4), height: Math.max(240, Math.round((height * k) / 2) * 2) };
}

/** Text the phone's keyboard changed from one state of a word to the next: characters to rub out, then to type. */
export function wordChange(before, after) {
  const a = [...before], b = [...after];
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return { back: a.length - same, type: b.slice(same).join('') };
}

export const keysymOf = (ch) => (ch === '\n' ? KEYS.enter : ch === '\t' ? KEYS.tab : ch.codePointAt(0) < 256 ? ch.codePointAt(0) : 0x01000000 + ch.codePointAt(0));
