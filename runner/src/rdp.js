// Remote Desktop (RDP) for Windows VMs: the runner side (see RDP-PLAN.md).
//
// A Windows VM with RDP on gets a QEMU forward from 127.0.0.1:<port> on the Mac to the guest's
// port 3389. It listens on the Mac's loopback only, never on the network, so nobody on the LAN
// can reach it; programs on this Mac (Microsoft's Windows App, or later the browser console's
// RDP gateway) connect to it. The runner only ever checks or connects to that forward, never to
// an address a request names.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

export const RDP_GUEST_PORT = 3389;
const validPort = (p) => Number.isInteger(p) && p > 1023 && p < 65536;

/** The forward's host port, when this VM should get one (Windows, RDP on, NAT network). */
export function rdpPort(spec) {
  if (spec.os !== 'windows' || !spec.rdp?.enabled) return null;
  if ((spec.network?.mode || 'nat') !== 'nat' || spec.network?.restrict) return null;
  const port = parseInt(spec.rdp.port, 10);
  return validPort(port) ? port : null;
}

/** The hostfwd part of the NAT netdev: loopback only. */
export function rdpForward(spec) {
  const port = rdpPort(spec);
  return port ? `,hostfwd=tcp:127.0.0.1:${port}-:${RDP_GUEST_PORT}` : '';
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * "Allow Remote Desktop from my network": the Mac's own address on the home network, i.e. the
 * first private IPv4 address of a Wi-Fi or Ethernet interface (en0 before en1). Never 0.0.0.0,
 * and never a VPN, bridge or public address. Null when the Mac isn't on such a network.
 */
export function lanAddress(ifaces = os.networkInterfaces()) {
  const names = Object.keys(ifaces).filter((n) => /^(en|eth|wl)\d/.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const name of names) {
    const a = (ifaces[name] || []).find((x) => (x.family === 'IPv4' || x.family === 4) && !x.internal && IPV4.test(x.address) && PRIVATE_V4.test(x.address));
    if (a) return a.address;
  }
  return null;
}

/** QEMU monitor commands that open or close the LAN forward ("hostfwd_add"/"hostfwd_remove"). */
export function lanForwardCommand(op, address, port) {
  if (!IPV4.test(String(address)) || !PRIVATE_V4.test(String(address)) || !validPort(port)) throw new Error('bad Remote Desktop network address');
  return op === 'add' ? `hostfwd_add net0 tcp:${address}:${port}-:${RDP_GUEST_PORT}` : `hostfwd_remove net0 tcp:${address}:${port}`;
}

/** The LAN address a running VM's Remote Desktop is open on (net.json), or null. */
export function rdpLanOf(netFile) {
  try {
    const a = JSON.parse(fs.readFileSync(netFile, 'utf8')).rdpLan;
    return typeof a === 'string' && IPV4.test(a) ? a : null;
  } catch {
    return null;
  }
}

/** The same, while the Mac still has that address: on another network nothing reaches the forward any more. */
export function rdpLanNow(netFile, ifaces = os.networkInterfaces()) {
  const a = rdpLanOf(netFile);
  return a && Object.values(ifaces).flat().some((x) => x.address === a) ? a : null;
}

/** The forward a running VM was started with (written to net.json at start), or null. */
export function rdpTarget(netFile) {
  try {
    const port = JSON.parse(fs.readFileSync(netFile, 'utf8')).rdp;
    return validPort(port) ? { host: '127.0.0.1', port } : null;
  } catch {
    return null;
  }
}

/**
 * The guest's pinned RDP certificate fingerprint(s), for guacd's cert-fingerprints
 * ("sha256:aa:bb:…"), from rdp-cert.json in the VM's folder. Empty until it's been pinned:
 * guacd then refuses the guest's self-signed certificate (certificate checks stay on).
 */
export function pinnedFingerprints(vmDir) {
  try {
    const list = JSON.parse(fs.readFileSync(`${vmDir}/rdp-cert.json`, 'utf8')).fingerprints;
    return (Array.isArray(list) ? list : []).filter((f) => /^sha256:[0-9a-f]{2}(:[0-9a-f]{2}){31}$/i.test(f)).join(',');
  } catch {
    return '';
  }
}

// The certificate Windows' Remote Desktop uses, read inside the guest through the guest agent
// (a trusted channel), so the runner never has to accept an unverified certificate to learn it.
export const CERT_SCRIPT = [
  "$c = Get-ChildItem 'Cert:\\LocalMachine\\Remote Desktop' | Sort-Object NotAfter -Descending | Select-Object -First 1",
  "if ($c) { $h = [Security.Cryptography.SHA256]::Create().ComputeHash($c.RawData); Write-Output ('CERT:' + (($h | ForEach-Object { $_.ToString('x2') }) -join ':')) } else { Write-Output 'CERT:none' }",
].join('; ');

/** "CERT:aa:bb:…" from CERT_SCRIPT -> "sha256:aa:bb:…", or null. */
export function parseCertOutput(out = '') {
  const m = String(out).match(/CERT:([0-9a-f]{2}(?::[0-9a-f]{2}){31})/i);
  return m ? `sha256:${m[1].toLowerCase()}` : null;
}

/** Pin it: rdp-cert.json in the VM's folder, read by pinnedFingerprints(). */
export function savePinned(vmDir, fingerprint) {
  fs.writeFileSync(`${vmDir}/rdp-cert.json`, JSON.stringify({ fingerprints: [fingerprint], pinnedAt: new Date().toISOString() }), { mode: 0o600 });
}

const PIN_MS = 7 * 86400e3;
/**
 * The fingerprint guacd should expect, or '' when it isn't known. Windows makes itself a new certificate
 * about every six months, and guacd refuses one that isn't pinned. So it is read again (read(): through
 * the guest agent, like the first time) when the pin is a week old, or `doubt`: the last connection failed.
 */
export async function currentPin(vmDir, read, { doubt = false, now = Date.now() } = {}) {
  const pinned = pinnedFingerprints(vmDir);
  let at = 0;
  try { at = Date.parse(JSON.parse(fs.readFileSync(`${vmDir}/rdp-cert.json`, 'utf8')).pinnedAt) || 0; } catch { /* not pinned yet */ }
  if (pinned && !doubt && now - at < PIN_MS) return pinned;
  const fingerprint = await read().catch(() => null);
  if (!fingerprint) return pinned; // no answer: go by what is known
  savePinned(vmDir, fingerprint);
  return fingerprint;
}

/** Does something answer on host:port? (Windows' RDP service, once it's on and booted) */
export function probe({ host, port }, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/**
 * PowerShell run through the guest agent: turns on Remote Desktop with Network Level
 * Authentication and opens its firewall rules, then reports the Windows edition (Home can't host
 * RDP). The firewall group is named by its resource id, so it works in every Windows language.
 */
export const ENABLE_SCRIPT = [
  "$ts = 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server'",
  '$ed = (Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion").EditionID',
  'Write-Output "EDITION:$ed"',
  "if ($ed -match '^Core') { Write-Output 'RDP:home'; exit 0 }",
  "Set-ItemProperty -Path $ts -Name fDenyTSConnections -Value 0 -Type DWord",
  "Set-ItemProperty -Path \"$ts\\WinStations\\RDP-Tcp\" -Name UserAuthentication -Value 1 -Type DWord",
  "netsh advfirewall firewall set rule group='@FirewallAPI.dll,-28752' new enable=Yes | Out-Null",
  "Write-Output 'RDP:on'",
].join('; ');

export const STATUS_SCRIPT = [
  "$ts = 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server'",
  '$ed = (Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion").EditionID',
  'Write-Output "EDITION:$ed"',
  '$d = (Get-ItemProperty -Path $ts -Name fDenyTSConnections).fDenyTSConnections',
  'Write-Output "DENY:$d"',
].join('; ');

/** { edition, home, on } from either script's output. */
export function parseRdpOutput(out = '') {
  const edition = (out.match(/EDITION:(\S*)/) || [])[1] || null;
  const home = /RDP:home/.test(out) || /^Core/.test(edition || '');
  const deny = (out.match(/DENY:(\d)/) || [])[1];
  const on = /RDP:on/.test(out) || deny === '0';
  return { edition, home, on: on && !home };
}

/**
 * A .rdp file for Microsoft's Windows App (or mstsc) on this Mac. It only names the forward on
 * the Mac's loopback and the user name: no password is ever written into it.
 */
export function rdpFile({ port, user = '' }) {
  if (!validPort(port)) throw new Error('bad RDP port');
  const clean = (s) => String(s).replace(/[\r\n]/g, '').slice(0, 100);
  return [
    `full address:s:127.0.0.1:${port}`,
    ...(user ? [`username:s:${clean(user)}`] : []),
    'prompt for credentials:i:1',
    'authentication level:i:2',
    'dynamic resolution:i:1',
    'redirectclipboard:i:1',
    'session bpp:i:32',
    '',
  ].join('\r\n');
}
