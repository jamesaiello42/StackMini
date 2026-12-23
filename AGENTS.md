# Rules for coding assistants

Read this before every task. It is for Cline, Claude Code, Codex, Copilot and any local model.

VM Manager runs James's virtual machines on his Mac. It is his main Mac infrastructure: the
VMs hold real work, and some are encrypted. **A bug that loses a VM, its disk or its password
is far worse than a missing feature.**

## How to work

1. Read the part of `README.md` about the feature you will change, and the code around it.
2. Make ONE small change. Edit the lines that need it; don't rewrite files.
3. Run `./scripts/check.sh`. It takes about half a minute, starts no VMs and can't hurt anything.
4. You are finished only when it prints `ALL CHECKS PASSED`.
5. Still failing after 3 tries? Undo your change (`git checkout FILE`) and tell James what you
   tried. Don't keep guessing.

If a guard blocks you, do not look for a way around it. Tell James what it said.
Every commit runs the same checks (`scripts/git-hooks/pre-commit`); a failing commit is refused.

## Never

1. **Never touch James's VMs or their data.** Don't run, edit, move or delete anything in
   `~/VMManager` or another VM folder, and don't start, stop or delete VMs to "test". The tests
   make their own scratch folder.
2. **Never leave unfinished code.** No `... rest of the code ...`, no `// existing code here`,
   no `TODO: implement`. Write the real, complete lines.
3. **Never delete, skip or loosen a test to make it pass** (`test.skip`, `{ skip: true }`,
   `.only`, removing an `assert`). Fix the code.
4. **Never add a package.** Use Node's standard library and what is already in `package.json`.
5. **Never weaken security.** Logins, sessions and tokens (`web/src/security.js`), disk
   encryption (`runner/src/crypt.js`) and the folder browser's limits (`runner/src/fsbrowse.js`)
   are locked. Never turn off certificate checks, never log a password or token, and never put
   a real secret anywhere but `.env`.
6. **Never run programs through a shell string.** Use `execFile`/`spawn` with an argument list
   (`run(cmd, [args])` in `runner/src/util.js`). A VM name or path in a shell string can run
   commands on the Mac.
7. **Never commit `.env`**, keys or tokens. `.env.example` is the template.

## Traps in this project

- **Two programs.** `runner/` runs natively on the Mac (QEMU, Tart, files). `web/` runs in
  Docker and only talks to the runner over HTTP with `RUNNER_TOKEN`. The web app can't see the
  Mac's files; ask the runner.
- **QEMU arguments are tested.** Changing `buildArgs()` in `runner/src/qemu.js` changes every
  VM. Add a test in `runner/test/runner.test.js` for the new arguments.
- **Apple Silicon first.** Most VMs are `aarch64` with Apple's hypervisor (`hvf`). Some devices
  behave differently there (see the TPM comment in `start()`).
- **Encrypted VMs.** Disk commands go through `crypt.withKey()`; a plain `qemu-img` call on an
  encrypted disk fails or, worse, writes an unencrypted copy.
- **Paths.** VM folders can live on other drives (`storage.js`). Use `paths(id)` and
  `dataPath()`, never build `~/VMManager/...` by hand.
- **The web page** (`web/public/`) has no build step: plain ES modules. Put text from VMs or
  users into the page with `esc()` or `textContent`, never raw into `innerHTML`.
- **Phones.** The page must work at 390 px wide. Check `styles.css`'s phone section.

## Where things are

| To change | Edit |
|---|---|
| How a VM starts (QEMU arguments, firmware, TPM) | `runner/src/qemu.js`, `runner/src/qemu-*.js` |
| macOS VMs | `runner/src/tart.js` |
| Network modes and cards | `runner/src/network.js` |
| Where VMs and ISOs are stored | `runner/src/storage.js`, `runner/src/util.js` |
| Backups, export/import | `runner/src/backup.js`, `runner/src/appliance.js` |
| Windows driver disc | `runner/src/windrivers.js` |
| The runner's API | `runner/src/server.js` |
| The web API: signing in and the order of the routes | `web/src/server.js` |
| The saved VM list, the client for the runner | `web/src/core.js` |
| The VM API, checking a request's fields | `web/src/vms.js`, `web/src/vm-fields.js` |
| The page | `web/public/page-*.js` (one per page), `web/public/app.js` (start and router), `web/public/styles.css`, `web/public/mobile.js` |
| The console | `web/public/console.html`, `console-tools.js`, `console-touch.js` |

## Locked files

Some files can't be edited or committed without James: these guardrails, package lists,
security code, the bundled firmware, the install scripts and the Docker files. The list is in
`scripts/guard.mjs`. When a change there is really needed, explain why and ask James. Only he
unlocks them.
