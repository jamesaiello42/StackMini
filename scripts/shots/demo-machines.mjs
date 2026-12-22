// The made-up machines in the pictures. Nothing here comes from a real StackMini: change a name or
// a number here and every picture has it. Use only made-up names, and addresses from the ranges
// that are set aside for examples (192.0.2.x), or private.mjs refuses the picture.
import { CLOUD_IMAGES } from '../../web/src/catalog.js';

const GB = 1024 ** 3;
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export const HOST = 'demo-mac';
export const HOME = '/Users/demo';
export const DATA = `${HOME}/VMManager`;
export const LOGIN = 'demo';
const ago = (ms) => new Date(Date.now() - ms).toISOString();

const linux = (user = 'demo') => ({ username: user, sshKeys: [], packages: ['qemu-guest-agent'] });
const ssh = (host) => ({ proto: 'tcp', host, guest: 22 });

// vm: what the web app has saved. now: what the runner says about it. use: its numbers while it is on.
export const machines = () => [
  { vm: { id: 'de300001', name: 'web-server', os: 'linux', cpus: 2, memoryMB: 4096, diskGB: 40, favorite: true, tags: ['web'], notes: 'Company website',
    cloudInit: linux(), portForwards: [ssh(2222), { proto: 'tcp', host: 8081, guest: 80 }], links: [{ name: 'Website', port: 80, path: '/' }],
    backup: { schedule: 'daily', time: '03:00', keep: 7 }, updates: { at: ago(3 * HOUR), count: 12, security: 4 } },
  now: { running: true, pid: 4101, space: [{ mount: '/', totalBytes: 38 * GB, freeBytes: 26 * GB, low: false }] }, use: { cpu: 18, ramMB: 1690, diskGB: 11.2, net: 340_000 }, screen: 'terminal' },
  { vm: { id: 'de300002', name: 'dev-desktop', os: 'linux', cpus: 4, memoryMB: 8192, diskGB: 80, tags: ['dev'], notes: 'Linux desktop for coding',
    cloudInit: linux(), portForwards: [ssh(2223)], audio: 'on' },
  now: { running: true, pid: 4102, space: [{ mount: '/', totalBytes: 78 * GB, freeBytes: 47 * GB, low: false }] }, use: { cpu: 31, ramMB: 4720, diskGB: 29.6, net: 90_000 }, screen: 'desktop' },
  { vm: { id: 'de300003', name: 'media-server', os: 'linux', cpus: 4, memoryMB: 6144, diskGB: 120, tags: ['home', 'web'], cloudInit: linux(),
    apps: ['jellyfin', 'home-assistant', 'uptime-kuma'], portForwards: [ssh(2224), ...[8096, 8123, 3001].map((p) => ({ proto: 'tcp', host: p, guest: p }))] },
  now: { running: true, pid: 4103, space: [{ mount: '/', totalBytes: 117 * GB, freeBytes: 58 * GB, low: false }] }, use: { cpu: 9, ramMB: 2890, diskGB: 57.4, net: 1_900_000 }, screen: 'login' },
  { vm: { id: 'de300004', name: 'database', os: 'linux', cpus: 2, memoryMB: 4096, diskGB: 60, tags: ['web'], cloudInit: linux(), portForwards: [ssh(2225)] },
    now: { running: false, suspended: true }, use: { diskGB: 18.3 } },
  { vm: { id: 'de300005', name: 'windows-test', os: 'windows', cpus: 4, memoryMB: 8192, diskGB: 100, tags: ['test'], notes: 'For trying installers', tpm: true, rdp: { enabled: true, port: 33890 } },
    now: { running: false }, use: { diskGB: 41.8 } },
  { vm: { id: 'de300006', name: 'build-runner', os: 'linux', cpus: 6, memoryMB: 8192, diskGB: 60, tags: ['dev', 'test'], cloudInit: linux(), portForwards: [ssh(2226)] },
    now: { running: false }, use: { diskGB: 22.9 } },
  { vm: { id: 'de300007', name: 'ubuntu-template', os: 'linux', cpus: 2, memoryMB: 2048, diskGB: 20, template: true, cloudInit: linux(), portForwards: [] },
    now: { running: false }, use: { diskGB: 3.1 } },
].map((m) => ({ ...m, vm: { engine: 'qemu', arch: 'aarch64', firmware: 'uefi', display: 'virtio', portForwards: [], createdAt: ago(40 * DAY), ...m.vm } }));

/** A week of numbers per machine and for the Mac, busier during the day. */
export function history(list) {
  const step = 5 * MIN, now = Math.floor(Date.now() / step) * step;
  const rows = (cpu, ramMB, diskGB, mbps, on = true) => Array.from({ length: 7 * 288 }, (_, i) => {
    const t = now - (7 * 288 - i) * step;
    if (!on) return [t, null, null, diskGB];
    const day = 0.65 + 0.45 * Math.sin((((t % DAY) / DAY) - 0.3) * 2 * Math.PI);
    const noise = 0.85 + 0.15 * Math.sin(i / 3.1) + 0.12 * Math.sin(i / 1.7);
    return [t, Math.max(1, +(cpu * day * noise).toFixed(1)), Math.round(ramMB * (0.88 + 0.12 * day)), diskGB == null ? null : +(diskGB * (0.94 + 0.06 * (i / 2016))).toFixed(2), ...(mbps ? [+(mbps * day * noise).toFixed(3)] : [])];
  });
  const out = { host: rows(24, 30_000, null, null) };
  for (const { vm, now: st, use } of list) if (!vm.template) out[vm.id] = rows(use.cpu, use.ramMB, use.diskGB, (use.net || 0) * 8 / 1e6, st.running);
  return out;
}

