# To-do

Known problems first, then open tests, feature ideas, then what is done. Tick an item off (`- [x]`) when it has
been tested on a real Mac and its bugs are fixed, note the commit, and move it to Done.

## Known problems (feature check on 2026-12-25)

Found by going through every feature with throwaway VMs on version c23bccf (#198), QEMU 11.1.4 and
Tart 2.43.0. No problem lost data. "Confirmed" means the cause was tested; "likely" means it was only
read in the code. Most noticeable first.

- [ ] Shared clipboard is missing from every ARM VM, though the console still shows its button. Confirmed: `vdagentSupported()` in `runner/src/qemu-features.js` runs `qemu-system-aarch64 -chardev help`, and QEMU 11.1.4 answers "No machine specified", so StackMini takes it as unsupported. With `-machine none` added, the list has `qemu-vdagent`. x86_64 isn't affected. After the fix, test copy and paste both ways in a Linux desktop: that couldn't be tried
- [ ] macOS VMs: the live console swaps red and blue, at every quality setting. The picture on the Machines page is right. Likely: `runner/src/vncshot.js` uses the color order the VM's screen reports, while noVNC asks for its own order and the VM ignores that. Seen on one VM (macOS 15.7.7)
- [ ] ⌘V in the console opens the search screen (Activities) of an Ubuntu 26.04 desktop, and the paste lands there. 2 of 2. Likely: `web/public/console-tools.js` lets go of the ⌘ key before it sends Ctrl+V, so the VM sees the Windows key tapped on its own
- [ ] Extra monitors stay black ("Display output is not active"). Confirmed on one Ubuntu desktop VM: the output only turns on when its console window sends a size, and `canSend` in `web/public/console.html` stops extra windows (`!head`) from doing so. With a size sent by hand, monitor 2 showed the desktop at once
- [ ] After a click on Record or the screenshot button, typing goes to that button until the VM's screen is clicked, and the first space stops the recording. Confirmed: the button keeps the keyboard focus
- [ ] Swapping one disc for another in a running Linux VM fails with "Device 'cd0' is locked and force was not specified, wait for tray to open and try again". 4 of 4. Again after 1 second fails too, after about 5 seconds it works; so does ejecting first. Likely: `changeMedia()` in `runner/src/qemu-live.js` ejects with `force` but swaps without it
- [ ] A VMware disk split into 2 GB pieces (`twoGbMaxExtentSparse`) can't be imported: "Could not open '…-s008.vmdk': Invalid argument". Likely: `checkImage()` in `runner/src/imagecheck.js` opens each piece by itself; a plain `qemu-img convert` of the same disk works. The file was made by `qemu-img`; none from VMware itself was tried
- [ ] Bridged macOS VMs: StackMini never shows the address, though the VM has one and internet. And without a chosen connection ("Automatic") `runner/src/tart.js` always takes `en0`, so a Mac that uses another one, such as Wi-Fi on `en1`, gives the VM no network
- [ ] Small: with a VM's page open while its ports change somewhere else, Save is refused with "Stop the VM before changing its hardware", also for a note. Reloading the page helps

The Rosetta setup error (under To test) was seen again. Not tested: Windows 11, Windows file checks,
Remote Desktop, a file check with fake internet, two VMs on an internal network, attaching USB, a power
cut, suspend when idle, a real phone.

## To test

- [ ] IPv4 on Tart's NAT (macOS, and Linux with Rosetta) needs IPv4 forwarding on the Mac. Confirmed on 2026-12-22 on the Mac mini: with `net.inet.ip.forwarding` = 0 a macOS VM had only IPv6 internet; after `sudo sysctl -w net.inet.ip.forwarding=1` a new one had IPv4 too. Still open: what switched it off isn't known, the setting is lost when the Mac restarts, and a Rosetta VM wasn't tested again after the fix
- [ ] A bridged Rosetta VM stopped seconds after its first start ("The virtual machine stopped unexpectedly"), started together with a second one; the next start worked. Seen once. The log of the run before is now kept (**Run before** under Logs), so the next time it says why
- [ ] Rosetta Quick create: cloud-init ends with `status: error`, because it starts the QEMU guest agent and these VMs have no port for it. The VM works. The fix is to skip that line for Rosetta in `cloudinit.js`, but a test in `runner.test.js` expects the line, so James decides
- [ ] Alerts on a real phone: the test message, and one for a VM whose QEMU was killed
- [ ] Power schedule on a real Mac: a start, a suspend and a shutdown at their set times
- [ ] Timer and automatic snapshots on a real Mac: a timer that ends, and a snapshot of a VM that's on, with how long it stops
- [ ] Power cut with a real battery or UPS, the health check with a real Windows VM, and network and drive numbers from Windows
- [ ] Attach a USB drive to a VM: needs a spare drive in the Mac

## Feature ideas (not started, from a brainstorm on 2026-12-21)

Ranked, best first. Nothing here is being built yet; pick one before starting it.

- [ ] Stacks: a tag's machines can be started, suspended or shut down together; still open: an order with delays, stopping in reverse. High value, medium effort
- [ ] Incremental backups: after the first full backup, copy only changed blocks (QEMU dirty bitmaps). High value, large effort
- [ ] VM names on the network: reach VMs as `name.local` instead of an IP and port, announced with the Mac's built-in `dns-sd`. Medium value, small effort
- [ ] Passkey or two-factor sign-in (a gap the README names against Proxmox). Medium value, medium effort; touches locked security files, so James must unlock them

## Done

- [x] Keep awake on the Mac mini on 2026-12-22, with a stand-in for a VM: `caffeinate` held the Mac awake while it ran and let go when it ended, when the switch was turned off and when the runner's process ended. Not tried on battery
- [x] HTTPS mode, bridged VM creation, and a live backup with just-saved files, on the Mac mini on 2026-12-22 (TESTING.md)
- [x] Windows on ARM guest agent installed at first sign-in: fresh Windows 11 Pro ARM64 install (build 26300) with a local account; the agent answered at the first sign-in and again after a shutdown and start, file copy both ways (73b2b1c)
- [x] Demo GIF of the main flows in the README (docs/demo.gif), launch post drafts in LAUNCH-POST.md (not posted)
- [x] GitHub repository jamesaiello42/StackMini (public), a copy of the code off this Mac; commits show only the GitHub no-reply address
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

- Gaming in a full VM (controller support stays; 3D acceleration was removed)
