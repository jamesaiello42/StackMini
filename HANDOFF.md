# Handoff: where to pick up

Written 2026-12-20 for the next coding assistant (Cline, a local model, or Claude). Read
[AGENTS.md](AGENTS.md) first: its rules win over anything here.

## Paste this into your local AI

> Read AGENTS.md and HANDOFF.md in this folder. Then work on item 1 under "What's left" in
> HANDOFF.md. Make one small change at a time, run ./scripts/check.sh after each one, and stop
> when it prints ALL CHECKS PASSED. Test with the scratch copy described in HANDOFF.md, never
> with my VMs in ~/VMManager. If a guard blocks you or a check still fails after 3 tries, stop
> and tell me what it said. Don't touch locked files.

For the next item, change "item 1" to "item 2", and so on.

## State of the code

- **main** has everything up to PR #24, plus PR #25 if it has been merged (check with
  `gh pr list --state all --limit 5`).
- **PR #25** (`claude/sound-resize-shares-…`) is finished and tested:
  - Linux desktop VMs get sound, and the console always shows a sound button.
  - One console sets the VM's screen size. Other consoles scale the picture and show "Take over".
  - Shared folders can be added and removed on running Linux VMs (`runner/src/liveshares.js`).
  - If its CI is green and it isn't merged yet, merge it with `gh pr merge 25 --squash`.
- **Other branches** on GitHub are already merged, except `rosetta-linux` (keep it) and two
  Dependabot branches (leave them for James).
- **James's live StackMini**:
  - The web app runs in Docker (`docker-compose up -d --build` in this folder, port 8080).
  - The runner is a launchd service (`launchctl kickstart -k gui/$(id -u)/com.vmmanager.runner`).
  - Redeploy only when James asks. Afterwards, check that his VMs are still running.

## What's left, in order

1. **Windows XP needs a product key.** Windows 7 was installed in scratch and works (see TESTING.md).
   The XP disc James has is volume-license media: Setup won't go past the product key without one.
   Wait for James to give you a key or a retail disc. Never use a key from the internet. The scratch
   VM `test-xp` (99754a7f) is parked at that screen. Then record network (RTL8139), display (Cirrus),
   sound (AC97) and mouse in TESTING.md and the README table.
2. **Sign in with a code: a QR code.** The feature is done (`web/src/devicelogin.js`, routes in
   `web/src/server.js`, page in `web/public/app.js`, `index.html`). The QR code was left out: no
   package may be added, so it needs a small QR encoder written by hand (byte mode, error
   correction level L, versions 1 to 4 are enough for a URL with the code). Show it on the code
   panel, encoding `<origin>/#/settings?code=ABCD-EFGH`, and fill the code in from that link on
   the Settings card. Test the encoder against a known QR in `web/test/`.
