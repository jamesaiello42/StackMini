// VirusTotal lookups (src/virustotal.js), with a fake fetch: nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// the module loads the web app's core, which makes its data folder: use a scratch one
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vmm-vt-'));
const { lookup, summarize, isSha256, reportLink } = await import('../src/virustotal.js');

const sha = (c) => c.repeat(64);
const answer = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => json });

test('virustotal: only the hash goes out, with the key in a header', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => { calls.push({ url, opts }); return answer(404); };
  const r = await lookup(sha('a'), { key: 'k-123', fetchFn });
  assert.deepEqual(r, { found: false, sha256: sha('a'), link: reportLink(sha('a')) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://www.virustotal.com/api/v3/files/${sha('a')}`);
  assert.equal(calls[0].opts.headers['x-apikey'], 'k-123');
  assert.equal(calls[0].opts.body, undefined);
  assert.ok(!calls[0].url.includes('k-123'), 'the key is not in the address');
});

test('virustotal: counts, names and cache', async () => {
  let n = 0;
  const json = { data: { attributes: {
    last_analysis_stats: { malicious: 4, suspicious: 1, harmless: 0, undetected: 60, timeout: 2 },
    last_analysis_results: {
      A: { category: 'malicious', result: 'EICAR-Test-File' }, B: { category: 'malicious', result: 'EICAR-Test-File' },
      C: { category: 'malicious', result: 'Eicar' }, D: { category: 'undetected', result: null }, E: { category: 'suspicious', result: '<img src=x>' },
    },
    popular_threat_classification: { suggested_threat_label: 'eicar/test' },
    last_analysis_date: 1767225600,
  } } };
  const fetchFn = async () => { n++; return answer(200, json); };
  const r = await lookup(sha('b'), { key: 'k', fetchFn, now: 1000 });
  assert.equal(r.found, true);
  assert.equal(r.malicious, 4);
  assert.equal(r.suspicious, 1);
  assert.equal(r.engines, 65);
  assert.equal(r.names[0], 'EICAR-Test-File', 'the most common name first');
  assert.ok(r.names.includes('<img src=x>'), 'names are data; the page escapes them');
  assert.equal(r.label, 'eicar/test');
  assert.equal(r.analysedAt, '2026-01-01T00:00:00.000Z');
  await lookup(sha('b'), { key: 'k', fetchFn, now: 1000 + 60_000 });
  assert.equal(n, 1, 'asked once within the hour');
  await lookup(sha('b'), { key: 'k', fetchFn, now: 1000 + 2 * 3600_000 });
  assert.equal(n, 2, 'asked again after an hour');
});

test('virustotal: clear errors, and nothing sent without a key or with a bad hash', async () => {
  let sent = 0;
  const f = (status) => async () => { sent++; return answer(status, {}); };
  await assert.rejects(lookup(sha('c'), { key: '', fetchFn: f(200) }), (e) => e.status === 409 && /VIRUSTOTAL_API_KEY/.test(e.message));
  await assert.rejects(lookup('nothex', { key: 'k', fetchFn: f(200) }), (e) => e.status === 400);
  await assert.rejects(lookup(sha('C'), { key: 'k', fetchFn: f(200) }), (e) => e.status === 400, 'lower-case hex only');
  assert.equal(sent, 0);
  await assert.rejects(lookup(sha('d'), { key: 'secret-key', fetchFn: f(401) }), (e) => e.status === 502 && !e.message.includes('secret-key'));
  await assert.rejects(lookup(sha('e'), { key: 'k', fetchFn: f(429) }), (e) => e.status === 429);
  await assert.rejects(lookup(sha('f'), { key: 'k', fetchFn: f(500) }), (e) => e.status === 502);
  await assert.rejects(lookup(sha('1'), { key: 'k', fetchFn: async () => { throw new Error('offline'); } }), (e) => e.status === 502 && /offline/.test(e.message));
  await assert.rejects(lookup(sha('3'), { key: 'k', fetchFn: f(200) }), (e) => e.status === 502 && /couldn't be read/.test(e.message), 'an answer without a report is no clean file');
  let checked = 0;
  const report = async () => answer(200, { data: { attributes: { last_analysis_stats: { undetected: checked } } } });
  assert.equal((await lookup(sha('4'), { key: 'k', fetchFn: report })).engines, 0);
  checked = 60;
  assert.equal((await lookup(sha('4'), { key: 'k', fetchFn: report })).engines, 60, 'not remembered before an engine has checked it');
  assert.equal(isSha256(sha('0')), true);
  assert.deepEqual(summarize(sha('2'), null).engines, 0, 'an empty answer is no crash');
});
