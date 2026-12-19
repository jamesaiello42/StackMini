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

## Planned (in this order)

- [ ] Windows Remote Desktop in the browser console: plan in [RDP-PLAN.md](RDP-PLAN.md), waiting on James's decisions there
- [ ] Lowest priority: x86 programs without slow full emulation, the way Parallels does it. James's pick: Rosetta for Linux (Linux ARM VMs run x86_64 Linux binaries and `linux/amd64` containers through Apple's Rosetta, via Tart/Virtualization.framework), plus a note in the Windows flow that Windows on ARM runs x64 apps itself (Prism). Full x86_64 VMs (QEMU TCG) stay, labelled "Emulated (slow)"
  - Started on branch `rosetta-linux` (PR open, not merged): Quick create option, Tart Linux VMs with the rosetta share and binfmt setup. Tested so far: an x86_64 busybox runs in the guest through Rosetta (`uname -m` → x86_64; sha256 1.4×, gzip 1.6× the native ARM64 time). Still to do: the browser console shows a black screen for these VMs (the guest's console is on hvc0, not the screen), and the Docker `linux/amd64` test, which needs the VM's network (blocked by the Mac's VPN during testing)

## Future (not now)

- [ ] Gaming VM support. The main blocker is GPU acceleration: Linux guests can get 3D through QEMU's virtio-gpu Venus (Vulkan), passed to the Mac's Metal by MoltenVK; macOS guests get Apple's paravirtualized Metal GPU; Windows on ARM has no 3D driver for any of these, so Windows games run without acceleration

## To test

- [ ] Phone layout (4.2) on a real iPhone: the page, the console's touch and mouse modes
- [ ] Live migration: needs community testing (requires two Macs)
- [ ] AI test sandbox (experimental): a run from a folder and a Git URL, pass and fail, no-internet, time limit, keep on failure, and the `vmm-sandbox.mjs` CLI's exit codes
