# To-do

Open tests first, then feature ideas, then what is done. Tick an item off (`- [x]`) when it has
been tested on a real Mac and its bugs are fixed, note the commit, and move it to Done.

## To test

- [ ] Live migration: tested and fixed between two StackMinis on one Mac (guest crash after arriving, and a VM that had arrived couldn't move on); between two real Macs still needs community testing
- [ ] IPv4 on Tart's NAT (macOS, and Linux with Rosetta) needs IPv4 forwarding on the Mac. Confirmed on 2026-12-22 on the Mac mini: with `net.inet.ip.forwarding` = 0 a macOS VM had only IPv6 internet; after `sudo sysctl -w net.inet.ip.forwarding=1` a new one had IPv4 too. Still open: what switched it off isn't known, the setting is lost when the Mac restarts, and a Rosetta VM wasn't tested again after the fix
- [ ] A bridged Rosetta VM stopped seconds after its first start ("The virtual machine stopped unexpectedly"), started together with a second one; the next start worked. Seen once. The log of the run before is now kept (**Run before** under Logs), so the next time it says why
- [ ] `install-macos.sh` (locked file): running it again can stop with "Bootstrap failed: 5" when launchd is still ending the old runner, and `setup.sh` stops with it. Wait after `bootout` until `launchctl print` no longer finds the runner, or try `bootstrap` a few times. Found by a dry run with stand-ins for the Mac's tools, not seen on a Mac
- [ ] Rosetta Quick create: cloud-init ends with `status: error`, because it starts the QEMU guest agent and these VMs have no port for it. The VM works. The fix is to skip that line for Rosetta in `cloudinit.js`, but a test in `runner.test.js` expects the line, so James decides
- [ ] Alerts on a real phone: the test message, and one for a VM whose QEMU was killed
- [ ] Power schedule on a real Mac: a start, a suspend and a shutdown at their set times
- [ ] Attach a USB drive to a VM: needs a spare drive in the Mac

## Feature ideas (not started, from a brainstorm on 2026-12-21)

Ranked, best first. Nothing here is being built yet; pick one before starting it.

- [ ] Stacks: a tag's machines can be started, suspended or shut down together; still open: an order with delays, stopping in reverse, and backing up or taking snapshots together. High value, medium effort
- [ ] On battery or UPS power (`pmset`), shut down or suspend VMs cleanly. High value, small effort
- [ ] Watchdog: a VM whose QEMU died can start again by itself; still open: one that hangs, when its guest agent or a health check (a port or URL) stops answering. High value, small to medium effort
- [ ] Incremental backups: after the first full backup, copy only changed blocks (QEMU dirty bitmaps). High value, large effort
- [ ] Usage history is there for CPU, RAM and disk; still open: network traffic, and an optional `/metrics` page for Grafana or Home Assistant. Medium value, medium effort
- [ ] VM names on the network: reach VMs as `name.local` instead of an IP and port, announced with the Mac's built-in `dns-sd`. Medium value, small effort
- [ ] Rolling snapshots that keep the last N, taken on a schedule (starting and stopping VMs at set times is built). Medium value, small effort
- [ ] Passkey or two-factor sign-in (a gap the README names against Proxmox). Medium value, medium effort; touches locked security files, so James must unlock them

## Done

- [x] Keep awake on the Mac mini on 2026-12-22, with a stand-in for a VM: `caffeinate` held the Mac awake while it ran and let go when it ended, when the switch was turned off and when the runner's process ended. Not tried on battery
- [x] HTTPS mode, bridged VM creation, and a live backup with just-saved files, on the Mac mini on 2026-12-22 (TESTING.md)
- [x] Windows on ARM guest agent installed at first sign-in: fresh Windows 11 Pro ARM64 install (build 26300) with a local account; the agent answered at the first sign-in and again after a shutdown and start, file copy both ways (73b2b1c)
- [x] Demo GIF of the main flows in the README (docs/demo.gif), launch post drafts in LAUNCH-POST.md (not posted)
- [x] Private GitHub repository jamesaiello42/StackMini, a copy of the code off this Mac; commits show only the GitHub no-reply address
- [x] Dependabot updates: Express 5 (routes fixed), Node 26 LTS web image, Docker release actions (e4f6d59, 3895e17)
- [x] Runner tests can't run against the real VM folder (1e4d4cd)
- [x] Windows 11 ARM64 install: VirtIO network driver during Setup, Secure Boot, TPM (777c2d1, f9132b6)
- [x] Windows local account without a Microsoft account, computer named after the VM (3da397a, f5599dd, 59686fd, 29a68ab)
- [x] Windows 10, 7 and XP through x86 emulation (#22, #23): version picker, older PC hardware with built-in drivers for 7 and XP, Hyper-V hints, benchmarks; full installs of 7, XP and 10 (TESTING.md). The Windows 10 test's fixes are in: slower typing on emulated guests, no ramfb hint on x86-64, an x64 ISO switches the CPU to x86-64
- [x] Windows Remote Desktop in the browser: guacd, certificate pinned through the guest agent, sign-in tested on Windows 11 Pro ARM64 at phone and desktop sizes (#30); share links (console and full-use) can open it too
- [x] Windows VMs: "Allow Remote Desktop from my network" (off by default): the Mac's private LAN address only, opened and closed live, audited; tried from an iPhone
- [x] x86 programs without full emulation: Quick create → **x86 apps (Rosetta)** for Linux ARM VMs, and a note that Windows on ARM runs x64 apps itself (Prism); full x86_64 VMs stay, labelled "Emulated (slow)" (#16)
- [x] Linux install from the Ubuntu Server 26.04 ARM64 ISO through the catalog: network during and after install, guest agent, file copy in and out (bbb71d2, ba368b6)
- [x] macOS VM through Tart: install from Apple's latest restore image, Setup Assistant, console, screen picture (43f34f0), network with a VPN on the Mac (f1d0a8d), snapshot taken, restored and booted
- [x] macOS install cut off by a runner restart shows as failed and can be retried (07c6827)
- [x] Console "Type clipboard" / Paste with Shift characters (d62e278); checked in an Ubuntu 26.04 console with every Shift symbol, capitals and a backslash
- [x] Encrypted VMs: encrypt, boot, lock, wrong and right password, locked again after a runner restart while running, unlock and boot; backups stay encrypted
- [x] Backup & restore on the Mac: live and shut-down backups, default and custom backup folder, restore as a new VM that boots (b0b1c24)
- [x] Recently deleted (7-day trash), permanent delete, audit log (e8409c2)
- [x] Share links: view only, console, or with power buttons, tested from a browser that wasn't signed in: locked VM, start from the link, typing, view-only input dropped, revoke and expiry disconnect
- [x] AI test sandbox: folder and Git URL runs, pass and fail, no internet, time limit, keep on failure, cancel, and the `vmm-sandbox.mjs` CLI's exit codes; no bugs found, Experimental label removed
- [x] Remote Desktop "Remember password" in the Mac's Keychain (ab82ee1) and Remote Desktop sound in the browser; confirmed by James on the real Mac
- [x] Phone layout (4.2) on a real iPhone: the page, the console's touch and mouse modes; James: mouse support is "good enough"

## Parked (revisit later)

- [ ] Windows games without a full VM. Revisit in early 2027, after the sandbox is finished.
  - Idea: a thin compatibility layer (Wine-style: CrossOver, Highball, DAISY) that runs the Windows game on macOS with the Mac's GPU, not a Windows VM.
  - Only worth building into StackMini if the games can be played in the browser from another device (phone, PC). A launcher that only plays on the Mac's own screen doesn't fit StackMini.
  - Until then, use Highball or CrossOver on their own. Early 2027 is when CrossOver's version without Rosetta is due and the free tools should be more mature. Games with kernel-level anti-cheat won't run.

## Dropped

- Gaming in a full VM (the 3D and controller support that exists stays)