/** What the Activity page reads, oldest first, one JSON object per line. */
export function activity(list) {
  const id = (name) => list.find((m) => m.vm.name === name)?.vm.id;
  const by = `web session (${LOGIN})`;
  return [
    [52 * HOUR, 'create', 'build-runner', by], [50 * HOUR, 'start', 'build-runner', by], [31 * HOUR, 'snapshot', 'web-server', by, { snapshot: 'before-update' }],
    [30 * HOUR, 'start', 'media-server', by], [27 * HOUR, 'stop', 'build-runner', 'API token "ci"'], [9 * HOUR, 'start', 'dev-desktop', by],
    [5 * HOUR, 'suspend', 'database', by], [2 * HOUR, 'stop', 'windows-test', by], [40 * MIN, 'snapshot', 'dev-desktop', by, { snapshot: 'clean-setup' }],
  ].map(([at, action, vmName, source, extra]) => JSON.stringify({ at: ago(at), action, vmId: id(vmName), vmName, ...extra, source, ip: source === by ? '127.0.0.1' : null })).join('\n') + '\n';
}

// its secret was never made, so nobody can sign in with it
export const apiTokens = [{ id: 'de3000aa', name: 'ci', prefix: 'vmm_demo00', createdAt: ago(30 * DAY), lastUsedAt: ago(27 * HOUR), hash: '' }];

export const snapshots = {
  de300001: [{ name: 'before-update', created: ago(31 * HOUR), live: true, memoryBytes: 1.6 * GB }, { name: 'fresh-install', created: ago(39 * DAY), live: false }],
  de300002: [{ name: 'clean-setup', created: ago(40 * MIN), live: true, memoryBytes: 3.9 * GB }],
};
export const snapNotes = { de300001: { 'before-update': 'Before the big update' } };

export const backups = [['web-server', 'de300001', 4.1, 9 * HOUR], ['web-server', 'de300001', 4.0, 33 * HOUR], ['media-server', 'de300003', 21.7, 57 * HOUR], ['dev-desktop', 'de300002', 11.9, 81 * HOUR]]
  .map(([vmName, vmId, gb, at]) => ({ path: `${vmName}-${vmId}/${ago(at).slice(0, 19).replace(/:/g, '-')}`, vmId, vmName, createdAt: ago(at), sizeBytes: gb * GB, live: true, compressed: true }));

export const trash = [{ key: 'de300009-1', id: 'de300009', name: 'old-test-server', deletedAt: ago(2 * DAY), purgeAt: new Date(Date.now() + 5 * DAY).toISOString(), available: true, bytes: 7.4 * GB, entry: { name: 'old-test-server', os: 'linux' } }];

// every cloud image is there already, so Quick create has nothing to download
export const images = [
  ...CLOUD_IMAGES.filter((c) => /^(ubuntu-26|ubuntu-24|debian-13)/.test(c.id)).map((c) => ({ name: c.urls.aarch64.split('/').pop(), size: 0.62 * GB, kind: 'disk' })),
  { name: 'ubuntu-26.04-live-server-arm64.iso', size: 2.9 * GB, kind: 'iso' }, { name: 'virtio-win.iso', size: 0.75 * GB, kind: 'iso' },
];

const run = (n, state, source, command, at, durationSec, more = {}) => ({ id: `sbx0000000${n}`, state, source, command, network: 'nat', final: true, exitCode: state === 'passed' ? 0 : 1,
  template: { id: 'de300007', name: 'ubuntu-template' }, createdAt: ago(at), startedAt: ago(at), finishedAt: ago(at - durationSec * 1000), durationSec, ...more });
export const sandboxRuns = [
  run(3, 'passed', { type: 'folder', path: `${HOME}/projects/my-app` }, 'npm ci && npm test', 25 * MIN, 74),
  run(2, 'failed', { type: 'folder', path: `${HOME}/projects/my-app` }, 'npm ci && npm test', 48 * MIN, 69),
  run(1, 'passed', { type: 'git', url: 'https://github.com/example/hello-world', ref: 'main' }, 'make test', 26 * HOUR, 112),
];
export const sandboxLog = '$ npm ci && npm test\nadded 214 packages in 9s\n\n> my-app@1.4.0 test\n> node --test\n\n✔ adds a product to the cart (3.1ms)\n✔ keeps the cart after signing in (8.4ms)\n✔ sends the order (12.7ms)\n\ntests 3\npass 3\nfail 0\n';

/** What a machine's guest agent answers to a command from the page. */
export function commandOutput(command, vm) {
  if (/docker ps -a --filter/.test(command)) return `docker done\n${(vm?.apps || []).map((a) => `${a} done 1 1`).join('\n')}`;
  if (/manager=apt/.test(command)) return 'manager=apt\ncount=12\nsecurity=4';
  if (/uptime/.test(command)) return ' 14:02:11 up 9 days,  3:41,  1 user,  load average: 0.21, 0.18, 0.12';
  if (/df /.test(command)) return 'Filesystem      Size  Used Avail Use% Mounted on\n/dev/vda1        38G   12G   26G  31% /';
  return 'done';
}