3. **Windows Remote Desktop in the browser.** Follow `RDP-PLAN.md` (option A, guacd). The locked
   parts are done: guacd runs in Docker (`docker-compose.yml`, service `guacd`, on 127.0.0.1:4822;
   start it with `docker-compose up -d guacd`), it reaches VMs at `host.docker.internal`, and
   `guacamole-common-js` is in `web/package.json`.

   **Where it stopped (2026-12-20, draft PR "RDP in the browser (WIP)", branch
   `claude/rdp-tunnel-…`).** Done, and signed in to a real Windows VM through guacd on 2026-12-20
   (step 4 below):
   - `runner/src/guac.js`: Guacamole protocol encoder and parser, `connectArgs()`, which sets
     only fixed parameters with `security=nla` and never `ignore-cert`, and one-time `Tickets`
     that last 60 s.
   - Runner: `POST /api/vms/:id/rdp/ticket` takes the user name and password and returns a
     ticket. WebSocket `/api/vms/:id/rdp?ticket=` connects to guacd at 127.0.0.1:4822, does the
     handshake to this VM's own forward at `host.docker.internal:<port>`, sends the tunnel UUID
     that guacamole-common-js expects, then relays text both ways.
   - Web: `POST /api/vms/:id/rdp/ticket` (owner only, CSRF, audit `rdp-open`, password never
     logged) and WebSocket `/ws/rdp/:id?ticket=` relayed to the runner.

   Still to build, in this order:
   1. ~~Pin the guest's certificate.~~ **Done.** The first ticket reads Windows' Remote Desktop
      certificate inside the guest through the guest agent (`rdp.CERT_SCRIPT`, SHA-256 of
      `Cert:\LocalMachine\Remote Desktop`) and saves it to `rdp-cert.json` (0600) in the VM's
      folder. guacd gets it as `cert-fingerprints`. The runner never accepts an unverified
      certificate. Without the guest agent, the ticket is refused with a clear message.
      Checked on rdp-test (2026-12-20): guacd accepted the pinned fingerprint.
   2. **Done as its own page, not a console tab:** `web/public/rdp.html` + `rdp.js`, opened by
      **Open in the browser** on the VM's Remote Desktop card. It has a sign-in box, POSTs for
      a ticket, then runs `Guacamole.WebSocketTunnel('/ws/rdp/<id>')`, with mouse, touch,
      keyboard and scale-to-window. guacamole-common-js is served from `/vendor/guacamole`. Not
      yet tried against a real Windows VM. The original plan follows, for reference:
      **An RDP tab in `web/public/console.html`.** Serve
      `node_modules/guacamole-common-js/dist/…` like noVNC. Add a sign-in box with user name and
      password, POST it for a ticket, then use `new Guacamole.WebSocketTunnel('/ws/rdp/<id>')`
      with `connect('ticket=…')`, and hook up the mouse and keyboard. Restart the web app after
      editing `console.html`, because of the CSP hash.
   3. **Done (2026-12-20):** share links with console or power access (`POST /api/share/:token/rdp/ticket`,
      `/ws/share/:token/rdp`, a button in the share console). The original note: put a ticket route under
      `/api/share/:token/` and a `/ws/share/:token/rdp` path. Never give a share link the saved
      password.
   4. **A real test.** 2026-12-20: **sign-in works.** James signed in as `tester` on rdp-test in
      the browser and reached the desktop, with the wallpaper on (`enable-wallpaper`). Two fixes
      it needed: guacd's container had a read-only home folder, and FreeRDP then failed every
      sign-in with "Security negotiation failed (wrong security type?)". `docker-compose.yml` now
      gives it a private tmpfs at `/home/guacd` (James approved the locked-file change). The
      x64 qemu-ga MSI fails on Windows 11 ARM64 (VSS/COM+ 80110401): README has the
      `msiexec /a` + `sc.exe create` workaround. Checked the same day at 390 × 844, 844 × 390 and
      1000 × 700: sign-in box fits, mouse and keyboard work, and the desktop fills the window.
      Resizing uses guacd's `reconnect` method, because `display-update` left Windows at its
      first size. PR #30 was merged on 2026-12-20. Setup notes from the test: guacd runs on
      127.0.0.1:4822 only. The scratch VM **rdp-test** runs Windows 11 Pro ARM with a local
      account `tester` and Remote Desktop on, in a scratch StackMini on 127.0.0.1:13080 (its
      own temporary data folder, user `demo`; the passwords stay in files next to that data,
      never in the repository). The license was accepted with James's OK. Steps that were used:
      - At the desktop, install the guest agent from the attached virtio-win disc. ARM64
        `vioserial\w11\ARM64` (Device Manager → update driver), then the x64 agent the way
        README describes (the MSI itself fails on ARM64), which runs under Windows' x64
        emulation. Check that `qga.sock` answers.
      - VM page → Remote Desktop → **Open in the browser**, sign in as `tester`. Check
        `rdp-cert.json` appears, then mouse, keyboard, fit to window, and 390 px.
      - Done: CI was green and PR #30 was squash-merged.
      Earlier note: test with `docker-compose up -d guacd`. Check desktop and 390 px.
   - **Remember password for this VM: built (branch `claude/rdp-keychain`).** James chose the
     macOS login Keychain over `crypt.js` (no locked files change). `runner/src/keychain.js` runs
     `security`: the add command goes through `security -i` on stdin with the secret hex-encoded,
     so it never shows in `ps`. **Connect as …** and **Forget saved password** on `rdp.html`;
     share-link tickets never pass `useSaved`/`remember`. Not yet tried on the real Mac: tick
     Remember, connect, reload, use **Connect as …**, then **Forget**, and check Keychain Access
     (search `StackMini-RDP`). A local model can check the page with `screencapture -x /tmp/x.png`
     and read the image.
   Test on a copy of a Windows VM in the scratch setup, never on James's.
