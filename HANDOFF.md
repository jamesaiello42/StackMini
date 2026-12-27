# Handoff: where to pick up

Updated 2026-12-26. James maintains StackMini by hand from early 2027, with a local AI for small fixes.
The first part is for James, the rest for any coding assistant (Cline, a local model, or Claude).
Assistants: read [AGENTS.md](AGENTS.md) first. Its rules win over anything here.

## For James: one fix, from start to finish

Do one problem at a time, and finish it before you start the next. Terminal commands run in this folder.

1. **Pick a problem** in [TODO.md](TODO.md), under "Known problems". Start with the ones that name one
   file and a cause. "Which work fits a local AI" below says what to leave alone.
2. **Write the task.** Copy [tasks/TEMPLATE.md](tasks/TEMPLATE.md) to a new file in `tasks/` and fill it in.
   [tasks/console-focus.md](tasks/console-focus.md) is an example. That problem was fixed on 2026-12-26, so use your
   own file's name below.
3. **Let the local AI work on it**, for at most 60 minutes here. The first line switches it on, the last
   one off again:

   ```bash
   rm -f ~/StackMiniLocalAI/OFF
   git fetch origin
   node ~/StackMiniLocalAI/cover.mjs add tasks/my-task.md
   mv ~/StackMiniLocalAI/queue/my-task.md ~/StackMiniLocalAI/done/
   node ~/StackMiniLocalAI/cover.mjs run ~/StackMiniLocalAI/done/my-task.md 60
   touch ~/StackMiniLocalAI/OFF
   ```

   - It works in a copy of its own, without internet, and can't reach your VMs or GitHub.
   - `add` notes which version to start from. The `mv` keeps the background service from starting the
     same task a second time.
   - Close big apps first: the model needs about 29 GB of free memory.
   - Leave the Terminal window open until the command ends. Creating `OFF` from a second window stops a run
     within seconds.
4. **Read the result** at the bottom of `~/StackMiniLocalAI/REPORT.md`. The local AI never commits: its edits
   are saved in a file, `uncommitted.patch`, and the report says where.
   - **CUT OFF:** this happens, for example when the guard refuses a command. Let it go on from its saved
     edits with the command in the report. Remove `OFF` before that and create it again afterwards, as in step 3.
   - **No edits, or the wrong ones:** make the task smaller or clearer and start again at step 3.
5. **Put its edits on a branch, and read every changed line:**

   ```bash
   git switch -c my-fix origin/main              # pick a name that says what it fixes
   git apply --index ~/StackMiniLocalAI/logs/…/uncommitted.patch      # the path from the report
   git diff --cached
   ```

   Ask the local AI to explain any line you don't understand. Say no to a change that touches files the
   task didn't name, removes a test, or is much bigger than the problem. To throw it all away:
   `git reset --hard && git switch main`.
6. **Check it.** Run `./scripts/check.sh`. The local AI can't do that itself, because its sandbox blocks
   programs that some of the tests need. Then try the change yourself in the scratch copy ("How to check
   your work" below).
7. **Commit and merge it.** The commit runs the checks again. Merge only when GitHub's checks are green:

   ```bash
   git commit -m "What it fixes, in a few words"
   git push -u origin my-fix
   gh pr create --fill
   ```

8. **Update your StackMini.** Back up the VMs that matter first.

   ```bash
   git switch main && git pull
   (cd runner && npm ci)
   docker-compose up -d --build
   launchctl kickstart -k gui/$(id -u)/com.vmmanager.runner
   ```

   Running VMs keep running. **If something is broken afterwards**, press **Revert** on the pull request on
   GitHub, merge that, and run the same four lines again.

### Which work fits a local AI

| Fits | Leave alone, or get stronger help |
|---|---|
| Wording, layout, a button that does the wrong thing | How a VM starts: `runner/src/qemu.js` and `qemu-*.js` |
| A bug with a known cause in one file | Disks, snapshots, backups, encryption and moving VMs |
| A missing test for something that works | Signing in, sessions, tokens and share links |
| Explaining what a piece of code does | Anything that changes more than about three files |

A green check means the tests still pass. It doesn't prove that the fix is right, so always try it.

### Regular upkeep

- **Every month:** look at Dependabot's pull requests on GitHub, and merge those with green checks one at a
  time. Restore one backup as a new VM, to know that backups work.
- **Before `brew upgrade`:** wake suspended VMs and shut them down. A saved VM may not wake in a newer
  QEMU.
- **After updating QEMU:** the README names the script to run again if you use USB devices in VMs.
- **GitHub's bill:** checks on pull requests use paid minutes once the free ones run out, so look at
  https://github.com/settings/billing now and then.

### Learning the code

An order that goes from easy to hard. Read each file with the local AI beside you, and change something
small in the scratch copy to see what happens.

1. `web/public/page-machines.js` and `web/public/common.js`: a page, and what all pages share.
2. `web/src/vms.js`: what happens on the server when a button is pressed.
3. `runner/src/server.js`: how the web app's request reaches the Mac.
4. `runner/test/runner.test.js`, then `runner/src/qemu.js`: how a VM is started. The tests show what goes
   in and what should come out.

[CONTRIBUTING.md](CONTRIBUTING.md) has a table of what is in which file.

## Paste this into your local AI

For working together in Cline, instead of the run above:

> Read AGENTS.md and HANDOFF.md in this folder. Then do the task in tasks/my-task.md and nothing
> else. First tell me in plain words what you will change and wait for my OK. Make one small change at a
> time, run ./scripts/check.sh after each one, and stop when it prints ALL CHECKS PASSED. Test with
> the scratch copy described in HANDOFF.md, never with my VMs in ~/VMManager. If a guard blocks you or
> a check still fails after 3 tries, stop and tell me what it said. Don't touch locked files. Don't
> commit, push or merge.

Put your own task's file name in it.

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
