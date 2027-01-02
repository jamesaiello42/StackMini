# Security review (December 2026)

A review of StackMini 4.2 (web app, runner, page) for a single owner running it on a home or lab
network. Threats considered: another device on the same network, a web page the owner visits
while signed in, someone holding a share link, and a guest VM. Out of scope: an attacker who
already runs code as the owner's macOS user (they can read the data folder anyway).

Severity: **High** = can be done by anyone on the network without a password; **Medium** =
needs a mistake, a stolen cookie or an opt-in feature; **Low** = defence in depth.

## Fixed in this review

| # | Finding | Severity | Fix |
|---|---|---|---|
| 1 | **Anyone on the network could stop the web app** with one request. The WebSocket upgrade handler parsed the `Origin` header with `new URL()`; a value such as `Origin: null` (sent by sandboxed pages) threw outside Express and ended the process. A cookie with a stray `%` did the same through `decodeURIComponent`. No login was needed, and repeating it kept the UI down. | High | `sameOrigin()` treats an unparsable Origin as "not this site" (401), and cookie values that can't be decoded are kept as they are. Test: *junk Origin or cookie on a WebSocket is refused without stopping the server*. |
| 2 | **No Content-Security-Policy.** Any HTML injection (a VM name, a log line, a guest file name that missed `esc()`) could run script with the owner's session. | Medium | Every response carries a CSP: scripts only from StackMini itself, plus the console page's inline script by its SHA-256 hash (worked out from `console.html` at start-up); no `eval`; `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`. The one inline `onclick` (Host page "Retry") became an event listener. Tests check the policy and that no page markup uses inline event handlers. Checked by hand in Chromium with no CSP violations: dashboard, every page in the menu, VM page, console with noVNC (picture, Clipboard, Files, Record panels), a share link with power buttons and file copy, and the PWA manifest. |
| 3 | **Changing the password didn't sign anyone out.** Sessions are signed cookies valid for 7 days; the key didn't depend on the password, so a stolen cookie kept working after a password change. | Medium | The signing key is derived from the session secret *and* the password. Changing `ADMIN_PASSWORD` now ends every session. Test: *changing ADMIN_PASSWORD signs out existing sessions*. |
| 4 | **The web container ran as root.** A bug in the web app or a package would have had root inside the container, with the data folder (all VM disks) mounted read-write. | Medium | On macOS it now runs as the image's `node` user, with a read-only root filesystem, no capabilities and `no-new-privileges`. App files are made readable in the image (copied from an ExFAT drive they arrive as 0700). Docker Desktop maps the data folder to the Mac user, so existing files stay readable and writable. Tested on a demo data folder in the same container setup: login, dashboard, VM create and start, console, share link with power buttons, API token, live backup, a streamed upload, and `HTTPS=on` making its certificate. Then the real container was rebuilt, and its data files were checked as writable. The Linux setup, where it stayed root, was removed later. |
| 9 | **The runner token travelled in the WebSocket URL** (`?token=`) between the web app and the runner, where a URL can end up in a log line. | Low | The web app sends it in the `Authorization` header (the runner already accepted it there). Test: the fake runner sees the header and no `token=`. Checked with a real console. |
| 12 | **Quick-create guest passwords were stored in plain text** in `vms.json`, returned by the VMs API, and written into the VM's cloud-init disc. | Low | Only a SHA-512 crypt hash is kept and handed to cloud-init (`passwd:`); the API shows `hasPassword` only; old entries are hashed at start. Checked in a real Ubuntu 26.04 guest: `/etc/shadow` holds the same hash and the password verifies. |

Earlier fix in the same pass: the generated admin password is no longer printed to the container
log (7e2b1fd).

## Second pass: what StackMini is given (23 December 2026)

The first pass looked mostly at the network side. This one treated everything StackMini *reads*
as hostile: a VM that has been taken over, and an image, `.ova` or backup from someone else.
None of these let a stranger in without a login. All were fixed in PR 159. Findings 13 to 17 were
reproduced on the old code first. For 18 the attack script ran but was stopped before it gave
memory figures, and the others were found by reading. Tests are in
`runner/test/hostile.test.js`, `web/test/share-links.test.js` and `web/test/vm-copy.test.js`.

| # | Finding | Severity | Fix |
|---|---|---|---|
| 13 | **A tampered backup could copy a file from the Mac into a VM.** A disk in the backup could name another file as its backing file, or be a symbolic link. | Medium | Restored disks must be qcow2 files that name no other file, and links in a backup are refused. The backup's VM record is checked like any other request. |
| 14 | **A sandbox run could keep an extra network card** from the VM it was copied from, so "no internet" was not always true. | Medium | The copy starts with no extra cards and with Remote Desktop off. |
| 15 | **Any program that could reach the internal network's port could join it**, and read or send traffic between VMs. | Medium | The hub ignores senders that are not registered cards. |
| 16 | **A VM could use up the runner's memory** by flooding the guest agent's channel. | Medium | The data held is capped and the time limit always applies. |
| 17 | **A crafted `.ova` could hang the runner or fill the drive.** | Medium | Sizes, entry counts and the description file are limited, and unpacking stops before the drive is full. |
| 18 | **A share-link guest could use up the web app's memory** with a huge clipboard message. | Medium | Clipboard text is capped at 4 MB and console messages at 32 MB. |
| 19 | A share-link guest could send the console's own power commands, whatever the link allowed. | Low | Those messages are dropped. |
| 20 | Another site could sign the owner out. | Low | `/api/logout` needs the `x-vmm` header. |
| 21 | The runner still accepted its token in a URL (see 9). | Low | Only the `Authorization` header works. |
| 22 | A VM could fill the drive through its serial log, or fake extra lines in the file check's log. | Low | The serial log is emptied above 64 MB, and guest text stays on one line. |
| 23 | Network card models, share tags and macOS image names reached QEMU or Tart with too little checking. | Low | Card models come from a fixed list, tags are checked, and an image name can't start with `-`. |

