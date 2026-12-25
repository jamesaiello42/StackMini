// VirusTotal: what other antivirus engines already said about a file, looked up by its SHA-256.
//
// Only the hash leaves the Mac, never the file, and only when someone clicks "Ask VirusTotal" on
// a finished file check. It needs your own API key in .env (VIRUSTOTAL_API_KEY; a free key
// allows 4 lookups a minute and 500 a day). Without a key the button says how to add one.
import express from 'express';
import { runner, wrap, bad } from './core.js';

const API = 'https://www.virustotal.com/api/v3/files/';
const TIMEOUT_MS = 20000;
const CACHE_MS = 60 * 60 * 1000; // a file's results change slowly: ask again after an hour
const cache = new Map(); // sha256 -> { at, result }

export const virusTotalKey = () => String(process.env.VIRUSTOTAL_API_KEY || '').trim();
export const isSha256 = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export const reportLink = (sha256) => `https://www.virustotal.com/gui/file/${sha256}`;

/** The parts of VirusTotal's answer the page shows. */
export function summarize(sha256, json) {
  const a = json?.data?.attributes || {};
  const s = a.last_analysis_stats || {};
  const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  const stats = { malicious: n(s.malicious), suspicious: n(s.suspicious), harmless: n(s.harmless), undetected: n(s.undetected) };
  const names = Object.values(a.last_analysis_results || {})
    .filter((r) => r && ['malicious', 'suspicious'].includes(r.category) && typeof r.result === 'string')
    .map((r) => r.result.slice(0, 100));
  const counts = new Map();
  for (const x of names) counts.set(x, (counts.get(x) || 0) + 1);
  return {
    found: true, sha256, link: reportLink(sha256), ...stats,
    engines: stats.malicious + stats.suspicious + stats.harmless + stats.undetected,
    names: [...counts.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([name]) => name),
    label: typeof a.popular_threat_classification?.suggested_threat_label === 'string' ? a.popular_threat_classification.suggested_threat_label.slice(0, 100) : null,
    analysedAt: Number.isFinite(a.last_analysis_date) ? new Date(a.last_analysis_date * 1000).toISOString() : null,
  };
}

/** Look a SHA-256 up. { found: false } when VirusTotal has never seen the file. */
export async function lookup(sha256, { key = virusTotalKey(), fetchFn = fetch, now = Date.now() } = {}) {
  if (!isSha256(sha256)) throw bad('bad SHA-256');
  if (!key) throw bad('VirusTotal is not set up: add VIRUSTOTAL_API_KEY to .env (see README → Check a file)', 409);
  const hit = cache.get(sha256);
  if (hit && now - hit.at < CACHE_MS) return hit.result;
  let r;
  try {
    r = await fetchFn(API + sha256, { headers: { 'x-apikey': key, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw bad(`Couldn't reach VirusTotal (${e.name === 'TimeoutError' ? 'no answer in 20 s' : e.message})`, 502);
  }
  let result;
  if (r.status === 404) result = { found: false, sha256, link: reportLink(sha256) };
  else if (r.status === 401 || r.status === 403) throw bad('VirusTotal did not accept the API key in .env', 502);
  else if (r.status === 429) throw bad("VirusTotal's limit for your key was reached (4 lookups a minute, 500 a day): try again later", 429);
  else if (!r.ok) throw bad(`VirusTotal answered ${r.status}`, 502);
  else {
    const json = await r.json().catch(() => null);
    if (!json?.data) throw bad("VirusTotal's answer couldn't be read: try again", 502);
    result = summarize(sha256, json);
  }
  if (!result.found || result.engines) cache.set(sha256, { at: now, result }); // still being checked: ask again next time
  return result;
}

export const virusTotalRoutes = express.Router();

virusTotalRoutes.get('/api/virustotal', wrap(async (req, res) => res.json({ configured: !!virusTotalKey() })));

virusTotalRoutes.post('/api/filechecks/:id/virustotal', wrap(async (req, res) => {
  if (!/^fck[a-f0-9]{8}$/.test(req.params.id)) throw bad('bad run id');
  const run = await runner('GET', `/api/filechecks/${req.params.id}`);
  if (!isSha256(run?.sha256)) throw bad("This check doesn't have its file yet", 409);
  res.json(await lookup(run.sha256));
}));
