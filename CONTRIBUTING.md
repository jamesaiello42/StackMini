# Contributing

Thanks for helping out! Bug reports, docs fixes and PRs are all welcome.

## Dev setup

No build step and no framework: Node 20+, plain ES modules, vanilla JS in the browser.

```bash
# terminal 1: runner (needs QEMU: `brew install qemu` or `apt install qemu-system qemu-utils ovmf`)
cd runner && npm install
RUNNER_TOKEN=dev-token-1234567890 VMM_DATA_DIR=/tmp/vmm node src/server.js

# terminal 2: web app
cd web && npm install
DATA_DIR=/tmp/vmm RUNNER_URL=http://127.0.0.1:7070 RUNNER_TOKEN=dev-token-1234567890 ADMIN_PASSWORD=dev node src/server.js
```

Open http://localhost:8080 and sign in as `admin` / `dev`. Frontend changes only need a browser refresh.

## Tests

```bash
cd runner && npm test   # QEMU argument building, cloud-init ISO writer, stats parsing
cd web && npm test      # API integration tests against a fake runner
```

The tests are split by topic. `runner/test/runner.test.js` has QEMU's command line (`args()` in `qemu-args.js` builds one), and the other files there are named after what they test. Every runner test file imports `scratch-data.js` first. The web API's tests start the web app and a fake runner by importing `web/test/web-app.js`; what that runner was asked is in its `calls` and `bodies`.

`web/test/browser.test.js` opens the page in a headless Chrome (or Chromium, Edge) with made-up VMs, and checks the layout at phone and desktop widths, script errors, and what the page says when the runner or the connection goes away. Without a browser installed those checks are skipped; CI always runs them. `CHROME_PATH` picks a browser.

`node --test web/test/gui-smoke.mjs` is the end-to-end test: a real Chrome clicks through the real page, with the real web app, runner and QEMU behind it. It signs in, creates a VM, starts it, types in its console, pauses, backs up, takes and restores a snapshot, restores the backup as a second VM, deletes, brings back and erases, and compares what is on the disks. It takes about 45 seconds, works in a scratch folder with ports of its own, and never sees your VMs. It needs QEMU and a browser, and because it starts VMs `check.sh` doesn't run it: run it yourself after changing one of those features. `SMOKE_SHOTS=folder` saves a picture after every step.

`node web/test/live-check.mjs` tries the features that work by the clock on a real Ubuntu VM: free space and network traffic, automatic snapshots, a restart after a live snapshot, the health check's restart, and timers. It takes about 15 minutes and downloads about 600 MB. `LIVE_ONLY=everyday` tries the ones used by hand instead: protection, web pages, notes on snapshots, saved commands, the storage page and the start order. It uses a scratch folder too, and never sees your VMs.

CI also boots a real (emulated) VM through the API, restores its backup and compares the disks, builds the web app's Docker image and runs shellcheck. Changes to documentation alone don't start it.

## Screenshots and demo GIFs

```bash
node scripts/shots.mjs                      # what there is to take
node scripts/shots.mjs dashboard phone      # these pictures
node scripts/shots.mjs demo                 # a recording, as a GIF
node scripts/shots.mjs picture new-snapshot --open vm:web-server --click "text=Take snapshot"
node scripts/shots.mjs gif find-a-machine --open "#/" --click "#switcher" --fill "#qs-input" media --hold 1500
```

They go to `shots/`, which git ignores, or to `--out FOLDER`. The names match `docs/screenshots`. `share-link` and `file-check` aren't covered yet.

The page and the web app are the real ones. The machines are made up (`scripts/shots/demo-machines.mjs`), and so is what their screens show (`demo-screens.mjs`), so a picture can't prove that a system runs in StackMini. No VM is started, your own StackMini isn't touched, and the scratch folder is deleted at the end. Before a picture is taken, the tool looks for this computer's name, your user name, home folder, e-mail and network addresses on the page, and refuses if one is there. It can't read text inside images, so look at a picture before you publish it. A page that asks the runner something new may need an answer in `demo-runner.mjs`.

