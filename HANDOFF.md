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

1. **Finish the Windows 7 and XP installs (test only).**
   - Two scratch VMs are parked at their license screens: `test-win7` (a9f4cb0b) and `test-xp`
     (99754a7f).
   - Accepting a license is James's own step. Don't press F8 or tick the box for him.
   - Once he has accepted, skip the product key. If XP won't go on without a key, stop and tell
     him.
   - Then record these in `TESTING.md` and in the README's "Tested guest operating systems"
     table:
     - setup time
     - network: e1000 for 7, rtl8139 for XP
     - display
     - sound: HDA for 7, AC97 for XP
     - mouse
   - Files: `runner/src/windrivers.js` (`legacyWindows()`), `runner/src/qemu.js` (`buildArgs`),
     and the `WIN_LEGACY` defaults in `web/public/app.js`.
   - Fix any preset bug you find with a test in `runner/test/runner.test.js`.
2. **"Sign in with a code"** (TV-style device login). New feature, not started.
   - On a new device, the login page offers "Sign in with a code". It shows an 8-character code
     like `ABCD-EFGH` (no 0/O/1/I/L) and a QR code, and waits for approval (long-poll or SSE).
   - On a signed-in device, "Sign in another device" appears in the header menu and in Settings.
     You type the code there. It shows the other device's browser, OS and IP, with Approve and
     Deny buttons. Approval gives the new device a normal session.
   - Rules:
     - Codes last 5 minutes and work once. Store them hashed.
     - Rate-limit making codes and entering codes.
     - Only an admin can approve; share-link guests can't.
     - CSRF header on approve.
     - Audit log for create, approve, deny and expire, but never log the code itself.
     - The session is bound to the current password like every other session.
     - Setting "Allow sign-in with a code" is OFF by default. When it's off, the endpoints return
       404 and the login page hides the option.
   - Files: `web/src/server.js` (routes, audit) and `web/public/app.js` / `index.html` (pages).
     You also need sessions from `web/src/security.js`, **which is locked**: write down exactly
     what it needs and ask James. Don't work around it.
   - No new packages. The QR code must be drawn without a library, or shown as text only.
   - Tests go in `web/test/api.test.js`. Check the page on a desktop and at 390 px.
   - Add a README section.
3. **Windows Remote Desktop in the browser.** See `RDP-PLAN.md`. It waits on James because guacd
   is in locked Docker files.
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
- Don't make the GitHub repo public. Don't accept licenses or terms for James.

## Gotchas

- **ExFAT drive and `._` files.** The repo is on `/Volumes/Mac`, an external drive where macOS
  writes `._name` files.
  - Git prints `error: non-monotonic index .git/objects/pack/._pack-….idx` on every command. It's
    harmless. Deleting that file is James's call.
  - Ignore `._*` files everywhere.
- **VPN.** NordVPN's "Invisibility on LAN" blocks the Mac's DHCP, so these VMs get no network:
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
