// The list of installer ISOs.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('ISO catalog: the newest point release wins, whatever digits the architecture has', async () => {
  const { versionKey } = await import('../src/catalog.js');
  const newest = (names) => [...names].sort((a, b) => versionKey(a).localeCompare(versionKey(b))).pop();
  assert.equal(newest(['ubuntu-26.04.1-live-server-arm64.iso', 'ubuntu-26.04-live-server-arm64.iso']), 'ubuntu-26.04.1-live-server-arm64.iso');
  assert.equal(newest(['ubuntu-24.04.10-live-server-amd64.iso', 'ubuntu-24.04.9-live-server-amd64.iso']), 'ubuntu-24.04.10-live-server-amd64.iso');
  assert.equal(newest(['debian-13.10.0-arm64-netinst.iso', 'debian-13.8.0-arm64-netinst.iso']), 'debian-13.10.0-arm64-netinst.iso');
  assert.equal(newest(['alpine-virt-3.25.1-aarch64.iso', 'alpine-virt-3.9.0-aarch64.iso']), 'alpine-virt-3.25.1-aarch64.iso');
});

test('ISO catalog: every Linux ISO for x86-64 has an ARM64 one too, listed first', async () => {
  // An x86-64 desktop on Apple Silicon is emulated and many times slower, so the
  // native ISO must exist and come before it
  const { CATALOG } = await import('../src/catalog.js');
  for (const [i, c] of CATALOG.entries()) {
    if (c.os !== 'linux' || c.arch !== 'x86_64') continue;
    const arm = CATALOG.findIndex((o) => o.name === c.name && o.arch === 'aarch64');
    assert.ok(arm >= 0, `${c.name} has an ARM64 ISO`);
    assert.ok(arm < i, `${c.name}: ARM64 comes first`);
  }
  const ubuntu = CATALOG.find((c) => c.id === 'ubuntu-2604-desktop-arm64');
  assert.ok(ubuntu.resolve.pattern.test('ubuntu-26.04.1-desktop-arm64.iso'));
  assert.ok(!ubuntu.resolve.pattern.test('ubuntu-26.04.1-desktop-amd64.iso'));
  const noble = CATALOG.find((c) => c.id === 'ubuntu-2404-desktop-amd64');
  assert.equal(noble.resolve.pattern.exec('<a href="ubuntu-24.04.5.1-desktop-amd64.iso">')[0], 'ubuntu-24.04.5.1-desktop-amd64.iso', 'an image that was made again');
  const kali = CATALOG.find((c) => c.id === 'kali-installer-arm64');
  assert.ok(kali.resolve.pattern.test('kali-linux-2026.3-installer-arm64.iso'));
  assert.ok(kali.resolve.pattern.test('kali-linux-2026.3a-installer-arm64.iso'));
  assert.ok(!kali.resolve.pattern.test('kali-linux-2026.3-installer-netinst-arm64.iso'), 'the full installer, not netinst');
  assert.ok(!kali.resolve.pattern.test('kali-linux-2026.3-installer-amd64.iso'));
});

test('ISO catalog: a listing that redirects resolves the file against the page it landed on', async () => {
  const { CATALOG, resolveEntry } = await import('../src/catalog.js');
  const kali = CATALOG.find((c) => c.id === 'kali-installer-arm64');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, url: 'https://mirror.example/base-images/kali-2026.3/',
    text: async () => '<a href="kali-linux-2026.3-installer-arm64.iso">x</a> <a href="kali-linux-2026.3-installer-amd64.iso">y</a>' });
  try {
    const r = await resolveEntry(kali);
    assert.equal(r.filename, 'kali-linux-2026.3-installer-arm64.iso');
    assert.equal(r.url, 'https://mirror.example/base-images/kali-2026.3/kali-linux-2026.3-installer-arm64.iso');
    globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    await assert.rejects(resolveEntry(kali), (e) => e.status === 502 && /Couldn't reach \S+ .*\(ENOTFOUND\)/.test(e.message));
  } finally { globalThis.fetch = realFetch; }
});
