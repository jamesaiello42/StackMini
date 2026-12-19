# Launch post drafts

Drafts only: **nothing here has been posted.** James decides if, when and where. Before posting:
the repository must be public, `<repo URL>` replaced, the demo GIF and screenshots checked once
more for anything personal, and the "Status" lines checked against TESTING.md on the day.

Each community has its own rules (r/selfhosted and r/homelab limit self-promotion; Show HN needs
something people can try). Read them on the day; post as yourself and stay around to answer.

---

## r/selfhosted

**Title:** StackMini: a self-hosted web dashboard for VMs on a Mac mini (Linux, Windows on ARM, macOS guests)

I've been running my VMs on a Mac mini and wanted to manage them the way Proxmox manages a Linux
box: from a browser, from any device, with an API, instead of a desktop app on the Mac itself.
So I built StackMini. It's MIT-licensed and self-hosted.

![demo](docs/demo.gif)

What it does:

- **Linux, Windows 11 on ARM and macOS guests** in one dashboard: QEMU with Apple's hypervisor
  for Linux/Windows, Apple's Virtualization framework (through Tart) for macOS.
- **Quick create:** an Ubuntu or Debian cloud image that boots ready to SSH, no installer.
- **Browser console** (noVNC) that works on a phone, with clipboard, file copy in and out,
  USB passthrough and sound.
- **Share links:** give someone the screen of one VM for a limited time (view only, console, or
  with power buttons) without giving them your login.
- Snapshots, scheduled live backups, templates with linked clones, encrypted VMs, port forwards,
  bridged networking, a REST API with tokens.
- Runs on Linux with KVM too (both parts in Docker).

How it's built: the web app runs in Docker; a small native "runner" on the Mac starts QEMU/Tart,
because containers on macOS can't use the hypervisor. The web app only talks to the runner over
HTTP with a token.

Status: beta. Day-to-day features are tested on Apple Silicon with real Ubuntu and Windows 11
guests (there's a TESTING.md with what was tried and what wasn't). Live migration between two Macs
and the AI test sandbox are marked experimental.

Install: `git clone <repo URL> && cd vm-manager && ./setup.sh`

Feedback very welcome, especially from anyone with a second Mac mini to try live migration.

---

## r/homelab

**Title:** Turned my Mac mini into a small VM host with a Proxmox-style web UI (open source)

Mac minis are quiet, sip power and Apple Silicon runs ARM VMs at close to native speed, but every
VM app for the Mac is a desktop app. I wanted a headless box in the rack I can manage from my
laptop or phone, so I wrote StackMini.

![demo](docs/demo.gif)

The homelab-relevant bits:

- Headless: everything from the browser, comes back after a reboot (LaunchAgent + Docker).
- Bridged or NAT networking per VM, up to 4 NICs, port forwards for NAT VMs.
- Scheduled **live backups** to another drive or folder, restore as a new VM.
- **Templates and linked clones**, so a new VM only stores its changes.
- VM folders on any drive (internal, external SSD, NAS), moved with one click.
- **Encrypted VMs** (the disk is encrypted with a password you type to start it).
- REST API and tokens for scripts and CI; a sandbox page that runs a project's tests in a
  throwaway VM (experimental).
- Live migration of a running VM to another Mac (experimental; needs a second Mac to test).

On an M-series mini: ARM64 Linux and Windows 11 on ARM run with hardware virtualization; x86_64
guests work but are fully emulated and slow.

Status: beta, MIT. `<repo URL>`. Happy to answer questions about the setup.

---

## Show HN

**Title:** Show HN: StackMini – Proxmox-style VM manager for Mac minis

**URL:** `<repo URL>`

**Text:**

StackMini is a self-hosted web dashboard for running Linux, Windows on ARM and macOS virtual
machines on a Mac (or a Linux box with KVM).

Most Mac VM software assumes you're sitting at the Mac. I wanted to treat a Mac mini as a server:
manage it from any browser, script it through an API, and share one VM's screen with someone for
an hour without giving them an account.

Design notes that might be interesting:

- Docker on macOS can't use Apple's hypervisor, so the app is split: the web UI and API run in a
  container, and a small native Node.js runner on the host starts QEMU (with HVF) and Tart. They
  talk over HTTP with a shared token; the container never sees the Mac's files directly.
- The browser console is noVNC over a WebSocket proxied through both programs; the page has a
  strict CSP (no inline scripts or styles).
- Guest passwords for cloud-init are kept only as SHA-512 crypt hashes; share links are scoped
  per VM, expire, and can be revoked live.
- Windows 11 on ARM installs unattended, with the VirtIO drivers, Secure Boot and a software TPM.

It's beta: TESTING.md lists what has been tried on real hardware and what hasn't (live migration
between two physical Macs, for one). Feedback and bug reports are welcome.
