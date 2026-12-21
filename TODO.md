# Test and fix list

Things to try for real on a Mac, through StackMini, and fix when they break. Tick an item off
(`- [x]`) when it has been tested and its bugs are fixed, and note the commit.

## Done

- [x] Demo GIF of the main flows in the README (docs/demo.gif), launch post drafts in LAUNCH-POST.md (not posted)
- [x] Windows 11 ARM64 install: VirtIO network driver during Setup, Secure Boot, TPM (777c2d1, f9132b6)
- [x] Windows local account without a Microsoft account, computer named after the VM (3da397a, f5599dd, 59686fd, 29a68ab)
- [x] Console "Type clipboard" / Paste with Shift characters (d62e278)
- [x] Recently deleted (7-day trash), permanent delete, audit log (e8409c2)
- [x] Backup & restore on the Mac: live and shut-down backups, default and custom backup folder, restore as a new VM that boots (b0b1c24)
- [x] Private GitHub repository jamesaiello42/StackMini, a copy of the code off this Mac; commits show only the GitHub no-reply address
- [x] Dependabot updates: Express 5 (routes fixed), Node 26 LTS web image, Docker release actions (e4f6d59, 3895e17)
- [x] Linux install from the Ubuntu Server 26.04 ARM64 ISO, downloaded through the catalog: network during and after install, guest agent, file copy in and out (bbb71d2, ba368b6)
- [x] Encrypted VMs: encrypt, boot, lock, wrong and right password, locked again after a runner restart while running, unlock and boot; backups stay encrypted
- [x] Runner tests can't run against the real VM folder (1e4d4cd)
- [x] macOS install cut off by a runner restart shows as failed and can be retried (07c6827)

- [x] Share links: a link to use one machine for a limited time (view only, console, or with power buttons), tested on the Ubuntu VM from a browser that wasn't signed in: locked VM, start from the link, typing, view-only input dropped, revoke and expiry disconnect
- [x] Console "Type clipboard" typed into an Ubuntu 26.04 console: a line with every Shift symbol, capitals and a backslash arrived identical (checked with cmp in the guest)
- [x] macOS VM through Tart: install from Apple's latest restore image, Setup Assistant, console, screen picture (43f34f0), network with a VPN on the Mac (f1d0a8d), snapshot taken, restored (same MAC address, same IP) and booted

- [x] AI test sandbox: folder and Git URL runs, pass and fail, no internet, time limit, keep on failure, cancel, and the `vmm-sandbox.mjs` CLI's exit codes, tested in a scratch copy; no bugs found, Experimental label removed

## Planned (in this order)

- [x] Windows Remote Desktop in the browser: guacd, certificate pinned through the guest agent, sign-in tested on Windows 11 Pro ARM64 at phone and desktop sizes (PR #30). Share links (console and full-use) can open it too. "Remember password" in the Mac's Keychain is built; still to try on the real Mac (HANDOFF.md item 3)
- [x] x86 programs without slow full emulation, the way Parallels does it. James's pick: Rosetta for Linux (Linux ARM VMs run x86_64 Linux binaries and `linux/amd64` containers through Apple's Rosetta, via Tart/Virtualization.framework), plus a note in the Windows flow that Windows on ARM runs x64 apps itself (Prism). Full x86_64 VMs (QEMU TCG) stay, labelled "Emulated (slow)"
  - Done in PR #16: Quick create → **x86 apps (Rosetta)**. Tested in a scratch copy: x86_64 programs and `linux/amd64` containers run through Rosetta, console, graceful Stop, bridged network. Still to test: NAT with the Mac's VPN off
- [ ] Windows 10, 7 and XP through x86 emulation (slow, lowest priority, always last). Built in #22 and #23: a Windows version picker, older PC hardware with built-in drivers for 7 and XP, Hyper-V hints, and benchmarks (no other setting made it faster). Full installs of 7, XP and 10 done (TESTING.md). Still to fix from the Windows 10 test: the console's Type button drops characters on slow guests, the ramfb hint shows on x86-64, and picking an x64 ISO doesn't switch the CPU from ARM64

- [x] Windows VMs: "Allow Remote Desktop from my network" (off by default): the Mac's private LAN address only, opened and closed live through QEMU's monitor, address and warning on the card, audited. Tried from an iPhone (works with the Mac's VPN off; README says what to check)

## Future (not now)

- [ ] Gaming VM support. The main blocker is GPU acceleration: Linux guests can get 3D through QEMU's virtio-gpu Venus (Vulkan), passed to the Mac's Metal by MoltenVK; macOS guests get Apple's paravirtualized Metal GPU; Windows on ARM has no 3D driver for any of these, so Windows games run without acceleration

## Feature ideas (not started, from a brainstorm on 2026-12-21)

Ranked, best first. Nothing here is being built yet; pick one before starting it.

- [ ] Alerts on the phone: a push notification when a VM crashes, a backup fails, the disk is nearly full or the runner goes offline (Web Push in the installed app, encryption with Node's `crypto`). High value, medium effort
- [ ] Stacks: group VMs (web, database, worker) to start in order with delays, stop in reverse, and back up or snapshot together. High value, medium effort
- [ ] Keep the Mac awake while VMs run (`caffeinate`), and on battery or UPS power (`pmset`) shut down or suspend VMs cleanly. High value, small effort
- [ ] Watchdog: restart a VM by itself when its guest agent or a health check (a port or URL) stops answering. High value, small to medium effort
- [ ] Incremental backups: after the first full backup, copy only changed blocks (QEMU dirty bitmaps). High value, large effort
- [ ] Usage history: per-VM CPU, RAM, disk and network graphs over 24 hours and 7 days, and an optional `/metrics` page for Grafana or Home Assistant. Medium value, medium effort
- [ ] VM names on the network: reach VMs as `name.local` instead of an IP and port, announced with the Mac's built-in `dns-sd`. Medium value, small effort
- [ ] Scheduled power and snapshots: start or stop VMs at set times, and rolling snapshots that keep the last N. Medium value, small effort
- [ ] Run a command on many VMs: for example `apt upgrade` on every VM with a tag, through the guest agent, with results side by side. Medium value, medium effort
- [ ] Passkey or two-factor sign-in (a gap the README names against Proxmox). Medium value, medium effort; touches locked security files, so James must unlock them

## To test

- [ ] Phone layout (4.2) on a real iPhone: the page, the console's touch and mouse modes
- [ ] Live migration: tested and fixed between two StackMinis on one Mac (guest crash after arriving, and a VM that had arrived couldn't move on); between two real Macs still needs community testing
- [ ] Windows on ARM guest agent installed at first sign-in (branch claude/win-arm-guest-agent): try a fresh Windows 11 ARM64 install with a local account and check `qga.sock` answers
