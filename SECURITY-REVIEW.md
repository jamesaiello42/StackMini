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
| 4 | **The web container runs as root.** A bug in the web app or a package would give root inside the container, with the data folder (all VM disks) mounted read-write. | Medium | Run it as the image's `node` user. `web/Dockerfile` and `docker-compose.yml` are locked, so the change is proposed below for James to apply. |
| 5 | **The UI listens on every network interface by default** (`WEB_BIND=0.0.0.0`) and over plain HTTP, so on a shared network the password and cookie can be read in transit. | Medium | For use on the Mac only, set `WEB_BIND=127.0.0.1` (README → Security, with how to check it). For phones, use Tailscale Serve or `HTTPS=on`. Changing the default would break phone access for existing installs, so it stays a documented choice. |
| 6 | **USB capture helper** (opt-in) lets any program running as the owner's user gain root, because QEMU comes from Homebrew. | Medium (opt-in) | Already explained in SECURITY.md; install it only while needed and remove it with `--remove`. |
| 7 | **Signing out ends only that browser's cookie.** A copied cookie keeps working for up to 7 days unless the password changes (fix 3). | Low | Acceptable for one owner. If more users come, keep a server-side session list. |
| 8 | **`style-src 'unsafe-inline'`** in the CSP: the page builds markup with `style="…"` attributes. Inline styles can't run script, but they allow some CSS-based tricks if markup is injected. | Low | Move inline styles into `styles.css` over time, then drop `'unsafe-inline'`. |
| 9 | **The runner token travels in the WebSocket URL** (`?token=`) between the web app and the runner. | Low | Only on the Mac's loopback/Docker bridge and never logged. Could move to a header, since `ws` supports it. |
| 10 | **Runner errors are shown to the user** as they are (e.g. a QEMU message with a file path). | Low | Fine for the owner; share links only see their own machine's errors. |
| 11 | **No HSTS** with `HTTPS=on`. | Low | Not added on purpose: with a self-signed certificate HSTS can lock the browser out after a certificate change. Use Tailscale Serve for trusted HTTPS. |

### Proposed change for #4 (not applied: the files are locked)

```diff
--- a/web/Dockerfile
+++ b/web/Dockerfile
@@
 COPY src ./src
 COPY public ./public
 ENV PORT=8080 DATA_DIR=/data
+# run as the image's unprivileged "node" user (uid 1000); 8080 needs no privileges
+RUN mkdir -p /data && chown node:node /data
+USER node
 VOLUME ["/data"]
 EXPOSE 8080
```

```diff
--- a/docker-compose.yml
+++ b/docker-compose.yml
@@ services:
   web:
     build: ./web
     image: vm-manager-web:latest
     container_name: vm-manager
     restart: unless-stopped
+    read_only: true
+    tmpfs: [/tmp]
+    cap_drop: [ALL]
+    security_opt: ["no-new-privileges:true"]
```

On macOS, Docker Desktop maps file ownership on bind mounts, so the `node` user can still write
the data folder. On Linux (`docker-compose.linux.yml`) the data folder must be writable by uid
1000, or the service needs `user: "${UID}:${GID}"`. Test before switching: log in, create and
delete a VM, take a backup, upload an ISO, and check `HTTPS=on` can still write `<data>/tls`.
