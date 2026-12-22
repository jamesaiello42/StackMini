// Does the Mac run on the mains, on its battery or on a UPS? macOS sees a UPS that is connected by USB.
import { run } from './util.js';

/** `pmset -g batt` -> { source: 'mains' | 'battery' | 'ups', percent, present } */
export function parsePmset(text) {
  const from = String(text).match(/Now drawing from '([^']+)'/)?.[1];
  if (!from) return null;
  const levels = [...String(text).matchAll(/^ ?-.*?\t\s*(\d{1,3})%;/gm)].map((m) => Number(m[1])).filter((n) => n <= 100);
  return {
    source: /ups/i.test(from) ? 'ups' : /battery/i.test(from) ? 'battery' : 'mains',
    // with both a battery and a UPS, the emptier one decides
    percent: levels.length ? Math.min(...levels) : null,
    present: levels.length > 0,
  };
}

/** { supported, source, percent, present } */
export async function powerSource() {
  if (process.platform !== 'darwin') return { supported: false };
  const { stdout } = await run('pmset', ['-g', 'batt']);
  const p = parsePmset(stdout);
  return p ? { supported: true, ...p } : { supported: false };
}