## What was checked and is fine

- **Login:** constant-time compare of user and password; per-address and global lock-out;
  `httpOnly`, `SameSite=Strict` cookie, `Secure` with HTTPS.
- **CSRF:** every state-changing call needs the `x-vmm: 1` header, which another site can't send
  without a CORS preflight that StackMini never answers; WebSockets check `Origin`.
- **API tokens:** stored as SHA-256 hashes, compared in constant time, can be revoked.
- **Share links:** 256-bit random tokens, only their hash stored, constant-time lookup,
  rate-limited, re-checked on every request and console message. View-only links drop keyboard
  and mouse on the server (`RfbInputFilter`), not just in the page. Revoked or expired links close
  open consoles within 5 seconds.
- **Short share addresses** (`/s/k7mp-4xqd`): 8 random characters out of 31 (about 40 bits), stored
  only as a scrypt hash. At most 20 tries a minute per address and 100 from everyone together, so
  even 30 days of guessing finds a given link with a chance of about 1 in 200,000. The code only
  opens the link: the browser gets its own 256-bit token, and no API or console accepts the code.
- **Runner:** listens on `127.0.0.1`, needs the shared `RUNNER_TOKEN` (16+ characters,
  constant-time compare), and runs programs with argument lists, never shell strings (enforced by
  `scripts/guard.mjs`). Guest-agent commands pass values as arguments or base64.
- **Folder browser and shared folders:** `/` and the StackMini data folder are refused, so a VM
  can't be given other VMs' disks.
- **Encrypted VMs:** disk commands go through `crypt.withKey()`; backups stay encrypted.
- **Clickjacking:** `X-Frame-Options: DENY` and `frame-ancestors 'none'`. `X-Content-Type-Options: nosniff` everywhere.

## Left open (with a recommendation)

| # | Finding | Severity | Recommendation |
|---|---|---|---|
| 5 | **The UI listens on every network interface by default** (`WEB_BIND=0.0.0.0`) and over plain HTTP, so on a shared network the password and cookie can be read in transit. | Medium | For use on the Mac only, set `WEB_BIND=127.0.0.1` (README → Security, with how to check it). For phones, use Tailscale Serve or `HTTPS=on`. Changing the default would break phone access for existing installs, so it stays a documented choice. |
| 6 | **Closed: USB capture is gone.** Its helper let any program running as the owner's user gain root, because QEMU comes from Homebrew. | Medium (opt-in) | StackMini no longer installs or uses it. A Mac where it was turned on keeps the helper until `./runner/scripts/enable-usb-capture-macos.sh --remove`; the Host page says so. |
| 7 | **Signing out ends only that browser's cookie.** A copied cookie keeps working for up to 7 days unless the password changes (fix 3). | Low | Acceptable for one owner. If more users come, keep a server-side session list. |
| 8 | **`style-src 'unsafe-inline'`** in the CSP: the page builds markup with `style="…"` attributes. Inline styles can't run script, but they allow some CSS-based tricks if markup is injected. | Low | Move inline styles into `styles.css` over time, then drop `'unsafe-inline'`. |
| 10 | **Runner errors are shown to the user** as they are (e.g. a QEMU message with a file path). | Low | Fine for the owner; share links only see their own machine's errors. |
| 11 | **No HSTS** with `HTTPS=on`. | Low | Not added on purpose: with a self-signed certificate HSTS can lock the browser out after a certificate change. Use Tailscale Serve for trusted HTTPS. |
| 24 | **Closed on the Mac:** a VM on NAT could reach services on the Mac that listen on `127.0.0.1`, because QEMU's NAT works that way, and send traffic one way to an internal network it isn't on. | Medium | QEMU now runs under a macOS rule that it may not connect to this computer (`runner/src/hostblock.js`); each VM is covered from its next start. Still open: a VM with **Let it reach this Mac** on, the Mac's port 53 (name lookups), a runner on Linux, and other devices on the home network. Don't give a NAT card to a VM you don't trust. |
| 25 | **Closed:** a sandbox run with internet turned on could reach the Mac and the home network. | Medium (opt-in) | Every run starts without internet. One that asks for it gets public web pages and downloads only, through a proxy in the runner (`runner/src/webonly.js`). The code in it can still send out what's in the project. |
| 26 | **A share link with file transfer reads and writes the VM's files as its administrator.** | Low (opt-in) | Turn file transfer on only for people who may have full control of that VM. |
| 27 | **A restored backup keeps its shared folders and its Remote Desktop setting.** | Low | After restoring a backup you didn't make, look at both before starting the VM. |
