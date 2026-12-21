// ISO catalog. Entries with a resolver find the newest file at download time,
// so links don't go stale when distros ship point releases.

export const CATALOG = [
  { id: 'ubuntu-2604-server-arm64', name: 'Ubuntu Server 26.04 LTS', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.ubuntu.com/releases/26.04/release/', pattern: /ubuntu-26\.04(\.\d+)?-live-server-arm64\.iso/ } },
  { id: 'ubuntu-2604-server-amd64', name: 'Ubuntu Server 26.04 LTS', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://releases.ubuntu.com/26.04/', pattern: /ubuntu-26\.04(\.\d+)?-live-server-amd64\.iso/ } },
  { id: 'ubuntu-2604-desktop-arm64', name: 'Ubuntu Desktop 26.04 LTS', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.ubuntu.com/releases/26.04/release/', pattern: /ubuntu-26\.04(\.\d+)?-desktop-arm64\.iso/ } },
  { id: 'ubuntu-2604-desktop-amd64', name: 'Ubuntu Desktop 26.04 LTS', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://releases.ubuntu.com/26.04/', pattern: /ubuntu-26\.04(\.\d+)?-desktop-amd64\.iso/ } },
  { id: 'ubuntu-2404-server-arm64', name: 'Ubuntu Server 24.04 LTS', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.ubuntu.com/releases/24.04/release/', pattern: /ubuntu-24\.04(\.\d+)?-live-server-arm64\.iso/ } },
  { id: 'ubuntu-2404-server-amd64', name: 'Ubuntu Server 24.04 LTS', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://releases.ubuntu.com/24.04/', pattern: /ubuntu-24\.04(\.\d+)?-live-server-amd64\.iso/ } },
  { id: 'ubuntu-2404-desktop-arm64', name: 'Ubuntu Desktop 24.04 LTS', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.ubuntu.com/releases/24.04/release/', pattern: /ubuntu-24\.04(\.\d+)?-desktop-arm64\.iso/ } },
  { id: 'ubuntu-2404-desktop-amd64', name: 'Ubuntu Desktop 24.04 LTS', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://releases.ubuntu.com/24.04/', pattern: /ubuntu-24\.04(\.\d+)?-desktop-amd64\.iso/ } },
  { id: 'debian-netinst-arm64', name: 'Debian (stable) netinst', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.debian.org/debian-cd/current/arm64/iso-cd/', pattern: /debian-[\d.]+-arm64-netinst\.iso/ } },
  { id: 'debian-netinst-amd64', name: 'Debian (stable) netinst', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/', pattern: /debian-[\d.]+-amd64-netinst\.iso/ } },
  { id: 'fedora-server-arm64', name: 'Fedora Server (latest)', os: 'linux', arch: 'aarch64',
    resolve: { fedora: { variant: 'Server', arch: 'aarch64' } } },
  { id: 'fedora-workstation-arm64', name: 'Fedora Workstation (latest)', os: 'linux', arch: 'aarch64',
    resolve: { fedora: { variant: 'Workstation', arch: 'aarch64' } } },
  { id: 'fedora-workstation-amd64', name: 'Fedora Workstation (latest)', os: 'linux', arch: 'x86_64',
    resolve: { fedora: { variant: 'Workstation', arch: 'x86_64' } } },
  { id: 'alpine-virt-arm64', name: 'Alpine Linux (virt, tiny)', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://dl-cdn.alpinelinux.org/alpine/latest-stable/releases/aarch64/', pattern: /alpine-virt-[\d.]+-aarch64\.iso/ } },
  { id: 'alpine-virt-amd64', name: 'Alpine Linux (virt, tiny)', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://dl-cdn.alpinelinux.org/alpine/latest-stable/releases/x86_64/', pattern: /alpine-virt-[\d.]+-x86_64\.iso/ } },
  // cdimage.kali.org/current/ redirects to the newest release on a mirror
  { id: 'kali-installer-arm64', name: 'Kali Linux (installer)', os: 'linux', arch: 'aarch64',
    resolve: { listing: 'https://cdimage.kali.org/current/', pattern: /kali-linux-\d{4}\.\d+[a-z]?-installer-arm64\.iso/ } },
  { id: 'kali-installer-amd64', name: 'Kali Linux (installer)', os: 'linux', arch: 'x86_64',
    resolve: { listing: 'https://cdimage.kali.org/current/', pattern: /kali-linux-\d{4}\.\d+[a-z]?-installer-amd64\.iso/ } },
  { id: 'virtio-win', name: 'VirtIO drivers for Windows', os: 'windows', arch: 'any',
    url: 'https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/stable-virtio/virtio-win.iso',
    note: 'Attach as the "drivers ISO" to get network/disk drivers inside Windows.' },
  { id: 'win11-arm64', name: 'Windows 11 (ARM64)', os: 'windows', arch: 'aarch64', manual: true,
    page: 'https://www.microsoft.com/software-download/windows11arm64',
    note: 'Microsoft requires a manual download. Download the ISO, then upload it here.' },
  { id: 'win11-x64', name: 'Windows 11 (x64)', os: 'windows', arch: 'x86_64', manual: true,
    page: 'https://www.microsoft.com/software-download/windows11',
    note: 'Microsoft requires a manual download. Download the ISO, then upload it here.' },
];

// Compare by the version only ("26.04.1" in ubuntu-26.04.1-live-server-arm64.iso): the digits in
// "arm64" would otherwise sort ubuntu-26.04-…-arm64 above ubuntu-26.04.1-…-arm64.
export function versionKey(name) {
  const v = name.match(/\d+(?:\.\d+)+/)?.[0] || (name.match(/\d+/g) || []).join('.');
  return v.split('.').map((n) => n.padStart(6, '0')).join('.');
}

/** Turn a catalog entry into a concrete { url, filename }. */
export async function resolveEntry(entry) {
  if (entry.url) return { url: entry.url, filename: entry.url.split('/').pop() };
  const r = entry.resolve;
  if (!r) throw new Error('This image must be downloaded manually');
  if (r.listing) {
    const res = await fetch(r.listing);
    if (!res.ok) throw new Error(`Could not read ${r.listing} (${res.status})`);
    const html = await res.text();
    const g = new RegExp(r.pattern.source, 'g');
    const names = [...new Set(html.match(g) || [])].sort((a, b) => versionKey(a).localeCompare(versionKey(b)));
    if (!names.length) throw new Error('No matching image found on the mirror');
    const filename = names[names.length - 1];
    // Resolve against the page actually read: a listing like Kali's /current/ redirects to /kali-2026.3/
    return { url: new URL(filename, res.url || r.listing).href, filename };
  }
  if (r.fedora) {
    const res = await fetch('https://fedoraproject.org/releases.json');
    if (!res.ok) throw new Error(`Could not read Fedora release list (${res.status})`);
    const list = (await res.json()).filter((x) => x.arch === r.fedora.arch && x.variant === r.fedora.variant
      && /\.iso$/.test(x.link) && /^\d+$/.test(String(x.version)));
    if (!list.length) throw new Error('No Fedora ISO found');
    list.sort((a, b) => Number(b.version) - Number(a.version) || (a.link.includes('dvd') ? -1 : 1));
    return { url: list[0].link, filename: list[0].link.split('/').pop() };
  }
  throw new Error('bad catalog entry');
}

// Sensible hardware defaults per guest OS. The UI pre-fills these; everything is editable.
export const PROFILES = {
  linux:   { engine: 'qemu', cpus: 2, memoryMB: 4096, diskGB: 32, firmware: 'uefi', tpm: false },
  windows: { engine: 'qemu', cpus: 4, memoryMB: 8192, diskGB: 80, firmware: 'uefi', tpm: true, audio: 'auto' },
  macos:   { engine: 'tart', cpus: 4, memoryMB: 8192, diskGB: 80 },
  other:   { engine: 'qemu', cpus: 2, memoryMB: 2048, diskGB: 20, firmware: 'uefi', tpm: false },
};

// Cloud images for Quick Create: boot straight to a configured system via cloud-init.
export const CLOUD_IMAGES = [
  { id: 'ubuntu-26.04', name: 'Ubuntu 26.04 LTS', family: 'ubuntu',
    urls: { aarch64: 'https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-arm64.img',
            x86_64: 'https://cloud-images.ubuntu.com/releases/26.04/release/ubuntu-26.04-server-cloudimg-amd64.img' } },
  { id: 'ubuntu-24.04', name: 'Ubuntu 24.04 LTS', family: 'ubuntu',
    urls: { aarch64: 'https://cloud-images.ubuntu.com/releases/24.04/release/ubuntu-24.04-server-cloudimg-arm64.img',
            x86_64: 'https://cloud-images.ubuntu.com/releases/24.04/release/ubuntu-24.04-server-cloudimg-amd64.img' } },
  { id: 'ubuntu-22.04', name: 'Ubuntu 22.04 LTS', family: 'ubuntu',
    urls: { aarch64: 'https://cloud-images.ubuntu.com/releases/22.04/release/ubuntu-22.04-server-cloudimg-arm64.img',
            x86_64: 'https://cloud-images.ubuntu.com/releases/22.04/release/ubuntu-22.04-server-cloudimg-amd64.img' } },
  { id: 'debian-13', name: 'Debian 13 (trixie)', family: 'debian',
    urls: { aarch64: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-arm64.qcow2',
            x86_64: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2' } },
  { id: 'debian-12', name: 'Debian 12 (bookworm)', family: 'debian',
    urls: { aarch64: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-arm64.qcow2',
            x86_64: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2' } },
  { id: 'fedora', name: 'Fedora Cloud (latest)', family: 'fedora', fedora: true },
  { id: 'almalinux-9', name: 'AlmaLinux 9', family: 'rhel',
    urls: { aarch64: 'https://repo.almalinux.org/almalinux/9/cloud/aarch64/images/AlmaLinux-9-GenericCloud-latest.aarch64.qcow2',
            x86_64: 'https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2' } },
];

export async function resolveCloudImage(entry, arch) {
  if (entry.urls) {
    const url = entry.urls[arch];
    if (!url) throw new Error(`${entry.name} has no ${arch} image`);
    return { url, filename: url.split('/').pop() };
  }
  if (entry.fedora) {
    const res = await fetch('https://fedoraproject.org/releases.json');
    if (!res.ok) throw new Error(`Could not read Fedora release list (${res.status})`);
    const list = (await res.json()).filter((x) => x.arch === arch && x.variant === 'Cloud'
      && /\.qcow2$/.test(x.link) && /^\d+$/.test(String(x.version)));
    if (!list.length) throw new Error('No Fedora cloud image found');
    list.sort((a, b) => Number(b.version) - Number(a.version) || (/Generic/.test(b.link) - /Generic/.test(a.link)));
    return { url: list[0].link, filename: list[0].link.split('/').pop() };
  }
  throw new Error('bad cloud image entry');
}
