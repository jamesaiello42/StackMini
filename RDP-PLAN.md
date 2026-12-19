# Plan: Windows Remote Desktop in the browser console

Status: plan only, no code yet. Written 2026-12-19.

## Why

The console today is VNC: QEMU's VNC server → runner → web app → noVNC in the page. For
Windows guests that works everywhere (firmware, Setup, a crashed desktop), but it is a picture of
a virtual graphics card: no dynamic resolution from the browser window, no multi-monitor from the
guest, compressed-but-blurry text, clipboard only through the SPICE agent, no sound redirection
over the same channel, and the screen is drawn at the VM's frame rate, not the user's.

RDP is Windows' own remote protocol. It sends drawing commands and changed regions with
H.264/AVC444 where available, resizes the desktop to the client window, carries clipboard,
audio and drive redirection, and is what Windows users already know. The goal is an **RDP tab
in the same console page**, next to VNC, for Windows VMs that are booted and set up. VNC stays:
it is the only view of firmware, Setup and a guest that has no network.

## What Windows needs

- **Edition**: the RDP *host* is in Windows 11 **Pro, Enterprise and Education** only. Home
  can be a client, not a host. StackMini's unattended Setup doesn't choose the edition today, so
  the runner reads it through the guest agent (`EditionID` in the registry); a VM running Home
  shows "RDP needs Windows Pro" and keeps VNC.
- **Remote Desktop turned on** (Settings → System → Remote Desktop), firewall rule
  "Remote Desktop (TCP-In)" enabled. Our unattended Setup can do both through `autounattend.xml`
  (`Microsoft-Windows-TerminalServices-LocalSessionManager/fDenyTSConnections=false` plus
  `netsh advfirewall firewall set rule group="Remote Desktop" new enable=yes` in FirstLogonCommands).
  For VMs installed before this, a one-click "Turn on Remote Desktop" through the guest agent
  (`guest-exec` of the same two commands) when the agent answers.
- **Network Level Authentication (NLA)** stays on. The user signs in with a Windows account that
  has a password (a local account with an empty password can't sign in over RDP by policy).
- **An address the RDP client can reach** (next section).
- ARM64 Windows is fine: RDP host is the same on ARM.

## Networking: how the client reaches port 3389

| Network mode | How | Notes |
|---|---|---|
| **NAT (default)** | QEMU user-net `hostfwd=tcp:127.0.0.1:<free port>-:3389`, chosen by the runner when RDP is on, same machinery as today's port forwards (`network.js`) | Bound to **127.0.0.1 only**, never 0.0.0.0: only the runner/gateway on the Mac reaches it, nobody on the LAN. Works with a VPN on the Mac. Recommended. |
| **Bridged / vmnet-shared** | Guest gets its own IP (from the guest agent or DHCP lease); the gateway connects to `<guest-ip>:3389` | No forward needed, but 3389 is then open to the LAN (or the vmnet subnet) unless Windows' firewall limits it. Show that in the UI. |
| **Isolated / no network** | No RDP; VNC only | |

Either way the **browser never connects to 3389**. It talks to the web app over the same
HTTPS/WebSocket it already uses; the web app asks the runner, and the runner (on the Mac) makes the
TCP connection. That keeps today's rule: the web container can't reach the Mac's network or the
guests directly, only the runner over `RUNNER_TOKEN`.

## Options

### A. Apache Guacamole's `guacd` as a sidecar

`guacd` (Apache 2.0, C, uses FreeRDP underneath) speaks RDP to the guest and the simple text
"Guacamole protocol" to a JavaScript client (`guacamole-common-js`) in the page, over a WebSocket
we proxy.

- **Pros**: mature, widely deployed, handles RDP versions, NLA, clipboard, audio, resizing, file
  transfer (RDPDR), printing; also does SSH and VNC if we ever want them. Official
  `guacamole/guacd` Docker image.
- **Cons**: one more container (or a Homebrew build on the Mac); the Docker image is x86_64 and
  arm64, ~100 MB. It renders server-side into PNG/JPEG/WebP tiles, so a full-screen video is heavier
  than native RDP with H.264. The JS client is a new dependency (`package.json` is locked, needs
  James). guacd has had CVEs (memory bugs in its protocol parsers), so it must run unprivileged,
  never exposed, updated by Dependabot.
- **Where it runs**: best **next to the runner on the Mac** (Homebrew `guacamole-server`, or a
  container with `--network host`) because guacd must reach `127.0.0.1:<forward>`; the web app
  proxies the page's WebSocket → runner → guacd (TCP 4822 on 127.0.0.1). Running guacd inside the
  web container would need the web container to reach the guest, which breaks the two-program rule.

### B. A WebAssembly RDP client in the page (IronRDP)

Devolutions' **IronRDP** (Rust, MIT/Apache 2.0) compiles to WASM and draws to a canvas in the
browser. The browser still can't open TCP, so it needs a WebSocket→TCP relay ("RDCleanPath"
protocol, as in Devolutions Gateway). FreeRDP itself has no supported browser build.

- **Pros**: the RDP session is decoded in the browser, so the server side is only a byte relay
  (small, easy to audit: the runner already proxies VNC bytes the same way). TLS/NLA end-to-end
  between the browser and Windows. Good for many concurrent viewers.
