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
| 4 | **The web container ran as root.** A bug in the web app or a package would have had root inside the container, with the data folder (all VM disks) mounted read-write. | Medium | On macOS it now runs as the image's `node` user, with a read-only root filesystem, no capabilities and `no-new-privileges`. App files are made readable in the image (copied from an ExFAT drive they arrive as 0700). Docker Desktop maps the data folder to the Mac user, so existing files stay readable and writable. Tested on a demo data folder in the same container setup: login, dashboard, VM create and start, console, share link with power buttons, API token, live backup, a streamed upload, and `HTTPS=on` making its certificate. Then the real container was rebuilt, and its data files were checked as writable. On Linux (`docker-compose.linux.yml`) the web app stays root, because the runner container writes the data folder as root. |
| 9 | **The runner token travelled in the WebSocket URL** (`?token=`) between the web app and the runner, where a URL can end up in a log line. | Low | The web app sends it in the `Authorization` header (the runner already accepted it there). Test: the fake runner sees the header and no `token=`. Checked with a real console. |
| 12 | **Quick-create guest passwords were stored in plain text** in `vms.json`, returned by the VMs API, and written into the VM's cloud-init disc. | Low | Only a SHA-512 crypt hash is kept and handed to cloud-init (`passwd:`); the API shows `hasPassword` only; old entries are hashed at start. Checked in a real Ubuntu 26.04 guest: `/etc/shadow` holds the same hash and the password verifies. |

Earlier fix in the same pass: the generated admin password is no longer printed to the container
log (7e2b1fd).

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
| 6 | **USB capture helper** (opt-in) lets any program running as the owner's user gain root, because QEMU comes from Homebrew. | Medium (opt-in) | Already explained in SECURITY.md; install it only while needed and remove it with `--remove`. |
| 7 | **Signing out ends only that browser's cookie.** A copied cookie keeps working for up to 7 days unless the password changes (fix 3). | Low | Acceptable for one owner. If more users come, keep a server-side session list. |
| 8 | **`style-src 'unsafe-inline'`** in the CSP: the page builds markup with `style="…"` attributes. Inline styles can't run script, but they allow some CSS-based tricks if markup is injected. | Low | Move inline styles into `styles.css` over time, then drop `'unsafe-inline'`. |
| 10 | **Runner errors are shown to the user** as they are (e.g. a QEMU message with a file path). | Low | Fine for the owner; share links only see their own machine's errors. |
| 11 | **No HSTS** with `HTTPS=on`. | Low | Not added on purpose: with a self-signed certificate HSTS can lock the browser out after a certificate change. Use Tailscale Serve for trusted HTTPS. |
