# Testing on a real Mac

Every feature, tested for real through StackMini (the page and the API) on a Mac mini (Apple
Silicon), with throwaway VMs. `./scripts/check.sh` runs the automated tests; this table is the
hands-on pass on top of them.

Results: ✅ works · 🔧 fixed (commit) · ⏳ not tested yet · 🙋 needs James or hardware (what's needed is in the notes)

| Feature | How it was tested | Result | Commit | Notes |
|---|---|---|---|---|
| Windows 11 ARM64 install from ISO (UEFI, Secure Boot, TPM, VirtIO network during Setup) | Full install through the console | 🔧 | 777c2d1, f9132b6 | |
| Windows local account (skip Microsoft account), computer named after the VM | Full install, desktop reached as the local user | 🔧 | 3da397a, f5599dd, 59686fd, 29a68ab | |
| Linux install from an ISO (Ubuntu Server 26.04 ARM64, from the catalog) | Full install; network, guest agent, file copy | 🔧 | bbb71d2, ba368b6 | |
| macOS VM (Tart): install, Setup Assistant, console, screen picture, network | Fresh install from Apple's restore image | 🔧 | 43f34f0, f1d0a8d | A VPN's "invisible on LAN" setting blocks the VM's DHCP; shown in the app |
| macOS snapshots | Shut down, snapshot, restore, boot to the lock screen | ✅ | cf71a57 | |
| Encrypted VMs: encrypt, lock, unlock, wrong password, locked after runner restart | Ubuntu VM | ✅ | | |
| Backups and restore (live and shut down, default and custom folder) | Throwaway VM backed up, deleted, restored, booted | 🔧 | b0b1c24 | |
| Recently deleted (7-day trash), permanent delete, audit log | Throwaway VM | 🔧 | e8409c2 | |
| Share links: time, opens, revoke, expiry, view only, power | Ubuntu VM from a browser without a login | 🔧 | a3a5224 | |
| Share links: full console tools at phone width, file transfer option | Ubuntu VM, 375 px, on-screen keyboard and key row, files in and out | 🔧 | 5c5120b | |
| Host memory on the dashboard and Host page | Compared with Activity Monitor (about 32 of 64 GB used, 32 GB cached files) | 🔧 | 7f93d68 | Cached files used to count as used ("63 of 64 GB"); now used, cached and pressure like Activity Monitor |
| Quick create (Ubuntu 26.04 cloud image, SSH key) | API; SSH in through the forwarded port, internet from the VM | ✅ | | Ready in about 40 s |
| NAT network and port forwards | SSH through 127.0.0.1:2222 and :2223; `curl https://example.com` from the VM | ✅ | | |
| Live snapshot (memory included) and restore | File written after the snapshot is gone; VM carries on from the snapshot moment | ✅ | | |
| Snapshot of a shut-down QEMU VM | API | ✅ | | |
| Clone | Shut-down VM cloned; clone boots with its own hostname, SSH port and host keys | ✅ | | |
| Template and linked deploy | Template refuses to start; linked clone deployed and booted | ✅ | | |
| Pause / resume, suspend / resume | SSH stops answering while paused; file written before suspend is there after resume | ✅ | | |
| Network cable unplug / replug | SSH stops, comes back | ✅ | | |
| CPU, RAM, disk size, extra disk, 4 network cards | Changed while shut down; `nproc`, `free`, `lsblk`, `ip link` in the VM | ✅ | | Changing hardware while running is refused with a clear message |
| Internal network between two VMs | Two VMs on "lab" with static addresses ping each other; still works after a runner restart | 🔧 | be234ce | Never worked on a Mac: QEMU's multicast sockets can't send on macOS. Now a small hub in the runner |
| CPU limit | 50% cap on a 3-vCPU VM with 3 busy loops: QEMU used about 150% of 300% | ✅ | | |
| Shared folders (read-write and read-only) | Mounted through the guest agent; file both ways; read-only refuses writes | ✅ | | |
| Shared folders added and removed while running | Ubuntu 26.04 ARM64 (scratch): add a read-write and a read-only folder, remove one, add another, all on the running VM from the page. Each change paused the VM 7.3 to 8 s; a loop writing the time every second kept running; new folders mounted at `/mnt/<name>`; the removed folder's device showed an empty folder; a folder open in a program was refused with its name and left mounted; suspend and resume afterwards worked; a restart dropped the removed devices | ✅ | | QEMU can't add a 9p folder at runtime, so StackMini saves the VM's memory and loads it into a QEMU with the new folders. A removed folder's place stays taken until restart, because the saved memory names its device |
| Sound for Linux desktops | Ubuntu 26.04.1 desktop ARM64 live ISO: new VMs from desktop ISOs get sound; `speaker-test -t sine -f 440` reached the browser console's audio socket (1.9 MB, 783,210 loud samples) | ✅ | | VMs made before need Sound turned on in Hardware and a restart |
| One console sets the VM's size | A Mac tab and a 375 px phone tab on the same VM: the first one sets the size, the other scales and shows "Size set by a Mac · Take over"; Take over moved the size to the phone; closing it gave it back to the Mac | ✅ | | Share-link guests can't take it from a signed-in admin |
| Guest agent and file copy | 3 MB upload and download, checksums match | ✅ | | |
| USB pass-through | Host device list only | 🙋 | | Needs a spare USB stick: the only devices are James's SSD, mouse and keyboard |
| Scheduled backup | Daily schedule set a minute in the past; ran by itself as a live backup | ✅ | | Uses the TZ in .env (America/Chicago) |
| USB passthrough, live attach of a device macOS holds | Switch Pro Controller: listed as Nintendo 057e:2009 "used by macOS"; attach now fails with a clear message and the Mac keeps the controller | 🔧 | 6d870dc | Before: "attached" while the VM got "can't set config #1, error -32" |
| USB capture (At every start) | Pro Controller saved on a throwaway Ubuntu 26.04 VM, VM restarted | ✅ | 6d870dc | Helper reinstalled (matches the repo). QEMU still runs as the user; guest: `lsusb` shows 057e:2009, `hid-nintendo` binds it (player 1 LED), evtest reads the IMU stream. Detached: macOS takes it back (AppleUserHIDDevice) |
| Console: VM follows the window (Linux, VirtIO GPU) | Window size → VM size; fixed sizes; HiDPI mode turns on scaling | ✅ | 6d870dc | A Linux text console can't grow past its boot size (asked 1920 × 1080, got 1280 × 768): set **Screen size at start** |
| Console size on Windows on ARM (ramfb) | Picker greyed out with the firmware path; ramfb via OVMF Platform Configuration on a test VM → 1024 × 768 | 🔧 | 12a5d94, d13b300 | Before: "follows the window" was offered but did nothing. Bigger sizes need the VirtIO GPU display + viogpudo driver: **needs James's OK to try on his Windows VM** |
| Autostart | Web app restarted with t-clone stopped and autostart on | ✅ | | "autostart: started t-clone" |
| OVA export → import | Linked clone exported (990 MB OVA), imported as a new VM, booted, marker file there | ✅ | | The linked clone came out as one full disk |
| Move a VM to another drive | Moved to /Volumes/Mac (ExFAT), started, console, live snapshot, shutdown | 🔧 | 8ecfa2e | Before: wouldn't start ("Failed to bind socket… Operation not supported"): ExFAT can't hold sockets. They now go in the data folder's run/ for VMs on other drives |
| Recently deleted | Deleted a VM on another drive, it went to that drive's .trash, restored, booted | ✅ | | |
| Encryption | Encrypt (refused while it had snapshots, with a clear message), lock, start refused, wrong password refused, unlock, boot | ✅ | | Password never in any log |
| API tokens | Create, list (no secret), use (list, pause), a token can't make tokens, bad token 401, revoke → 401 | ✅ | | |
| Audit log | Deletes, restores, snapshot deletes, share opens logged with source and IP | 🔧 | 502dab0 | Token create/revoke and encrypt/decrypt/password changes weren't logged; now they are (never the secret) |
| Console at phone width (375 px) | Bar, ⋯ More menu, keyboard/mouse buttons, VM follows the window in portrait | 🔧 | 097b52f | Portrait asked for 640 × 756, a wide picture with empty space below; now asks for the window's shape (640 × 1290), falling back to 640 × 756 when the guest can't grow (Linux text console) |
| Backup restore | Scheduled backup of t-clone restored as a new VM: extra disk, 3 NICs, new free port; booted | ✅ | | |
| Share link at phone width | Console link: full bar, no USB or settings; revoke → page says "This link was turned off" within seconds | ✅ | | |
| Folder picker | Lists /Volumes and the shortcuts (Home, Desktop, drives), marks unwritable folders | ✅ | | |
| HTTPS mode | | 🙋 | | Changes .env and restarts the web app: James's call |
| Clean-up after deleting a VM on another drive | Its socket folder stayed in the data folder | 🔧 | 687d29c | Now removed with the VM |
| Windows on ARM with the VirtIO GPU display | James's Win11 (26300): viogpudo already installed (pnputil), display switched to VirtIO GPU | ❌ | ebcfad8 | Firmware picture at 1280 × 800, then stuck on "Start boot option" for 4+ minutes, no answer to shutdown. Switched back to ramfb: back at the desktop. Hints and README now say not to use it |
| x86 apps in Linux VMs (Rosetta, Tart) | Quick create with Rosetta in a scratch copy; x86_64 busybox, `docker run --platform linux/amd64 alpine` (prints `x86_64`), console, Stop, bridged network | 🔧 | | x86_64 programs 1.4–1.6× the native ARM time. Fixed: black console (Virtualization.framework's VNC copies the screen only after its first viewer connects; the runner now connects once at start), **Stop lost files not yet written to disk** (`tart stop` pulls the plug on Linux; now the guest shuts down first), IP address on the login screen. NAT with the Mac's VPN on: no address (same as macOS VMs; hint shown, use bridged). **The NAT test with the VPN off is still to do** |
| Live migration | Two StackMinis on one Mac (second runner and web app with their own data folders and ports): Ubuntu VM moved there and back, with a guest writing to its disk 5 times a second and a 300 MB memory writer running | 🔧 | | Before: **the guest's kernel crashed** seconds after arriving (corrupt lists in the timer and slab code: memory copied while the guest ran on Apple's hypervisor came out stale), both tries. Now the guest pauses for the memory copy and the disk mirrors finish first: no crash, the disk writer's log has no gap over 1 s, the memory writer survived. Also fixed: a VM that had arrived by migration couldn't move on (duplicate TLS object). Between two real Macs: still to do |
| AI test sandbox | Scratch copy, Ubuntu 26.04 template (`qemu-guest-agent`, git, python3): folder run (excluded folders not copied, runs as the template user), Git URL with a branch, pass, fail (exit 3) with the VM kept, no internet (no DNS, no Mac, no LAN), time limit, cancel; CLI exit codes 0, 3, 5, 124, 125 (unknown template, bad token), 130 (Ctrl-C); a run from the page | ✅ | | About 12 s per run, 11 s of it booting. Runs never touched the project folder; throwaway VMs were deleted |
| Phone layout on a real iPhone | | 🙋 | | Needs James's iPhone |
| One-command installer (`install.sh`) on a fresh Mac | Throwaway macOS 26 VM from cirruslabs/macos-tahoe-base, repository copied in | 🔧 | | Mac checks pass; the missing executable bit was found and fixed; Homebrew downloads failed because HTTPS from the VM was blocked by the Mac's VPN app. Still to do: a full run with network, and Docker/QEMU need a real Mac (macOS VMs can't nest) |
| Ubuntu Desktop 26.04.1 boot speed, ARM64 vs x86-64 (4 vCPU, 8 GB, scratch copy) | Live ISO started from the page, screenshot every 10 s | ✅ | | ARM64 (HVF): installer on screen at 91 s. x86-64 (TCG): login screen at 7.5 min, no installer within 15 min. ARM64 desktop ISOs added to the library; new VMs take the ISO's CPU type |
| Windows 10 x64 boot to Setup under emulation (4 vCPU, 4 GB): what makes it faster | Same ISO, QEMU run directly, time until Setup's screen | ✅ | | `-cpu max` 27.1 s, Skylake-Client 30.2 s, Nehalem 31.8 s, qemu64+flags 31.1 s, tb-size 2048 MB 28.8 s, IDE CD 29.6 s; through StackMini 30–35 s. All within run-to-run noise: no setting is worth changing for speed |
| Windows 7 / XP hardware (scratch copy) | VM created as 7 and as XP; the Windows 10 ISO booted on 7's hardware | ✅ | | 7: i440FX + BIOS + IDE + e1000 + USB 1.1 tablet reached Setup in about 60 s and the mouse worked. XP: QEMU starts with RTL8139, Cirrus, AC97, Core Duo and boots the CD (the 64-bit Windows 10 loader then stops, as it should on a 32-bit CPU). **No real 7 or XP ISO tested yet** |
| More for emulated Windows: Hyper-V hints, 8 vCPUs | Same harness, baseline run before and after | ✅ | | Baseline 27.9 s (twice). Hyper-V hints (`hv-relaxed,hv-vapic,hv-spinlocks`) 27.1 s: a small gain at boot, and they save the guest timer and interrupt work later, so Windows 7 and newer get them. 8 vCPUs 29.5 s (slower than 4). Windows 7 hardware with the hints still reaches Setup |
| Windows 7 Professional SP1 32-bit, full install (scratch copy, James's ISO) | 7 preset, 2 vCPU, 3 GB, 40 GB, sound on; licenses accepted with James's OK | ✅ | | Setup screen in about 1 min, desktop about 17 min later. Product key skipped. e1000 found during Setup (it asked for the network location), HD Audio has a working volume icon, mouse worked throughout, display 800×600 |
| Windows XP Professional SP3 VL, install (scratch copy, James's ISO) | XP preset, 1 vCPU, 1 GB, 16 GB, sound on | 🙋 | | Text Setup in about 30 s; quick NTFS format and file copy fine; graphical Setup with a working mouse. Stops at the product key: volume-license media has no skip. Needs a key or a retail disc from James |
| Sign in with a code | Turned on in Settings; a signed-out browser asked for a code; approved from another session; the browser landed signed in. Settings card checked at desktop width and 390 px | ✅ | | API tests cover off-by-default (404), CSRF, single use, deny, rate limit, audit without the code, and expiry after 5 minutes |