- **Cons**: younger than FreeRDP/guacd; feature set is narrower (clipboard and resize yes; audio,
  drive redirection, H.264 partly or in progress). We'd vendor a ~3–5 MB WASM build and its
  JS glue (dependency approval again), and the relay must implement RDCleanPath correctly
  (it carries the TLS handshake; the relay must check the target is the VM's own forward).
  The CSP needs `'wasm-unsafe-eval'` in `script-src`: a small, real loosening, to be decided by
  James.

### C. A native RDP helper (hand off to the user's own client)

The console's "Open in Remote Desktop" button downloads a short-lived `.rdp` file (or opens an
`rdp://` URL) for Microsoft's **Windows App** (macOS, iOS, Android, Windows' `mstsc`) pointing at
an address the user's device can reach.

- **Pros**: least code, best quality (native H.264, multi-monitor, sound, every redirection).
- **Cons**: not "in the browser"; the user's device must reach the VM, which means a LAN-exposed
  forward (or Tailscale/VPN), so it does **not** work for share links and conflicts with our
  127.0.0.1-only rule. Good as an extra for the owner on the LAN, not as the main path.

### Comparison

| | A. guacd | B. IronRDP WASM | C. Native client |
|---|---|---|---|
| In the browser, phones included | Yes | Yes | No |
| Works through share links | Yes | Yes | No |
| Server-side code | guacd + proxy | Byte relay | `.rdp` generator |
| Picture quality / bandwidth | Good / medium-high | Very good / low | Best |
| Clipboard, audio, files | All | Clipboard yes, rest partial | All |
| New dependencies | guacd + JS client | WASM bundle | None |
| CSP change | None | `'wasm-unsafe-eval'` | None |
| Maturity | High | Medium | High |
| Effort (first usable version) | ~4–6 days | ~6–9 days | ~1 day |

## Security

- **Credentials never stored in plain text.** Default: none stored at all. The RDP tab asks for
  the Windows user name and password each time, sends them once over the existing HTTPS/WebSocket
  to the gateway, which uses them for NLA and forgets them. Nothing in logs (the existing rule:
  never log a password or token), nothing in `vms.json`.
  - Optional "Remember for this VM": the password is sealed with the same key-wrapping code as
    encrypted VM disks (`crypt.js`, locked: James reviews) and stored by the **runner** next to
    the VM, never in the web container. For an encrypted VM it is sealed with that VM's key, so it
    is unreadable while the VM is locked. Removing the VM removes it.
  - The guest-account password we set at install is already stored only as a SHA-512 crypt hash
    (PR #10), so it can't be reused here, by design.
- **Share links**: a share with `perm: console` or `power` may get RDP; `view` gets RDP
  **view-only is not possible** (RDP has no read-only mode), so view links stay VNC-only. A share
  never receives remembered credentials: the person with the link types a Windows password, so a
  link alone never signs anyone in to Windows. Clipboard and drive redirection follow the share's
  existing `files` flag. Revoking or expiry closes the RDP socket the same way it closes VNC today.
- **Scoping the relay**: the runner only connects RDP to the forward it created for that VM (or
  that VM's own bridged IP), never to an address the page sends. That prevents the gateway from
  being used to reach other hosts on the LAN (SSRF).
- **TLS to the guest**: Windows uses a self-signed certificate. guacd needs `ignore-cert`;
  instead we pin: the runner reads the guest's RDP certificate thumbprint on the first connect
  (trust on first use) and refuses a different one later. This is not "turning off certificate
  checks" (AGENTS.md rule 5); it is an explicit pin per VM.
- guacd (option A) runs as its own unprivileged user, listening on 127.0.0.1 only.

## Effort

Option A, in steps (each a small PR):

1. Runner: RDP forward per Windows VM (NAT 127.0.0.1 forward / bridged IP), status
   "RDP reachable" check, tests for the QEMU arguments. 1 day.
2. Unattended Setup turns on Remote Desktop; guest-agent "Turn on Remote Desktop" for existing
   VMs. 0.5 day.
3. guacd on the Mac (Homebrew in `install.sh`, or container), runner proxies
   `/api/vms/:id/rdp` WebSocket → guacd with fixed parameters. 1–1.5 days.
4. Console page: "RDP" tab with `guacamole-common-js`, sign-in form, resize, clipboard,
   keyboard (Cmd→Win key mapping), phone touch input. 1.5–2 days.
5. Share links (console/power only), revoke/expiry, audit log entries. 0.5 day.
6. Testing on the Windows 11 ARM VM (a copy, not James's VM), phone width, docs. 0.5–1 day.

Option C as a small extra afterwards: 1 day.

## Recommendation

**Build option A (guacd) first, with option C as a later extra for the owner on the LAN.** guacd
is the proven way to put full RDP in a browser, needs no CSP loosening, works through share links
and on phones, and keeps all network access on the runner side. Re-evaluate **option B** in a
year: once IronRDP's web client covers audio and H.264, its smaller server side and end-to-end TLS
make it the better design, and the runner's relay and the console's RDP tab could switch to it.

Decisions James needs to make before code:

1. Approve the new dependencies (guacd on the Mac, `guacamole-common-js` in `web/`); both are
   in locked files.
2. Whether "Remember password for this VM" is wanted at all (the default plan works without it).