It needs Chrome (or Chromium, Edge, Brave) and the web app's packages, nothing else.

## Where things live

| Path | What |
|---|---|
| `runner/src/qemu.js` | QEMU command line, starting, stopping, suspending and deleting a VM |
| `runner/src/qemu-*.js` | The parts it is built from: paths and status, QEMU's features, firmware and TPM, disks and clones, encryption, changes to a running VM, snapshots |
| `runner/src/tart.js` | macOS guests via Tart |
| `runner/src/cloudinit.js` | Pure-JS ISO9660 writer for cloud-init seeds |
| `runner/src/network.js` | NAT/bridged networking, MAC addresses, IP discovery (guest agent, ARP) |
| `runner/src/backup.js` | Live/offline backups, retention, restore |
| `runner/src/guestagent.js` | QEMU guest agent client: file copy, folder listing, mounting shared folders |
| `runner/src/sandbox.js`, `filecheck.js`, `runstore.js` | Sandbox runs, file checks, and the records both keep of their runs |
| `runner/src/readycopy.js` | The saved, prepared copy of a test template that file checks wake from |
| `web/public/console-tools.js` | Console clipboard panel, Files panel, drag and drop, paste |
| `runner/src/usb.js` | Host USB device listing (ioreg), controller recognition, live attach/detach over QMP, USB capture detection |
| `runner/scripts/vmm-qemu-capture` | Root wrapper (installed by `enable-usb-capture-macos.sh`) that starts QEMU as root, then drops to the user |
| `runner/src/audio.js` | Audio-only VNC client that streams VM sound to the console |
| `web/src/server.js` | Starts the web app: signing in, sessions, API tokens, and the order of the routes. Everything mounted after the sign-in check needs a session |
| `web/src/core.js` | What the other files build on: the saved VM list, the client for the runner, route helpers, the audit log |
| `web/src/vms.js`, `vm-disks.js`, `vm-fields.js`, `provision.js` | The VM API, disks and snapshots, checking a request's fields, making a new VM |
| `web/src/vm-copy.js` | What a clone, a machine from a template or a restored backup takes over. A new field that belongs to one VM only goes on its list |
| `web/src/library.js`, `backups.js`, `trash.js`, `sandbox.js`, `appliances.js`, `encryption.js`, `guest.js`, `console.js`, `share-links.js` | One part of the API each |
| `scripts/shots.mjs`, `scripts/shots/` | Screenshots and demo GIFs with made-up machines |
| `web/src/catalog.js` | Installer ISOs, cloud images and per-OS defaults |
| `web/src/schedule.js` | When a scheduled backup, start or stop is due |
| `web/src/power.js` | Starts and stops VMs on their schedule |
| `web/public/app.js` | The page's start: signing in and the router |
| `web/public/page-*.js` | One file per page: Machines, a VM, Image library, Sandbox, Host, Settings |
| `web/public/new-vm.js` | The New machine, Quick create and Deploy dialogs |
| `web/public/vm-*.js` | Parts about VMs: state and buttons, hardware fields, and the cards on a VM's page, one file for each big one (settings, snapshots, backups, drives, storage, danger zone). `page-vm.js` puts them in order; they share its `page` object, whose `vm` is always the newest answer |
| `web/public/common.js` | What every page uses: DOM helpers, `api()`, shared state, dialogs, toasts |
| `web/public/folder-picker.js`, `import-appliance.js`, `backups.js`, `shares.js` | Parts used by more than one page |
| `web/public/console.html`, `rdp.html`, `styles.css` | The console, Remote Desktop, all styles |

## Guidelines

- Keep dependencies minimal: the web app has two (`express`, `ws`), the runner has one (`ws`).
- Anything user-supplied that reaches a command line or the filesystem must be validated (see `validateVm`).
- StackMini is for Macs: new VM features must work on macOS (HVF). Linux as the host isn't supported. The runner still starts there with emulated VMs, only because CI and the tests run on Linux.
- Add or update tests for behavior changes.
