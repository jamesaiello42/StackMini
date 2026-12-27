# Handoff: where to pick up

Updated 2026-12-26, for the coding assistants James uses on StackMini (Cline, a local model, or Claude).
Read [AGENTS.md](AGENTS.md) first: its rules win over anything here. If you'd like to contribute,
[CONTRIBUTING.md](CONTRIBUTING.md) is the page for you, and you can skip this one.

## State of the code

- **main** is the version to work from. `gh pr list --state all --limit 10` shows what changed last,
  and CHANGELOG.md says what it means for the user.
- [CONTRIBUTING.md](CONTRIBUTING.md) has a table of what is in which file.
- **James's live StackMini**:
  - The web app runs in Docker (`docker-compose up -d --build` in this folder, port 8080).
  - The runner is a launchd service (`launchctl kickstart -k gui/$(id -u)/com.vmmanager.runner`).
  - Redeploy only when James asks. Afterwards, check that the VMs that were on are still running.

## What's left, in order

1. **"Known problems" in [TODO.md](TODO.md).** They come from a check of every feature on 2026-12-25, with
   the likely cause of each. Do the one James names. "Confirmed" means the cause was tested; "likely"
   means you must check it first.
2. **"To test" in [TODO.md](TODO.md).** Pick a line that doesn't need James, another Mac or a real
   phone, and test it in the scratch copy below. Write down what you find.
3. **Windows XP needs a product key.** Windows 7 was installed in scratch and works (see TESTING.md).
   Setup won't go past the product key with the volume-license disc James has. Wait for James to
   give you a key or a retail disc. Never use a key from the internet. Then record network
   (RTL8139), display (Cirrus), sound (AC97) and mouse in TESTING.md and the README table.

"Feature ideas" in TODO.md can wait: since December 22, 2026 the aim is to improve what is there. Ask James
before you start one.

## How to check your work

- `./scripts/check.sh` takes between half a minute and a few minutes, and starts no VMs. You're done only when it prints
  `ALL CHECKS PASSED`. Every commit runs it too.
- Tests may never be deleted, skipped or renamed to make them pass. The guard notices.
- `node --test web/test/gui-smoke.mjs` clicks through the real page with throwaway VMs of its own, in
  about a minute. Run it after changing something it covers. `SMOKE_SHOTS=/tmp/shots` saves a
  picture after every step.
- **Look at the page.** After changing how something looks, take a screenshot with
  `screencapture -x /tmp/x.png` and read the image. Check it at 390 px wide too.
  For a page with made-up machines, `node scripts/shots.mjs phone dashboard` writes pictures to
  `shots/` (CONTRIBUTING.md has the rest). Use those, never a picture of James's own machines, in
  anything public.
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
- Only James can unlock them, with `touch .unlock`, which lasts one hour. **Never create
  `.unlock` yourself**, and never edit or commit a locked file without James. If a change needs one,
  write down the exact change and ask James.

## Never touch

- James's VMs and everything in `~/VMManager` or another VM folder. Don't start, stop or delete
  them to "test". Reading their status is fine.
- `.env`, keys, tokens and passwords. Never log or commit them.
- The GitHub repo is public. Never commit personal details: host names, private paths, IP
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