3b. **Done (branch `claude/rdp-lan`, 2026-12-20): "Allow Remote Desktop from my network"**, per Windows VM. Tried 2026-12-20 from an iPhone's Windows App: it connected once NordVPN was off on the Mac (0x704 before). James asked for it: useful on
   his home network. Off by default.
   - When on, that VM's RDP forward listens on the Mac's LAN address instead of 127.0.0.1, so
     normal RDP apps (Windows App, mstsc) on other devices can connect. Never `0.0.0.0` by
     default.
   - The VM's page shows the exact address and port to use, and warns that Windows' own password
     and Network Level Authentication are then the only protection.
   - Turning it off closes the port right away (QEMU `hostfwd_remove`/`hostfwd_add` through QMP,
     or the next start if that isn't possible: say which).
   - Files: `runner/src/rdp.js` (`rdpForward`), `runner/src/network.js`, the VM's Remote Desktop
     card in `web/public/app.js`, and validation in `web/src/server.js`.
   - Test that the port is closed on the LAN while the switch is off. Audit-log every change.
4. **Page is 15 px too wide at 390 px on a VM's page.** The Settings form and a link stick out
   (`#settings`, `#backup-card`). Fix it in the phone section of `web/public/styles.css`.
5. **"To test" in `TODO.md`:** the phone layout on a real iPhone, and live migration between two
   Macs. Both need James.

## How to check your work

- `./scripts/check.sh` takes about 30 seconds and starts no VMs. You're done only when it prints
  `ALL CHECKS PASSED`. Every commit runs it too.
- Tests may never be deleted, skipped or renamed to make them pass. The guard notices.
- **Scratch copy for real tests.** Run a second StackMini with its own data folder, so James's VMs
  are never touched:

  ```bash
  S=/private/tmp/stackmini-scratch          # any empty folder outside ~/VMManager
  mkdir -p $S/data $S/web
  openssl rand -hex 12 > $S/pw               # the scratch login's password (user: demo)
  RUNNER_TOKEN=$(openssl rand -hex 16)
  VMM_DATA_DIR=$S/data RUNNER_PORT=17070 RUNNER_BIND=127.0.0.1 RUNNER_TOKEN=$RUNNER_TOKEN node runner/src/server.js &
  (cd web && DATA_DIR=$S/web PORT=13080 LISTEN_HOST=127.0.0.1 RUNNER_URL=http://127.0.0.1:17070 \
     RUNNER_TOKEN=$RUNNER_TOKEN ADMIN_USER=demo ADMIN_PASSWORD="$(cat $S/pw)" node src/server.js &)
  ```

  - Open http://127.0.0.1:13080. Put test ISOs in `$S/data/isos` as copies: use `cp -c`, never a
    move.
  - Restart the web app after editing `console.html`. Its inline script is allowed by a hash that
    is computed at start.
  - Stop only the scratch VMs you made yourself.

## Locked files

- `scripts/guard.mjs` lists the locked files:
  - AGENTS.md, CLAUDE.md, the guard, check.sh and the git hooks
  - `.clinerules` hooks and `.claude/settings.json`
  - every `package.json` and lock file
  - `web/src/security.js`, `runner/src/crypt.js` and `runner/src/fsbrowse.js`
  - the bundled firmware, `setup.sh` and the install scripts
  - Docker files and `.env.example`
  - the CI workflow
- Only James can unlock them: he runs `touch .unlock`, which lasts one hour. **Never create
  `.unlock` yourself**, and never edit or commit a locked file without him. If a change needs one,
  write down the exact change and ask him.

## Never touch

- James's VMs and everything in `~/VMManager` or another VM folder. Don't start, stop or delete
  his VMs to "test". Reading their status is fine.
- `.env`, keys, tokens and passwords. Never log or commit them.
- Treat the GitHub repo as public (it's private for now). Never commit personal details: host names, private paths, IP
  addresses, product keys or anything from James's own VMs. Don't accept licenses or terms for James.

## Gotchas

- **ExFAT drive and `._` files.** The repo is on `/Volumes/Mac`, an external drive where macOS
  writes `._name` files.
  - Git prints `error: non-monotonic index .git/objects/pack/._pack-….idx` on every command. It's
    harmless. Deleting that file is James's call.
  - Ignore `._*` files everywhere.
- **VPN.** A VPN app that filters local traffic (such as an "Invisibility on LAN" setting) blocks the Mac's DHCP, so these VMs get no network:
  - macOS VMs (Tart)
  - Linux VMs with Rosetta, unless they're bridged

  QEMU VMs aren't affected.
- **Tart (Apple's Virtualization.framework) vs QEMU.**
  - Tart runs macOS VMs and Linux VMs with Rosetta. Its shared folders, network and disks are
    fixed when the VM starts, and it can't suspend, use USB or play sound.
  - QEMU runs everything else: HVF on Apple Silicon for ARM64 guests, slow TCG emulation for x86.
  - x86 desktops are slow. Use ARM64 ISOs where they exist.
- **Suspend and live changes.** A saved VM state only loads into QEMU with the exact same
  hardware (`argsHash` in `qemu.js`). Only shared folders may differ, through `liveshares.js`.
- **Encrypted VMs.** Every disk command goes through `crypt.withKey()`.
- **Two programs.**
  - `runner/` runs on the Mac and can see its files.
  - `web/` runs in Docker and only talks to the runner over HTTP.
