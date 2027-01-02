<div align="center">

# StackMini

### Like Proxmox, but for Mac minis

**A self-hosted web dashboard for running Linux, Windows and macOS virtual machines on your Mac mini.**

Hardware-accelerated · Browser console · Ready-to-SSH Linux in one click · REST API

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)
![Apple Silicon](https://img.shields.io/badge/Apple%20Silicon-native-black?logo=apple)
![Docker](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white)

![Dashboard](docs/screenshots/dashboard.png)

**[Demo](docs/demo.gif):** Quick create an Ubuntu VM, sign in on the browser console, share it with a link, and the phone layout.

![Demo: quick create, console, share link, phone layout](docs/demo.gif)

</div>

## Why StackMini

Most VM apps for the Mac (UTM, Parallels, VMware Fusion) are desktop apps for one person sitting at that Mac. StackMini treats the Mac as a **server**, the way Proxmox treats a Linux box:

- **Run it from any device.** Everything happens in the browser, with a REST API and tokens for scripts and CI. Nothing needs to be installed on the computer you manage it from.
- **macOS, Linux and Windows guests in one place.** macOS VMs through Apple's Virtualization framework (via Tart), and Linux and Windows through QEMU with Apple's hypervisor, all in one interface.
- **Infrastructure features.** Encrypted VMs, scheduled live backups, templates with linked clones, and a choice of which drive each VM lives on.
- **Built for Apple Silicon.** ARM64 guests run at near-native speed, and StackMini catches Apple Silicon mistakes such as an x64 installer disc on an ARM VM.

That makes it a fit for Mac build farms, CI runners and home labs built on Mac minis.

> **Status: beta.** StackMini is young, and some newer features (encryption, macOS-guest snapshots) have been tested on QEMU and Linux but not widely on Macs yet. Keep backups of VMs you care about, and please [report issues](../../issues).

> **New name.** VM Manager is now **StackMini**. Internal names keep the old spelling so existing installs keep working: the data folder `~/VMManager`, the `VMM_*` settings, the `com.vmmanager.runner` service, the `vm-manager` folder, Docker container and log names.

## Features

### Create machines

- **Quick create:** pick Ubuntu, Debian, Fedora or AlmaLinux and get a VM you can SSH into in about a minute. Cloud-init sets up your user, so there's no installer to click through. Type your GitHub username to add your public SSH keys.
- **App server:** pick from 17 Docker apps, such as Jellyfin, Nextcloud, Home Assistant and Immich, and get a Linux server that installs them by itself. Each opens with one tap.
- **Your own containers:** deploy any Compose file or Dockerfile on a Linux machine from its page. StackMini installs Docker and opens the ports.
- **Install from an ISO:** a one-click catalog of popular distros, any URL, or your own upload. Windows 11 comes ready with UEFI, Secure Boot, a TPM 2.0 chip and network drivers, and can skip the Microsoft account.
- **macOS guests** on Apple Silicon, through [Tart](https://tart.run) and Apple's Virtualization framework.
- **Older Windows:** presets for Windows 10, 7, XP, and 95, 98 or Me, with hardware they know. They're emulated on Apple Silicon, so they're slow.
- **Bring your own:** import `qcow2`, `vmdk`, `vdi`, `vhdx` or `raw` disks, and `.ova` files from VirtualBox or VMware. Export VMs as `.ova` too.
- **Templates and clones:** turn a VM into a locked template and deploy new ones in seconds. Linked clones only store their changes, so 10 copies of a 20 GB VM start out at a few MB each.

### Use them from anywhere

- **Console in the browser:** full screen, sound, up to 4 monitors, Ctrl+Alt+Del, screenshots and screen recording.
- **Remote Desktop for Windows,** in the browser (preview) or in Microsoft's Windows App.
- **Made for phones too:** add it to your home screen and it works like an app. The console has a trackpad mode, a touch mode, pinch to zoom and a row with the keys phones lack. Remote Desktop takes the phone's shape.
- **Clipboard and files:** copy and paste both ways, drop files onto the console, and share folders from the Mac.
- **Share links:** let someone use one machine's screen for 30 minutes to 30 days without your login, view only or with keyboard and mouse.
- **Quick switcher:** press ⌘K, type part of a VM's name, and open, start or suspend it.
- **Web pages of a VM:** Home Assistant, a NAS or your own app opens with one tap from the VM's card.

### Run them by themselves

- **Schedule and timer:** start, suspend or shut down a VM at set times, once in half an hour to 12 hours, or when it has been idle for hours.
- **Autostart and start order:** VMs come back after a restart of the Mac, in the order you choose.
- **Health check and restart after a crash:** get an alert, or a restart, when a VM stops answering or its process dies.
- **Alerts on your phone** when a VM crashes, a backup fails, a drive is nearly full or the runner is offline.
- **Power cut:** suspend VMs when the Mac runs on a battery or UPS, and start them again after.
- **Linux updates:** see how many are waiting and install them with one tap, after a snapshot (apt and dnf).
- **Groups:** start, suspend, back up or snapshot all machines of a tag, or run one command on several and compare the results.
- **Keeps the Mac awake** while a VM runs, and lets it sleep when none does.

### Keep them safe

- **Snapshots:** roll back with one click. A live snapshot includes the memory, so the VM goes on exactly where it was. Take them by hand, or daily or weekly.
- **Scheduled backups** to an external drive or network share, while the VM runs. Old ones are pruned, and any backup restores as a new VM.
- **Encryption:** a VM's disks and TPM, with a password (AES-256).
- **Protect a machine:** one tick, and it can't be deleted, forced off, reset or rolled back. Deleted VMs stay in **Recently deleted** for 7 days.

### Test code and files you don't trust

- **AI test sandbox:** run your project's tests in a throwaway VM, so code written by an AI assistant (Ollama, LM Studio, Aider, Continue…) can't touch your Mac. A small CLI exits with the test's exit code.
- **Check a file:** open it in a throwaway, isolated Windows or Linux VM and get screenshots and a report: what it started, changed and tried to reach. On Windows, Microsoft Defender's verdict too. It can't prove that a file is safe.
- **Isolated VMs and a fake internet:** no way to the Mac, your network or the internet, and a helper that answers in the internet's place and logs every attempt.

### See what's going on

- **Live dashboard:** each VM's screen, CPU and RAM, with tags, notes, favourites, search and sorting.
- **Usage history** of each VM and of the Mac, over 24 hours and 7 days.
- **Storage page:** what VMs, snapshots, backups and images take up, and how full the drives inside your VMs are.
- **Activity:** what happened to your VMs, when, and who did it.
- **REST API with tokens,** and metrics for Prometheus, Grafana and Home Assistant.

### Hardware and network

- **USB passthrough:** flash drives, Arduinos, security keys and game controllers, live or at every start.
- **Networks:** NAT with port forwards, bridged (its own address on your home network), internal networks between VMs, or none. Up to 4 network cards, and you can unplug the cable of a running VM.
- **Disks:** up to 8 extra ones, compact them, swap discs while the VM runs, and keep or move each VM on the drive you choose.
- **CPU limit** and low priority, so a busy VM leaves room for the rest.

**Small:** no frameworks and no build step, with four runtime dependencies in total.

| Quick create | VM details | Console |
|---|---|---|
| ![The Quick create dialog with a choice of Linux images](docs/screenshots/quick-create.png) | ![A machine's page with its settings, logs and a snapshot](docs/screenshots/vm-details.png) | ![A Linux desktop in the browser console](docs/screenshots/console.png) |

| Quick switcher (⌘K) | Activity | Storage |
|---|---|---|
| ![The quick switcher: typing "de" lists matching machines and what can be done with them](docs/screenshots/quick-switcher.png) | ![The Activity page: what happened to each machine, when, and who did it](docs/screenshots/activity.png) | ![The Storage page: machines, backups and images, biggest first](docs/screenshots/storage.png) |

## Install (Mac mini)

Requirements: macOS 13 or later, [Homebrew](https://brew.sh), and [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [OrbStack](https://orbstack.dev).

```bash
git clone https://github.com/jamesaiello42/StackMini.git vm-manager
cd vm-manager
./setup.sh
```

`setup.sh` creates `.env` with random secrets, installs `qemu`, `swtpm` and `tart` with Homebrew, installs the runner as a LaunchAgent, and starts the web app with Docker Compose. At the end it prints the URL and your login.

**Or with one command,** which also installs Docker (Colima) if you have none. It needs macOS 14 or later and Homebrew, and puts StackMini in `~/StackMini`. It hasn't been tried from start to finish on a completely fresh Mac yet, so please [report](../../issues) what goes wrong:

```bash
curl -fsSL https://raw.githubusercontent.com/jamesaiello42/StackMini/main/install.sh | bash
```

> **Headless Mac mini?** Turn on automatic login (System Settings → Users & Groups) and Docker's "Start when you sign in", so everything comes back after a reboot.

## How it works

```
 Browser ──► Web app (Docker) ──────────► Runner (native, on the host) ──► QEMU + HVF       Linux · Windows · BSD
             UI, REST API, image library    starts VMs, snapshots, stats    Tart              macOS
             console WebSocket proxy        VNC over unix socket
```

Docker on macOS runs inside a Linux VM, so containers can't use Apple's hypervisor, and VMs started inside Docker would be fully emulated. The web app therefore runs in Docker, and a small native **runner** (Node.js, one dependency) starts VMs with hardware acceleration. The two share a data folder (`~/VMManager` by default) and talk over HTTP using a shared token.

## Usage tips

**Pick ARM64 images on Apple Silicon.** They run at near-native speed. x86-64 images work too, but they're emulated and roughly 5 to 20× slower. A desktop (GNOME, KDE) suffers most. The image library has ARM64 ISOs of Ubuntu Desktop, Fedora Workstation, Debian and Kali Linux. A new VM takes the CPU type of the ISO you pick, and it gets at least 4 vCPUs and 8 GB for a desktop ISO.

**Quick create** downloads the cloud image once and caches it in the image library. The VM's SSH command appears on its card, for example `ssh -p 2222 dev@mac-mini.local`. Allow about 30 seconds after the first boot for cloud-init to finish.

![The App server dialog: a searchable list of Docker apps with a few picked](docs/screenshots/app-server.png)

**App server** on the Machines page makes a Linux server with the Docker apps you pick. Search the list (17 apps, such as Jellyfin, Nextcloud, Home Assistant, Immich and Grafana), tick up to 15, choose a password and click **Create server**. StackMini creates an Ubuntu 26.04 VM with enough memory for them, and at its first start the VM installs Docker and the apps. That takes a few minutes, depending on your internet connection.

<img src="docs/screenshots/apps-card.png" alt="The Apps card of an app server: four apps running, each with its address and log" width="420">

- **Open an app** with one tap from the machine's card, or from the **Apps** card on its page, which also shows how far each app is and its log.
- **First sign-in:** most apps ask you to make an account when you first open them, so open them soon: until then, anyone on your network could. For the others the server makes a password. **Password…** on the Apps card shows it; StackMini doesn't store it.
- **Ports:** each app gets the port it is known for on the Mac (Jellyfin 8096), or the next free one when another program has it. The runner passes the connections on, so an app sees `10.0.2.2` as the address of every visitor, and its page doesn't open while the runner is off.
- **Where things are:** each app is a folder in `/opt/apps` on the server, with its `compose.yaml`, its passwords (`.env`) and its data. Media and downloads are in `/srv/media`. The files are yours to change; StackMini doesn't write over them.
- **Update an app:** `cd /opt/apps/jellyfin && sudo docker compose pull && sudo docker compose up -d`. Back up the machine first if its data matters.
- **Pi-hole** can only serve your other devices when the server is on the **Bridged** network.

**Your own containers** go on any Linux machine that runs: open its page and click **Deploy a container…** on the **Containers** card. Paste or open a Compose file or a Dockerfile, or start from an app of the list, such as Jellyfin, and change what you like. StackMini installs Docker if the machine doesn't have it, starts the container, and opens its ports on the Mac while the machine runs. **App server** has the same form for a new server.

- **What it needs:** the guest agent (Quick create and App server install it), a system whose own packages have Docker with Compose 2 (Ubuntu, Debian 13), or Docker already installed, and a network on NAT or Bridged. Images need a version for the machine's processor: ARM64 on Apple Silicon.
- **Dockerfile:** only the file itself is sent, so it can't `COPY` files from your computer. Give the ports, or let StackMini use its `EXPOSE` lines.
- **Ports:** devices on your network can reach them, like an app server's. A port below 1024 gets 8000 added (80 becomes 8080), and one that's taken gets the next free one.
- **Edit… and Remove…:** deploying again also gets the newest images. Removing keeps the data in `/opt/apps` unless you tick the box.
- **Passwords** in the files stay in the machine; StackMini doesn't store them.

The apps are their makers' own images, or LinuxServer.io's. Apps that only work over HTTPS, such as Vaultwarden, aren't in the list, because the server has no certificate.

**Windows 11**
- Download the ISO from Microsoft ([ARM64](https://www.microsoft.com/software-download/windows11arm64) / [x64](https://www.microsoft.com/software-download/windows11)) and upload it.
- **Network works during setup by itself.** Windows has no drivers for QEMU's VirtIO network card, so StackMini downloads the **VirtIO drivers** ISO into the library the first time you create a Windows VM. When the VM starts from its installer, StackMini copies the drivers for its CPU (ARM64 or x64) onto a small `VMM-DRIVERS` disc in a `$WinPEDriver$` folder. Windows Setup loads drivers from there automatically and installs them, so "Let's connect you to a network" just works.
- Already past Setup with no network? Click **Install driver** on that screen and pick the `VMM-DRIVERS` disc (or the VirtIO disc's `NetKVM\w11\ARM64` folder; `amd64` on Intel).
- ARM64 Windows VMs get a TPM 2.0 and Secure Boot (with Microsoft's keys) automatically, so Setup's checks pass. Secure Boot is a checkbox under Hardware for any ARM VM; turn it off for Linux installers that aren't signed. The Secure Boot firmware is edk2 from Ubuntu's `qemu-efi-aarch64` package, in `runner/firmware/` (license in `COPYRIGHT-edk2`).
- If setup still says the PC doesn't meet the requirements (for example less than 4 GB of memory), press **Shift+F10** and run `reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1` (repeat with `BypassSecureBootCheck` and `BypassRAMCheck`).
- You don't need to press a key for "Press any key to boot from CD or DVD": while the VM's disk is still empty, StackMini presses it. If a VM still ends up in the UEFI shell (`Shell>`), type `exit`, pick **Boot Manager** and the CD drive, or just Reset the VM.
- **Local account, no Microsoft account.** **Local account (skip Microsoft account)** is on by default when you create a Windows VM from an ISO. Pick a user name (default `user`) and, if you like, a password. StackMini puts an `autounattend.xml` answer file on the `VMM-DRIVERS` disc that only covers the first-run questions: it creates that administrator account, names the computer after the VM (letters, digits and hyphens, up to 15 characters) and hides the Microsoft account and Wi-Fi screens. Language, edition, license and disk are still yours to choose. The password is not saved in the VM list, only in the answer file in the VM's folder (`autounattend.xml` and `win-drivers.iso`, readable by your Mac user only). Without the option, press Shift+F10 at the account screen and run `start ms-cxh:localonly`.

**Windows 10, 7, XP and 9x** (pick the version under **Windows version** in **New machine**). They're x86 systems, so on Apple Silicon they're fully emulated and slow. If what you need runs on Windows 11, **Windows 11 on ARM is much faster** and runs most x64 apps itself (Prism).
- **Windows 10** uses the same PC as Windows 11 x64: UEFI, NVMe disk, Intel e1000e network. It reaches Setup in about 30 s on a Mac mini (4 vCPUs). The TPM is optional for 10.
- **Windows 7 and XP** don't have drivers for that PC, so they get an older one with drivers in the box: an i440FX board with BIOS (no UEFI, no TPM), an IDE disk and CD drives, a USB 1.1 mouse (tablet) and a PS/2 keyboard. **Windows 7** gets Intel e1000 network and HD Audio; **XP** gets RealTek RTL8139 network, a Cirrus display and AC97 sound. The emulated CPU is a Nehalem (7) or a 32-bit Core Duo (XP), which their kernels know. No VirtIO drivers disc and no answer file: Setup asks for the account itself. IDE leaves room for one extra disk and two CDs.
- **Windows 95, 98 and Me** (one choice, **Windows 95, 98 or Me**; tested with Windows 98 Second Edition) get an older PC still, with only devices they know: 1 vCPU, at most 512 MB of memory, an IDE disk, AMD PCnet network, Sound Blaster 16 and a PS/2 mouse. The display is Cirrus, or Standard VGA for an imported disk. There's no USB, guest agent, shared clipboard, shared folders or file copy.
  - **Importing a Windows 98 disk:** choose **Windows 95, 98 or Me** when you make the VM. Windows then installs its new hardware by itself, without a wizard for every device: the first starts look like the end of Windows Setup, for a few minutes, with a restart of its own. If the desktop comes up with **Windows 98 Setup** still behind it, restart from the Start menu, and answer Yes if Windows asks to restart once more. StackMini does this by setting one flag in the registry of the VM's own copy of the disk; the image in your library isn't changed. It only does it for a finished Windows 98 in `C:\WINDOWS`. Any other disk shows its wizards.
  - **Network card on that first start:** Windows asks for files from its CD. Type `C:\WINDOWS\SYSTEM` as the location and click **Skip File** for each one it can't find there. With **No network** it asks for nothing.
  - **Imported a disk as another Windows, and it doesn't start?** Shut the VM down and set **Windows version** in its settings. Here Windows does show its wizards: press Next through them, with the same location for files.
  - **No network after those wizards?** The card can be left half installed, under **Other devices** in Device Manager. Remove it there, restart, and Windows installs it properly.
  - **Enlarged disks:** an old startup code finds Windows by the number of heads the disk had when it was made, and enlarging a disk on import changes that number, which left Windows 95 hanging at **Booting from Hard Disk...**. StackMini reads the old number from the disk at every start and passes it on.
  - **Windows 95 starts slowly on purpose.** It stops with a "Windows protection error" on a fast processor, so StackMini slows the emulated one down until Windows 95's own screen is there (about 25 seconds on a Mac mini) and then gives it full speed. After a restart inside Windows, the console closes for a few seconds, because StackMini starts the machine again itself. While you install Windows 95 from a disc, the first restart can still show the error: force the machine off and start it once.
  - **No sound in an imported Windows Me?** Me doesn't notice the Sound Blaster by itself. Shut the VM down, set **Advanced hardware → Sound** to **Intel AC'97** and start it: Me has a driver for that card, and a disk from VirtualBox may have it set up already. Not yet tested here with Windows Me. The other way is **Control Panel → Add New Hardware** in Windows, and letting it search for hardware that isn't Plug and Play. Windows 95 and 98 have no AC'97 driver, so leave them on **On (auto)**.
  - **Mouse:** Windows 9x only knows a mouse that says how far it moved, and it doubles faster moves. The runner works that out for the console, so the pointer is where you point or tap. This counts on Windows' standard pointer speed: if you changed it (**Control Panel → Mouse → Motion**), put the slider back, or the two pointers drift apart. When the console opens, and on the first move after 10 seconds, the pointer jumps into a corner for a moment to find its place.
  - **Scrambled MS-DOS window?** Press Alt+Enter for a full-screen one (seen with an imported disk's generic VESA driver).
  - **MIDI:** .mid files play in all three. Windows 95 and 98 use the Sound Blaster's own music chip (FM, the sound of games from the 1990s). Windows Me with **Intel AC'97** uses Microsoft's software synthesizer.
  - **Shutting down:** use Windows' Start menu; the VM then powers off. The tested Windows 98 ignored StackMini's **Shut down** button.
  - These systems get no security fixes. Set the network to **No network** unless you need one, above all for a disk image from someone else.
- Speed under emulation: CPU model, translation cache size, disk bus and more than 4 vCPUs made no measurable difference (TESTING.md). Windows 7 and newer get Hyper-V hints (relaxed timing, virtual APIC, spinlock yield), which save the guest some work. The rest is the price of emulating an Intel CPU: for speed, use Windows 11 on ARM.

**Remote Desktop (Windows Pro, Enterprise, Education).** On a Windows VM's page, **Remote Desktop → Turn on** (while it's shut down) adds a forward from `127.0.0.1:<port>` on the Mac to Windows' port 3389, on the Mac's loopback only, never on your network. New VMs with a local account get Remote Desktop turned on by Setup; for an installed VM click **Turn on in Windows** (needs the guest agent). **Download .rdp file** opens it in Microsoft's [Windows App](https://apps.apple.com/app/windows-app/id1295203466) on the Mac; sign in with a Windows account that has a password. NAT network only for now.

**Remote Desktop on a phone or tablet.** Open the VM's page on the phone and tap **Remote Desktop → Open in the browser**. Windows takes the phone's shape, with a floating bar you can drag along the top and side edges.

- **Zoom:** tap to zoom in or back out; hold to choose how much. Pinching works too.
- **StackMini button** (the blue one): the session menu: **Mouse pointer** (drag moves the pointer, tap clicks, two-finger tap or hold right-clicks, double-tap and drag drags) or **Touch** (tap what you want), Start, Switch apps, Ctrl+Alt+Del, Test sound, Back to StackMini, Disconnect.
- **Keyboard:** the phone's keyboard plus Esc, Tab, Ctrl, Alt, Shift, Win, arrows and F-keys. Ctrl, Alt and Shift stay on for the next key. Tapping Win opens Start; hold it for shortcuts such as Win+R.

For the whole screen without Safari's bars, add StackMini to the Home Screen and open it from there.

**Allow Remote Desktop from my network** (off by default) on the Remote Desktop card also opens that forward on the Mac's home-network address: the first private address of its Wi-Fi or Ethernet (such as `192.168.1.20`), never every address (`0.0.0.0`). RDP apps on your other devices (Windows App on an iPad or another Mac, `mstsc` on a PC) then connect to the address and port the card shows. Anyone on your network can then reach Windows' sign-in, so Windows' own password and Network Level Authentication are the only protection: use a strong Windows password and only turn it on at home. On a running VM it opens and closes at once; otherwise it opens when the VM starts, on the address the Mac has then. Every change is in `audit.log`.

  *If other devices get "couldn't connect" (Windows App error 0x704) but it works from the Mac itself:* first turn off a VPN on the Mac (NordVPN's **Invisibility on LAN** hides the Mac from your network; turning the VPN off fixed it in our test). If it still fails, the Mac's firewall is dropping QEMU. QEMU runs in the background, so macOS never asks whether to allow it. Allow it once (the path changes after `brew upgrade qemu`, so do it again then):

  ```bash
  Q=$(realpath "$(brew --prefix qemu)/bin/qemu-system-aarch64")
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$Q"
  sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$Q"
  ```

  Also check that the other device is on the same Wi-Fi, without a VPN of its own.

**Remote Desktop in the browser (preview; signed in to Windows 11 Pro ARM64 on 2026-12-20).** **Open in the browser** on the Remote Desktop card opens a page that signs in to Windows through guacd. guacd runs in Docker on 127.0.0.1:4822 only; start it with `docker-compose up -d guacd`. Your Windows password goes in a one-time ticket that lasts 60 seconds and is never put in a URL. It isn't saved unless you tick **Remember password in this Mac's Keychain** (macOS only): the runner then keeps it in your login Keychain as a `StackMini-RDP` item for that VM (see it in Keychain Access), and the page offers **Connect as …** and **Forget saved password** next time. It's readable whenever you're logged in to the Mac, even for an encrypted VM that's locked. It never goes on a command line or in a log, deleting a VM permanently removes it, and share links can never use it. The first time, StackMini reads Windows' Remote Desktop certificate inside the VM through the guest agent and pins it, so certificate checks stay on; that needs the guest agent (on Windows 11 ARM64, see below). Share links with console or full-use access show a **Remote Desktop** button in their console when Remote Desktop is on for the VM: the guest signs in with a Windows account of their own (your password is never used), view-only links can't, and revoking or expiry disconnects it (`share-rdp-open` in `audit.log`). Design: [RDP-PLAN.md](RDP-PLAN.md).

**Guest agent on Windows 11 ARM64.** The virtio-win disc has no ARM64 guest agent, and its `guest-agent\qemu-ga-x86_64.msi` fails to install on Windows on ARM: its VSS provider can't register through COM+ (error `80110401`), so the whole MSI rolls back. The x64 agent itself runs fine under Windows' emulation. **A new Windows on ARM VM with a local account installs it by itself** at its first sign-in: the drivers disc carries the MSI and `stackmini-guest-agent.ps1`, which does the steps below (log: `C:\qga\stackmini-install.log`). For a VM made without a local account, or before this, install it yourself in an administrator PowerShell (the virtio-win disc is `E:` here):

```powershell
msiexec /a E:\guest-agent\qemu-ga-x86_64.msi TARGETDIR=C:\qga /qn
$exe = (Get-ChildItem C:\qga -Recurse -Filter qemu-ga.exe | Select-Object -First 1).FullName
sc.exe create qemu-ga binPath= "`"$exe`" -d --retry-path" start= auto
Set-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' HiberbootEnabled 0
Start-Service qemu-ga
```

`msiexec /a` only unpacks the files; `sc.exe` makes the agent a service that starts with Windows. The `HiberbootEnabled` line turns off Windows' Fast Startup: with it on, **Shut down** only hibernates Windows' core, and the agent stops answering when the VM's devices change before the next start, as in a copy for a file check. Without the VSS provider, the agent can't freeze Windows' file systems for a backup snapshot; everything StackMini uses it for (Remote Desktop, files, IP address, shutdown) works.

**macOS guests:** choose a fresh install from Apple's restore image (about 15 GB, 20 to 40 minutes) or a prebuilt Cirrus Labs image (`admin`/`admin`). Apple's license allows at most two macOS VMs running at once. Tart is free for personal use; check its license for other uses.

**Shutting down a macOS VM:** **Shut down** asks macOS, like a Mac's power button. macOS then shows *Are you sure you want to shut down your computer now?* and waits: open the console and click **Shut Down** (or shut it down from the Apple menu). **Force off** pulls the plug, and files saved seconds before can be lost.

**macOS VM without network?** In NAT mode a macOS VM gets its address from the Mac's own DHCP server (`bootpd`). VPN apps that filter local traffic, such as NordVPN (with the VPN on or **Invisibility on LAN** on), can block it: the VM then picks a `169.254.x.x` address and has no internet, and its card shows **no network** after 3 minutes. Allow local network traffic in the VPN app or pause it; the VM asks again within a few minutes. Linux and Windows VMs on QEMU aren't affected, because QEMU hands out their addresses itself; Linux VMs with Rosetta are (see above). An address but no IPv4 internet has another cause, IPv4 forwarding switched off on the Mac: see **Linux VM with Rosetta without network?** below.

**x86 apps in Linux VMs (Rosetta).** On an Apple Silicon Mac with [Tart](https://tart.run) and Rosetta (`softwareupdate --install-rosetta`), **Quick create** offers **x86 apps (Rosetta)**. The VM is an ordinary ARM64 Ubuntu, but it runs on Apple's Virtualization.framework instead of QEMU, with Apple's Rosetta shared into it: cloud-init mounts it at `/media/rosetta` and registers it for x86_64 programs, so `./some-x86-binary` and `docker run --platform linux/amd64 …` just work. On this Mac mini, x86_64 programs ran about 1.4 to 1.6 times slower than native ARM ones (sha256, gzip), and much faster than a fully emulated x86_64 VM. What these VMs don't have: port forwards (SSH to the VM's own address from the Mac, shown on its page), shared folders, extra disks or network cards, USB, file copy, sound and live snapshots. **Stop** asks Linux to shut down, so it saves its files first; **Force stop** pulls the plug. The console shows the VM's text console (`tty1`); its login screen shows the VM's IP address.

**Linux VM with Rosetta without network?** It gets its address from the Mac's DHCP server, like a macOS VM, so the VPN problem below applies to it too: its card shows **no network** after 3 minutes. It can also have an address but no internet over IPv4 (IPv6 may still work, so some sites open and others don't). In our test the Mac had IPv4 forwarding switched off, which NAT needs: check with `sysctl net.inet.ip.forwarding` (`0` is off). `sudo sysctl -w net.inet.ip.forwarding=1` switches it on until the Mac restarts; that gave a new macOS VM its IPv4 internet back in our test. Or pick **Bridged** under **Network** when you create it (or later, while it's shut down) and it gets its address from your router instead. StackMini shows it once it finds the VM on the network or your router knows it by name; otherwise it's on the console's login screen.

**Snapshots of macOS VMs** are APFS copy-on-write clones in Tart's storage (`~/.tart/vms/vmm-<id>.snap.<name>`): instant, and they take no space until the VM changes. Take, restore and delete them while the VM is shut down. Restoring keeps the VM's MAC address, so it gets the same IP.

**Snapshots** are stored inside each qcow2 disk, with the UEFI variables saved next to them. A disk added after a snapshot keeps its contents when you restore it.
- Taken while the VM is **shut down**, a snapshot holds the disks. Restore it while the VM is shut down.
- Taken while the VM **runs** (QEMU VMs), it's a **live snapshot** that also holds the VM's memory, marked *with memory*. Restoring it on a running VM jumps back to that moment; restoring it on a shut-down VM starts the VM from that moment. After a QEMU update, or when the USB devices, a shared folder or the Windows drivers disc changed, shut the VM down first: it then starts with what it had in the snapshot. Live snapshots need the same limits as Suspend: QEMU 10.1+ with the shared clipboard on, no mounted shared folder. With other processors, memory, disks, network cards or firmware than it had then, the memory can't be loaded: StackMini says what to change back, and a VM that is running stays on. With some rarer changes, such as the kind of display, it only finds out by trying: the disks are put back as they were just before, and a VM that was running is turned off. Memory that another version of QEMU saved can fail as well, on ARM above all. For a VM that is off, StackMini then offers to put back only the disks of the snapshot, for a fresh start like after a power cut. On a Mac, the next restart after a live snapshot turns the VM off and on again, because QEMU can't restart it there.
- Snapshots can be deleted while the VM runs.

**Storage locations** (**Settings → Storage locations**)
- Every folder field (storage locations, backup folder, a VM's folder, shared folders, the sandbox's project folder, **Move…**) has a **Browse** button that opens a folder picker for the Mac's disks and drives, with **New folder**. You can still type or paste a path.
- **Default folder for new machines:** new, cloned, imported, deployed and restored VMs go here, for example `/Volumes/External/VMs`. Each VM gets its own subfolder (`<name>-<id>`). Existing VMs stay where they are.
- **Image library folder:** where ISO downloads, uploads and exported appliances go. When you change it, the files already in the library can move along (tick the box).
- **One VM somewhere else:** open **Storage location** when creating a VM (or the field in Quick create, Clone, Deploy and Import), and type a folder.
- **Move a VM:** on its page, **Storage & export → Move…** (shut it down first). Leave the folder empty to move it back to the default. Linked clones keep working when either they or their template move.
- How it works: StackMini keeps an entry for every VM in `<data>/vms/<id>`. For VMs stored elsewhere it's a link to their real folder, so if a drive isn't connected the VM shows *not available* until it is. Don't rename VM folders by hand.
- On a Mac, the runner may need permission for external drives or protected folders: System Settings → Privacy & Security → Files and Folders (or Full Disk Access) for `node`.
- macOS guests are stored by Tart in `~/.tart` and don't use these folders.

**Appliances (.ova)**
- **Import:** put the `.ova` in the image library (upload it or download it from a URL), then **Import appliance…** on the Machines page, or **Import…** next to it in the library. StackMini reads the name, OS, CPUs, memory, firmware and disks, and converts the disks to qcow2 straight out of the `.ova`. Windows VMs get NVMe and Intel e1000e so they boot without VirtIO drivers. Windows 7, XP, 98 and the like get the older PC they know, when the file names the version.
- Most `.ova` files from VirtualBox and VMware on Intel PCs are x86-64 VMs, which an Apple Silicon Mac can only emulate (slowly). VMware Fusion on Apple Silicon exports ARM64 VMs, which run natively.
- **Export:** on the VM's page, **Storage & export → Export…** (shut it down first). The `.ova` (OVF 1.0 with streamOptimized VMDK disks) lands in the image library, where you can download it with its download button. In VirtualBox, turn on **Enable EFI** under System after importing a VM that used UEFI.

**Encryption** (QEMU VMs, **Storage & export → Encrypt…**)
- Every disk is encrypted with LUKS (AES-256-XTS) and the TPM's state with AES-256, using a password you choose (at least 8 characters). **If you forget the password, the VM can't be recovered.** Delete the VM's snapshots first, and shut it down. Encrypting rewrites the disks, so a big VM takes a while.
- The password is never stored on disk. When you start a locked VM, StackMini asks for it; the VM then stays **unlocked** until you press **Lock** or the runner restarts (a running VM keeps running when locked). Autostart can't start a locked VM.
- Snapshots (taken while shut down), backups, full clones, extra disks, resizing and compacting all work while it's unlocked, and backups and clones stay encrypted with the same password. Exported `.ova` files are **not** encrypted.
- Encrypted VMs can't be suspended, take live snapshots, be templates, or have linked clones, because the memory or the template's disk would be readable without the password. **Change password…** and **Remove encryption…** are on the same card. The UEFI variables (boot entries) aren't encrypted. macOS VMs can't be encrypted this way; use FileVault inside them.

**More than one network card:** under **Advanced hardware → + Add network card** (up to 3 more, so 4 in all). Each card has its own mode (NAT, Bridged or Internal network), model and MAC address. On a Mac, only one card per VM can be bridged. With two NAT cards, the first is on 10.0.2.x, where the Mac is 10.0.2.2, and the second on 10.0.3.x.

Windows and desktop Linux set up an added card by themselves. Ubuntu from Quick create only uses its first one until you tell it about the others. `ip -br link` shows the new card's name, for example `enp0s7`; put it in a file and apply that:

```bash
sudo tee /etc/netplan/60-more-cards.yaml > /dev/null <<'END'
network:
  version: 2
  ethernets:
    enp0s7:
      dhcp4: true      # an internal network has no DHCP: write addresses: [10.10.0.1/24] instead
      optional: true
END
sudo chmod 600 /etc/netplan/60-more-cards.yaml && sudo netplan apply
```

**Screen size:** the console's size menu (⋯ bar) can make the VM follow the window (**VM follows the window**, or the **sharp (HiDPI)** version that uses your screen's real pixels), keep a fixed size (1280 × 800 to 2560 × 1440), or keep the VM's own size. This works for QEMU VMs with the VirtIO GPU display, which Linux VMs use; a Linux text console can't grow past the size it booted with. Quick Create VMs start with **Keep the VM's size**, because a Linux text console keeps its number of lines, so a smaller screen would hide the last ones; pick another size any time and the browser remembers it. **Screen size at start** (VM settings, VM shut down) sets the size a VM boots with, and for macOS VMs it has a **Retina** option. Windows on ARM keeps its default display (ramfb), whose size is set in the VM firmware: turn on **Boot menu at start**, press Esc as the VM starts, then **Device Manager › OVMF Platform Configuration › Change Preferred Resolution** (up to 1024 × 768). Windows 11 on ARM (build 26300) didn't boot past the firmware screen with the VirtIO GPU display, so don't switch a Windows VM to it.

**Multiple monitors:** set **Monitors** (Advanced hardware) to 2-4. This needs the VirtIO GPU display. Each extra monitor opens in its own console window from the monitor buttons on the console. The guest needs a VirtIO GPU driver (built into Linux; for Windows, the VirtIO drivers ISO); then arrange the monitors in the guest's display settings.

**CPU limit and priority** (Advanced hardware, QEMU VMs): **CPU limit** caps how much of each CPU the VM may use (90% to 10%), like VirtualBox's execution cap; it changes right away, even while the VM runs. **Low** priority lets your Mac's own apps go first when both want the CPU (normal priority comes back at the next start).

**Networking modes:** NAT (default), Bridged, **Internal network** (VMs with the same network name reach each other and nothing else; there's no DHCP, so give them fixed addresses such as `10.10.0.1/24` and `10.10.0.2/24`), and **Not connected**. A VM on NAT reaches the internet but not the Mac's own services at `10.0.2.2`, unless you tick **Let it reach this Mac** under **Advanced hardware** (Mac only: on Linux the runner doesn't block it). A VM can still reach other devices on your home network, and the Mac's name lookups (port 53). A UDP port forward works from other devices, but from the Mac itself only with the tick. While a QEMU VM runs, **Unplug cable** on its page disconnects its network the way pulling the cable would, and **Plug in cable** connects it again.

**Share links** (a machine's page → **Share links → Share…**): make a link that lets someone use that one machine's screen in their browser without your login, until it ends.
- Pick how long it works (30 minutes, 1 hour, 4 hours, 1 day or a custom number of minutes up to 30 days), what the person can do (**View only**, **Use the console**, or also **start, shut down and restart**), an optional maximum number of opens (each new browser counts; a reload doesn't) and a label. The link and a QR code are shown once; StackMini keeps only a hash of it.
- **To type it on another device,** use the short address above the link, such as `192.168.1.20:8080/s/k7mp-4xqd`. Capitals and the dash don't matter, and no letters look alike. It opens the same link, with the same limits, and works until the link ends. StackMini answers only a few codes a minute, so they can't be guessed.
- The person gets the same console you do, limited by the link: the on-screen keyboard and key row on phones, mouse/touch modes and pinch zoom, Ctrl+Alt+Del, Type clipboard, the shared clipboard, sound, screenshots and recording, fit and fullscreen, and the power buttons if allowed. **Allow file transfer** (off by default, not for view-only links) adds the Files panel and drag-and-drop. They never get USB, settings, snapshots, backups, other machines or the API. View-only links get the picture, zoom and fullscreen only: keyboard, mouse and clipboard are dropped on the server, not just hidden in the page, and the VM's clipboard isn't sent to them. Every request checks the link again, and when it ends or you press **Revoke** (on the machine's page, or **Revoke all** in **Settings → Share links**) an open screen is disconnected at once.
- A locked encrypted machine shows as locked; the link never asks for its password. Creating, opening, revoking and expiry, and start/stop from a link, go to `audit.log`, without the link itself.
- The link works only where StackMini can be reached: on your network, or from outside through HTTPS or Tailscale (see Security). Send it privately: anyone who has it can use the machine until it ends.

![A share link opened in a browser that isn't signed in: the console with the power buttons the link allows and the time left](docs/screenshots/share-link.png)

**Deleting machines:** **Delete machine…** moves a VM to **Settings → Recently deleted** for 7 days. Its folder is only renamed into a `.trash` folder (in the data folder, or next to the VM on another drive), so deleting is instant and **Restore** puts it back exactly as it was. After 7 days the runner erases it. Tick **Delete permanently** in the dialog, or use **Delete permanently** / **Empty Recently deleted** in Settings, to erase right away. macOS (Tart) VMs are always deleted permanently. Every delete, restore, snapshot rollback or delete, extra-disk removal and backup delete is written to `audit.log` in the data folder (one JSON line each: time, action, VM, and whether it came from the web page or which API token, from which IP).

![Settings → Recently deleted: a deleted machine with Restore and Delete permanently](docs/screenshots/recently-deleted.png)

**Compact disks:** run `sudo fstrim -av` (Linux) or Optimize Drives (Windows) in the VM, shut it down, then **Storage & export → Compact**. Disks with snapshots are skipped, because rewriting them would drop the snapshots.

**Console extras:** the camera button saves a screenshot and **Record** records the screen (with sound when it's on) to a video file in your browser's downloads. **Boot menu at start** (Advanced hardware) shows the firmware's boot menu for 5 seconds; press Esc or F12 in the console.

**Pause, resume and suspend** (QEMU VMs)
- **Pause** freezes the VM in memory; **Resume** carries on. The Mac keeps the VM's memory in use while it's paused.
- **Suspend** (on the VM's page) saves the VM's memory to `suspend-state.bin` in its folder and stops it. **Resume** (the Start button) loads it, and the guest carries on where it was. Autostart resumes suspended VMs too. **Discard saved state** throws it away and the next start boots fresh, like after a power cut.
- A VM's clock stands still while it's paused or suspended, in a live snapshot, and while the Mac sleeps. StackMini sets it right when the VM goes on (needs the guest agent). A date you chose yourself in the VM stays.
- While a VM is suspended, its hardware, discs and disks can't change, because QEMU can only load the state into the same hardware. Its name, notes and tags can, its forwarded ports too, and a disc can be ejected (a VM whose ISO was deleted can't go on before that). Updating QEMU is fine too: the state is loaded with the machine version it was saved from.
- Suspend needs QEMU 10.1 or newer when the shared clipboard is on (Homebrew's QEMU is newer). A VM with an NVMe disk, which is what Windows gets, needs QEMU 11.1 or newer, also for a live snapshot. A USB network card can't be saved at all. It isn't available while a shared folder is mounted in the guest; the error says which. macOS VMs can't be paused or suspended.
- A VM with USB sound (Windows on ARM) loses its sound card for a moment while it's suspended or a live snapshot is taken or loaded, because QEMU can't save it. A USB device you attached while the VM ran is unplugged for that moment as well. A sound that is playing can stop; play it again.

**Schedule** (a VM's page, off by default): start the VM at one time and stop it at another, on the days you pick. Use either time or both.
- **Suspend** saves the VM's memory and stops it; the next start carries on where it was. It has the limits listed above, and encrypted VMs can't be suspended: pick **Shut down** for those and for macOS VMs.
- **Shut down** only asks the system in the VM. A VM that ignores it keeps running; nothing is ever forced off. macOS waits for a click in its console.
- A VM is left running while it's being backed up. If that lasts more than about 10 minutes, the stop is skipped that day.
- If the Mac was asleep or off at the time, or StackMini wasn't running, a start or stop up to 10 minutes late still happens. After that it's skipped until the next time.
- A start also resumes a VM that is paused.
- A locked encrypted VM can't start by itself: unlock it first. The card shows what the last run did, and the Machines page shows a tag when it failed.
- Times use the time zone in `.env` (`TZ`), like backups. A clone, a restored VM and a template have no schedule.
- API: `PATCH /api/vms/:id` with `{"power": {"start": "08:00", "stop": "23:00", "how": "suspend", "days": [1,2,3,4,5]}}` (0 is Sunday), or `{"power": null}` to turn it off.

<img src="docs/screenshots/automation.png" alt="A machine's Schedule card with a timer, set times and suspend when idle, and its Health check card" width="420">

**Timer** (the Schedule card on a VM's page, or **⋯** on its card, on a phone or a narrow window): suspend, shut down or start the VM once, after the time you pick. It works like the schedule: nothing is forced off, and a timer that ended while the Mac was asleep is skipped after 10 minutes. API: `PUT /api/vms/:id/timer` with `action` (`start`, `suspend`, `shutdown`, or `null` to cancel) and `minutes`.

**Automatic snapshots** (the Snapshots card, off by default): one every day or week at the time you pick, keeping the last 1 to 30. Only automatic ones are deleted, and only after a new one was taken. A VM that's on stops while its memory is saved, so pick a quiet time. A time missed by more than an hour is skipped, and so is a VM that is suspended or was off since the last one. They're on the same drive as the VM: keep backups too.

**Activity** (a card on a VM's page and on the **Host** page): starts, stops, backups, snapshots, deletions, share links and sign-ins, newest first. It's read from `audit.log` in the data folder.

**Health check** (a card on a VM's page, off by default): StackMini asks the VM once a minute, through its guest agent or a web page in it (`http://`, any answer below 500 counts). When it has answered before and then stays silent for the time you pick, you get an alert.
- **Restart it:** optional, and like the reset button: what isn't saved in the VM is lost. It's done once, and not again until the VM has answered. For Windows the wait is at least 1 hour, because an update can keep it busy.
- On the default network, a web page needs a port forward to its port. Time off, paused, being backed up or asleep doesn't count.
- API: `GET` and `PUT /api/vms/:id/health` with `{"health": {"kind": "web", "port": 80, "path": "/", "minutes": 10, "action": "alert"}}`, or `{"health": null}`.

**Power cut** (the **Host** page, off by default): when the Mac runs on its battery or a UPS (connected by USB) for some minutes, or little charge is left, StackMini suspends the VMs that are on. One that can't be suspended is asked to shut down. When the power has been back for 2 minutes they start again, except VMs you started or stopped yourself in between. On a MacBook it also happens whenever you unplug it.

**Metrics:** `GET /api/metrics` gives Prometheus text and `GET /api/metrics?format=json` the same as JSON, with an API token. For Prometheus:

```yaml
scrape_configs:
  - job_name: stackmini
    metrics_path: /api/metrics
    authorization: { credentials: vmm_YOUR_TOKEN }
    static_configs: [{ targets: ["mac-mini.local:8080"] }]
```

For Home Assistant:

```yaml
sensor:
  - platform: rest
    name: Mac CPU
    resource: http://mac-mini.local:8080/api/metrics?format=json
    headers: { Authorization: "Bearer vmm_YOUR_TOKEN" }
    value_template: "{{ value_json.host.cpu_percent }}"
    unit_of_measurement: "%"
```

**Discs and extra disks** (QEMU VMs): use the VM page's **Drives & disks** card. An added disk, or sound switched on, leaves the VM's network cards in their places, so an installed Linux or Windows keeps its network settings.
- Every QEMU VM has two CD drives. Discs change immediately on a running VM and are remembered for the next start. VMs started before 3.7.0 need one restart before discs can change while running.
- Extra disks are added and removed while the VM is shut down, and use the same controller as the boot disk (`/dev/vdb`… or `nvme1n1`… in Linux). They're new and unformatted: partition and format them in the guest. **Remove** deletes the disk's contents permanently.

**Tags and search:** add tags under **Settings** on the VM's page. On the Machines page, click a tag to show only VMs with it (several tags narrow it down), or type in the search box to match names, notes, tags, OS, IP addresses and status.

**Quick switcher:** press **⌘K** (Ctrl+K on Windows and Linux) on any page, or click **Find…** in the side bar.
- Type part of a name, tag, OS or IP address. Enter opens the console of a running VM, or the page of one that's off. The arrow keys pick another row, and Esc closes it.
- Add an action after the name: `dev start`, `win remote`, `lab suspend`, `lab shut`. Only what the VM can do now is listed, and **Force off** never is.
- The VMs you used last in this browser come first. The shortcut doesn't work inside the console, where keys go to the VM.

**Sleep:** StackMini keeps the Mac awake while a VM runs, with macOS's own `caffeinate`. The screen can still turn off. It has no effect on battery, or on a MacBook whose lid you close. Turn it off on the **Host** page. When no VM is on the Mac can sleep, and a scheduled start is skipped if the Mac is asleep at that time.

**Start again after a crash:** tick **Start again by itself if it crashes** in a VM's settings. It's for a VM whose QEMU process died: StackMini notices within about 2 minutes and starts it, at most 3 times in an hour. It doesn't see a system that hangs inside a VM that is still on. A VM that was shut down (also from inside), suspended or forced off stays off, and an encrypted VM must still be unlocked. macOS VMs don't have it.

**Groups:** give machines a tag on their page, then click the tag on the Machines page. The bar that appears starts, suspends or shuts down every machine shown, one after another. Nothing is forced off, and encrypted machines are left out of Suspend. It goes on when you close the page or your phone locks. API: `POST /api/groups` with `action` (`start`, `suspend` or `stop`) and `ids`, then `GET /api/groups/latest`.

**Start order:** a number and a wait in a machine's settings. When several start together (with the Mac, as a tag, or after a power cut), 1 goes first, those without a number go last, and the wait counts before the next number starts. A tag's machines shut down the other way round, each after the one before is off or 2 minutes have passed.

**Suspend when idle:** under **Schedule** on a machine's page. Idle means that for all of the hours you choose it used under 5% of its CPUs, had next to no network traffic (known only with the guest agent) and had no console open. Hours that StackMini didn't see, because the Mac slept, don't count. Not for macOS and encrypted machines, which can't be suspended.

**Linux updates:** **Look for updates** on a machine's page asks apt or dnf what is waiting, and **Install** takes a snapshot and installs it. It uses the guest agent, and runs apart from it, so an update of the agent itself is fine. Changed settings files are kept. Nothing is restarted: the page says when a restart is needed. Not with an API token. Fedora and RHEL switch commands off in their guest agent, so it doesn't work there until you allow `guest-exec`.

<img src="docs/screenshots/updates.png" alt="The Updates card: 51 updates waiting, 36 for security, with a snapshot first" width="420">

**Run a command on several machines:** click **Run a command…** on the Machines page.

- It runs through the guest agent with full rights: as root in `sh` on Linux, as SYSTEM in PowerShell on Windows. It can't answer questions, so use options such as `apt-get -y`.
- On Linux with systemd it runs apart from the guest agent, so a command that updates the agent, such as `apt-get -y upgrade`, isn't cut off.
- StackMini waits up to 10 minutes and runs it on 4 machines at a time. It keeps the last 5 results in memory, with the last 64 KB of output each.
- The audit log says when a command ran on which machine, not the command itself, because it can hold a password.
- Isolated machines, templates and macOS machines are refused, and so are API tokens. Fedora and RHEL switch commands off in their guest agent.
- **Save this command…** keeps one to use again. It's stored as plain text, so leave passwords out of it.

**Usage history:** on a VM's page and on the **Host** page. StackMini measures once a minute and keeps averages for 7 days: of 5 minutes for the last day, of 30 minutes before that. CPU is a share of the VM's own CPUs. RAM is what the VM's system reports through the guest agent; without the agent it's the Mac's figure, which can read high. For macOS VMs only the disk is measured. API: `GET /api/history/VM_ID?range=day` (or `week`), and `/api/history/host`. Network traffic and the space on the drives inside a VM come from its guest agent; without one they aren't shown.

**Alerts:** turn them on in **Settings → Alerts**.
- **On your phone:** install the free [ntfy](https://ntfy.sh) app and subscribe to the topic StackMini made up for you (the last part of the address). Save, then **Send a test**. No account is needed.
- **Privacy:** alerts, with the names of your VMs and the error, pass through ntfy.sh, a public service. Anyone who knows the topic can read them, so keep it to yourself, or enter the address of your own ntfy server.
- **Webhook:** StackMini posts JSON with `app`, `event` (`crash`, `failed`, `disk`, `space`, `health`, `power`, `runner` or `test`), `title`, `message`, `vm` and `at`.
- **When:** a VM's QEMU dies (not a normal shutdown, from StackMini or from inside), a scheduled backup, start or stop fails, a drive with machines or images has less than 20 GB left, or the runner doesn't answer for about 2 minutes. Each is told once. If the internet is down, StackMini keeps trying for an hour.
- **Quiet hours** (off by default): no messages between two times, such as 22:00 and 07:00. They are held, also when StackMini restarts, and sent when the quiet hours end, oldest first. The card in Settings says how many are waiting. Only the newest 20 are kept. **Send a test** always goes out at once. Turning alerts off, or changing the address, throws away what is held.
- **Not covered:** macOS and Rosetta VMs that crash, a guest that hangs while its VM keeps running (unless its **Health check** is on), and the Mac itself being off or asleep.
- **API:** `GET` and `PUT /api/alerts` (`on`, `kind`, `url`, `events`, `quiet`), `POST /api/alerts/test`. `quiet` is `null` or `{"from": "22:00", "to": "07:00"}`; leave it out of a `PUT` to keep what is saved. `waiting` is the number of alerts not sent yet, and `quietNow` says if they are held for quiet hours.

**Clipboard, files and shared folders**

| | Linux VM | Windows VM | macOS VM (Tart) |
|---|---|---|---|
| Shared clipboard (text) | Yes, with `spice-vdagent` (desktop session) | Yes, with the [virtio-win guest tools](https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/latest-virtio/virtio-win-guest-tools.exe) | No |
| Drag and drop or paste files in, browse and download | Yes, with `qemu-guest-agent` (Quick Create installs it) | Yes, with the virtio-win guest tools | No (use a shared folder) |
| Shared folders | Yes: 9p, mounted at `/mnt/<name>` | No driver; use the Mac's File Sharing (SMB) at `\\10.0.2.2\Folder`, with **Let it reach this Mac** on | Yes: `/Volumes/My Shared Files/<name>` |

- **Clipboard:** the console's clipboard panel shows what was copied in the VM, and the console's ⌘V or Ctrl+V pastes your clipboard into the VM. The clipboard is text only. Without guest tools, switch the panel to **Paste by typing**. Over plain `http://` the browser won't let a page write to your clipboard on its own, so click **Copy to this computer**. On `localhost` or HTTPS it's automatic.
- **Files:** dropped files go to the VM user's Downloads folder (or home on servers), or to the folder open in the files panel. Existing files are never overwritten: a copy becomes `name (1).ext`. Copies go through the guest agent in 1 MB pieces, which is much slower than a shared folder, so use a shared folder for large files. Fedora and AlmaLinux block the agent's file commands by default, so use a shared folder there.
- **Shared folders:** add or remove them on the VM's page. A running Linux VM (QEMU) changes them on the spot: StackMini unmounts its shared folders through the guest agent, saves the VM's memory, starts QEMU again with the new folders, loads the memory and mounts them again (new ones at `/mnt/<name>`). The VM pauses for about 8 seconds and its programs carry on. If a program in the VM has a shared folder open (a terminal inside it counts), StackMini refuses and says which folder. A removed folder's device stays in the VM, pointing at an empty read-only folder, until the VM restarts. Windows, macOS/Rosetta (Tart: shares are set when the VM starts), and encrypted VMs need the VM shut down. The live change needs the guest agent and a VM started by this version of StackMini. StackMini refuses `/` and any folder that contains its own data folder, because a VM could otherwise reach other VMs' disks. Files a Linux VM creates appear on the Mac owned by your user. With the Linux Docker runner, the folder must also be mounted into the runner container.

**USB passthrough**
- On the VM's page, the **USB devices** card lists what's plugged into the host. **Attach now** hands a device to the running VM; **At every start** attaches it each time the VM boots, whenever it's plugged in. The console's **USB** button does the same live. Saved devices can be changed while the VM runs.
- While a VM has a device, the host can't use it. Detach it (or shut the VM down) to get it back.
- **On a Mac:** devices macOS is using can't be handed to a running VM: keyboards, mice, built-in devices, and USB drives. **Ejecting a drive isn't enough:** macOS keeps its driver on it. To use a drive's files in a VM, share its folder or copy them over. Devices macOS has no driver for work: Arduino-style boards, serial adapters, SDRs, smart-card readers, dongles and the Xbox Wireless Adapter. The others are marked **used by macOS** in the list, and attaching one says so.
- QEMU VMs only; macOS guests (Tart) don't support USB passthrough.

**Game controllers (Mac)**
- **Xbox Wireless Adapter** (the USB dongle sold for Windows PCs): macOS has no driver for it, so it attaches like any other device and Windows has the driver built in. This is the simplest option and needs no extra setup. Pair the controller with the adapter inside Windows.
- **Wired controllers** (Xbox, PlayStation, Switch Pro) can't be given to a VM, because macOS uses them itself.
- Bluetooth controllers can't be passed through: Bluetooth devices aren't USB devices.
- **USB capture is gone.** Older versions could take such devices from macOS with a helper that ran as root. If you turned it on, remove the helper and its rule with `./runner/scripts/enable-usb-capture-macos.sh --remove`. The **Host** page says when it's still installed.

**Sound**
- New Windows VMs have sound on. For any other VM, set **Advanced hardware → Sound → On (auto)** while it's stopped. Auto picks Intel HD Audio, except for Windows on ARM, which gets USB audio, because Windows has built-in drivers for both.
- In the console, click **Sound off** to turn it on (browsers only allow audio after a click). Expect about 0.1 s of delay. This browser remembers it: open a console again and sound starts with your first tap or click (**Tap for sound**). It also comes back after you looked at another app, and on an iPhone it plays in silent mode too.
- How it works: QEMU's VNC server captures the VM's audio, the runner pulls it over a separate audio-only VNC connection (`runner/src/audio.js`), and the console plays it with the Web Audio API. macOS guests (Tart) have no sound in the console.

**Gaming:** there is no 3D acceleration. Sound and the sharp console make 2D, turn-based and older games playable in any VM. For demanding 3D games, CrossOver, Parallels or VMware Fusion on the Mac are still the more polished options.

**Bridged networking (own IP on your LAN)**
- On a Mac, run this once. It installs [socket_vmnet](https://github.com/lima-vm/socket_vmnet), the small root helper Lima and Colima use, so QEMU itself never runs as root:
  ```bash
  ./runner/scripts/enable-bridged-macos.sh        # detects en0/en1; or pass the interface
  ```
  The service waits until the Mac is connected and starts again by itself when macOS doesn't answer it, for example after a restart. Run the script again when the Mac moves from Wi-Fi to a cable or back, because it bridges to one connection. Then pick **Network → Bridged** on any VM. macOS guests (Tart) can bridge without the helper.
- The VM's IP appears on its card once it has one. Detection uses the QEMU guest agent when the guest runs it (Quick Create VMs do), and otherwise the host's ARP table. Bridging works over Ethernet. Many Wi-Fi access points reject bridged traffic, so use a cable for the Mac mini.

**Backups**
- Set the backup folder under **Settings, Backups & API**. Use an external drive (`/Volumes/Backup/VMs`) or a mounted network share. The default is `~/VMManager/backups`, on the same disk, which won't protect you if that disk dies. There a backup stops when less than 2 GB is left, because a full drive freezes your VMs. Clones, exports and imports do the same.
- On a VM's page, choose **daily** or **weekly**, the time, and how many backups to keep, or click **Back up now**. A backup missed because the Mac was off or asleep is made as soon as StackMini runs again.
- Running QEMU VMs are copied live (QEMU `blockdev-backup`), so you get a point-in-time copy of all its disks without stopping the VM. The copy is like the disk after a power cut. On Linux with the guest agent, StackMini first has the VM write its unsaved files to disk, so files saved just before the backup are in it. Stopped VMs and macOS guests are copied offline (`tart export`), so shut a macOS VM down before its backup runs (otherwise that backup fails with a clear message).
- Each backup is a self-contained folder (disk, UEFI vars, TPM state, `vm.json`). **Restore as new VM** never overwrites the original. The new VM has its own network address. One made from a cloud image (Quick create) finds its network again at its first start, and keeps its name, users and SSH host keys.
- Schedules use the time zone in `.env` (`TZ`), which `setup.sh` fills in from your Mac.

**Templates**
- Set a VM up once (updates, packages, your dotfiles), shut it down, and click **Make template…**. Its disk becomes read-only.
- Click **Deploy** to create a VM from it. A **linked clone** is instant and only stores its changes. A **full copy** is fully independent. Linux templates made with Quick Create get a fresh hostname, SSH host keys and user on each deploy (cloud-init). For Windows, run `sysprep /generalize /oobe /shutdown` before converting.

**AI test sandbox**

AI coding assistants often write code that looks right but isn't. The sandbox lets you, or the assistant itself, run the tests on that code without running it on your Mac.

![The Sandbox page: a new run, the fake internet helper ready to use, two passed runs and a failed one with its log open](docs/screenshots/sandbox.png)

- **Set up once:** Quick Create a Linux VM (Ubuntu or Debian), install what your projects need (`python3`, `nodejs`, `git`, compilers…) and the `qemu-guest-agent` package, shut it down and click **Make template…**. Any Linux QEMU template can be a sandbox template.
- **Run:** on the **Sandbox** page, pick the project folder on the Mac (or a Git URL), the command (`npm test`, `pytest`, `cargo test`, `make check`…) and click **Run**. **Network** starts on **None**; pick **Internet** if the command downloads something, and for a Git URL, which is cloned inside the VM. Each run gets a fresh linked clone of the template, then the log streams live and the run ends as **passed** or **failed** with the exit code. The VM is deleted afterwards.
- **What's protected:** the code runs inside the VM, on a copy of your project. `rm -rf`, installed packages, background processes and runaway loops stay in the VM. The sandbox gets no shared folders, clipboard, USB or sound, and nothing is copied back. It never reaches the Mac or your home network. A time limit stops hung tests.
- **A run with internet** gets web pages and downloads only (ports 80 and 443), through a small proxy in StackMini's runner that refuses every private address, and your home's own IPv6 addresses. What it refused is in the run's log. The code can still send out what's in the project, so pick **Internet** only for code you know. npm, pip, git, curl, cargo and apt find the proxy by themselves; a program that doesn't look at `https_proxy`, such as Gradle, Maven, or Node before version 24, has no internet unless you set it up.
- **What's copied:** the folder, minus `node_modules`, virtual environments, caches and `target` folders (the command reinstalls them inside the VM). The folder must be on the Mac where the runner runs; from another computer use a Git URL.
- **Keep the VM** when a run fails (or always) to log in and investigate. It appears on the Machines page tagged `sandbox`. It is **isolated** (below), so it has no network when you start it again.
- **Clean up:** **Delete all…** above the runs deletes every finished one with its log. Runs that are still going and VMs you kept stay. The file checks have the same button.
- **From your AI tool:** `scripts/vmm-sandbox.mjs` runs the current folder in the sandbox, streams the output and exits with the test's exit code (124 on timeout, 125 if the sandbox itself failed), so any tool that runs a test command can use it. Create a token under **Settings & API**, then:

```bash
export VMM_URL=http://localhost:8080 VMM_TOKEN=vmm_xxx
node ~/vm-manager/scripts/vmm-sandbox.mjs -- npm test
node ~/vm-manager/scripts/vmm-sandbox.mjs --internet --timeout 600 -- "npm ci && npm test"
```

  Runs have no internet unless you add `--internet`. Commands that download packages, and `--git`, need it.

  For example with Aider, which runs the tests after every change and asks the model to fix failures:

```bash
aider --auto-test --test-cmd "node ~/vm-manager/scripts/vmm-sandbox.mjs --quiet -- pytest -q"
```

- **Limits:** Linux templates only. Up to 2 runs at once (`VMM_SANDBOX_PARALLEL` for the runner). Projects up to 2 GB. A sandbox is a VM, not a security boundary against a determined attacker who can break out of QEMU, but it keeps ordinary mistakes off your Mac.

**Isolated VMs**

An isolated VM is for running files you don't trust. It can't reach the Mac, your home network or the internet, and it shares nothing with the Mac.

- **Network:** "No network", or an internal network that only reaches other VMs on the same network name. NAT and bridged are refused: NAT reaches the Mac and the internet, and a bridged VM sits on your home network next to your other devices.
- **Nothing shared:** no shared folders, USB devices, shared clipboard, sound, port forwards or Remote Desktop. Files can be copied in, but not downloaded out. Use the browser console to see the screen.
- **Enforced twice:** the web app refuses these settings, and the runner locks the VM down again when it starts, checking QEMU's command line, so a changed setting can't loosen it.
- **One way:** turning isolation on switches all of the above off. It can't be turned off again: delete the VM when you're done with it.
- Turn it on with `PATCH /api/vms/:id` and `{"isolated": true}`. File checks and their test templates are isolated by themselves.

**Fake internet**

Some programs only show what they do once they can reach the internet. The fake internet gives isolated VMs something to talk to without any real internet.

- **What it is:** a small Ubuntu helper VM named `fake-internet` on the internal network `fakenet`. It hands out addresses by DHCP, resolves every name to itself and answers web, mail, FTP, IRC and NTP with fake replies ([INetSim](https://www.inetsim.org/)). Connections to any other address are redirected to it, and each one is logged.
- **Set it up once:** on the **Sandbox** page click **Set up fake internet**. That's the only step. The helper needs the internet once to install its tools (a few minutes, plus downloading Ubuntu if StackMini doesn't have it yet), then shuts itself down, moves to the `fakenet` network and is isolated for good. The card shows how far it is. If something doesn't install, it stays on and the card says so after 20 minutes.
- **It turns itself on and off:** a file check with **Fake internet** starts the helper, and it shuts down again about 2 minutes after the last check. It stays on while another running VM uses the `fakenet` network, and when you started it yourself.
- **Use it with another VM:** start `fake-internet`, then set an isolated VM's network to the internal network `fakenet`. The helper is `10.66.0.1`.
- **Logs:** INetSim's in `/var/log/inetsim/` on the helper, and every connection attempt in its kernel log (lines starting `fakenet `). A file check with **Fake internet** puts its own part of them into its report.
- **API:** `GET /api/fake-internet` (state: `none`, `setting-up`, `failed`, `setup-done` when it was turned off halfway, `ready`), `POST /api/fake-internet`, `POST /api/fake-internet/finish`.

**Test templates**

File checks run a file you don't trust in a throwaway, isolated copy of a test template. A test template is a Windows or Linux VM you set up once.

1. **Set it up while it has internet:** install Windows (or Linux), the QEMU guest agent (Windows: `virtio-win-guest-tools` from the VirtIO drivers disc) and whatever the files you'll test need. On Windows keep **Microsoft Defender** on and update it: what it detects counts as a red flag in the report.
2. **Check it while it runs:** on the **Sandbox** page, under **Test templates**, pick the VM and click **Check**. It lists what's ready and what's missing (guest agent, PowerShell, Defender and how old its definitions are, a local account, Fast Startup off, signing in by itself; on Linux `strace`, `file`, `python3`). A missing guest agent or PowerShell, or Fast Startup on, blocks it. Nothing is chosen at first, so a click can't isolate the wrong VM.
3. **Shut it down and click Make test template.** It becomes a template that is isolated for good, so every copy made from it is isolated too. Isolated templates aren't offered for code test runs, which may need the internet.
- **API:** `GET /api/vms/:id/check-readiness` (VM running), `POST /api/vms/:id/check-template` (VM shut down), `GET /api/check-templates`.

**Check a file**

![A finished file check on a Linux template: the harmless test file is marked Suspicious, with what it changed and screenshots](docs/screenshots/file-check.png)

On the **Sandbox** page, under **Check a file**, pick a file, a test template, the network (**Fake internet** once it's set up, otherwise **None**) and how long to watch (5 minutes by default), and click **Check this file**.

- **What happens:** StackMini makes a throwaway, isolated copy of the template, boots it, copies the file into the user's Downloads folder (under its own name in plain letters, or `Setup` when the name would give a test away, keeping a simple extension like `.exe`), opens it as the signed-in user, and takes a screenshot every 15 seconds. When the time is up it deletes the VM. The run keeps the file's name, SHA-256, the screenshots and a log.
- **Starting faster:** starting and preparing Windows takes about a minute. So after a check, StackMini starts the template once more, prepares it and saves it with its memory. The next check with that template and network wakes a throwaway copy of it. The saved one never sees a file you check. It takes about a minute to make, and a check you start meanwhile goes first. It needs up to the template's memory in disk space, plus some for its disk, and is only made when 10 GB stay free. StackMini makes a new one when the template, QEMU or macOS changes, and deletes it when the template changes or goes, or after 30 days without a check. When a copy doesn't wake, the check starts the normal way and its log says why. A Windows template must sign in by itself, and saving one with an NVMe disk (the usual) needs QEMU 11.1 or newer.
- **Your Mac:** the file is stored on the Mac only until it's in the VM, read-only and without its extension, so it can't be opened by a double-click by mistake. The VM has no network to the Mac, your home network or the internet.
- **Windows:** to see a program's windows, set the template to sign in automatically. While the VM runs, choose it under **Test templates**, open **Windows: auto sign-in**, and give a local account and its password. The password is checked first, then stored in the VM's registry (and so in every copy): use an account made only for this VM. It's kept where Windows keeps sign-in secrets (the LSA secret store), not as plain text in the registry. A test template isn't in that list: turn it back into a VM first, and make it a test template again afterwards. It also turns off Windows 11's "only allow Windows Hello sign-in", which otherwise stops a password sign-in. **Turn off** switches it off and removes the stored password. Otherwise the file opens as SYSTEM behind the lock screen, without a visible window; the run says which.
- **Installers and admin prompts:** nobody is there to press **Yes** when Windows asks "Do you want to allow this app to make changes?". So in the check's throwaway copy (never in the template or your other VMs), a program that asks for administrator rights gets them without the question. The template's user must be an administrator; for a standard user Windows wants a password, and the log says so. For an `.exe` or `.msi`, StackMini also presses **I accept** (Alt+A) and Enter every few seconds, which gets through most English installers with their usual choices. An installer that needs a real choice may still wait.
- **The check's page:** starting a check opens it, and **Open live** or **Open** on the Sandbox page brings it back. On the left is the sandbox's screen; beside it (below it on a phone) is what the file does, a few seconds after it does it: **Warnings** with the time each was first seen, **Programs** as a tree of who started what (open one for its path and command), **Network**, **Files** and the **Log**. **+5 min** watches longer (up to an hour in all), **Finish now** goes straight to the report, and **Cancel** stops without one. When it's over, the same page has the report and the screenshots to step through.
- **Using the screen:** click or type in it and the mouse and keyboard are yours for the rest of that check: click through an installer, open a menu, close a message. Until then, StackMini moves the mouse and presses the installer keys itself. Tick **I'll do all the clicking** before you start to keep StackMini's hands off from the first second. The sandbox stays isolated: only the picture, the mouse and the keys pass, and there is no shared clipboard, files, USB or sound. (⌘V or Ctrl+V there types your copied text in, so copy nothing private first.) What you do in it counts in the report too. Don't type real passwords there.
- **Microsoft Defender:** a Windows check waits (up to 3 minutes) for Defender's real-time protection before copying the file in. When the time is up, it scans the file again if it's still there and asks Defender what it found in that copy. "Found nothing" counts only if protection was on; otherwise the run says there's no verdict. A detection shows as a **Red flag** with its name and severity, and in the log. EICAR shows up as `Virus:DOS/EICAR_Test_File`.
- **Looks like a real PC:** many malicious programs do nothing when they notice a virtual machine. So a check's copy (never your other VMs) gets an ordinary PC's maker, model, BIOS and serial numbers, a normal disk serial and network address, and no empty QEMU CD drives. In Windows, StackMini also renames or removes what the guest tools left behind, puts some everyday files in the user's folders and moves the mouse. A program that asks what kind of PC this is, by a command or by reading a few telling registry keys, gets a flag for that. It can't hide everything: QEMU's PCI devices, the disk controller's own model name, the guest agent (the check needs it) and the short time since the PC started still show to a program that looks closely.
- **The report:** the check takes a snapshot of the VM before the file goes in, looks again every few seconds while it runs, and compares. On Windows it also turns on Windows' log of started programs in the copy, so programs that start and end between samples are listed too. It lists new programs, new ways to start automatically (Run keys, Startup folders, scheduled tasks and services on Windows; cron, systemd units, autostart and shell profiles on Linux), network connections, names looked up, and new or changed files where programs drop things. With **Fake internet**, it also reads the helper's log: every address, port and name the VM tried to reach after the file was opened. On Windows, the **Network** tab says which program looked a name up. What Windows' own programs ask for (its connection test, updates, the Store) is listed apart and doesn't change the verdict. The verdict is **Clearly malicious** (Defender found something), **Suspicious** (a program ran from outside the system folders, a new autostart entry, a dropped program file, a new program in Windows' own folders, Defender switched off, a connection or a name lookup), or **No red flags found**. Each flag says why. What ordinary installers do too is listed apart, as **Normal for an installer**, and doesn't change the verdict: getting administrator rights, putting programs in Program Files, making shortcuts to them, and unpacking an installer's own helpers.
- **Try it:** **Try a harmless test file** checks a small script made for the template's system. It copies `ping` (Windows) or `sleep` (Linux) out of the system folders and starts it, adds an autostart entry for it, looks up a made-up name, and on Windows asks what kind of PC this is and tries one connection. The report should say **Suspicious** and list those flags. That's a quick way to see that a new test template works.
- **VirusTotal:** **Ask VirusTotal** on a check looks its SHA-256 up, to see what about 70 other antivirus engines said about the same file. Only the hash is sent, never the file, and only when you click. It needs your own free API key from [virustotal.com](https://www.virustotal.com/) (4 lookups a minute, 500 a day): put `VIRUSTOTAL_API_KEY=...` in `.env`, then pass it to the web app in `docker-compose.yml` (`VIRUSTOTAL_API_KEY: ${VIRUSTOTAL_API_KEY:-}` under `environment:`) and run `docker-compose up -d`. A file VirusTotal has never seen proves nothing either way. Answers are kept for an hour.
- **What it can't tell you:** a check is not proof that a file is safe. Clever programs notice VMs, or wait longer than the check. Treat a quiet result as "no red flags found". Never test real malware you don't need to: [EICAR's test file](https://www.eicar.org/download-anti-malware-testfile/) is the harmless way to see it work.
- **API:** `PUT /api/filechecks?template=ID&name=FILE&durationSec=300&network=none|fakenet` with the file as the body; `GET /api/filechecks`, `GET /api/filechecks/:id`, `…/live` (the report so far), `…/log`, `…/shots/:n`; `POST …/time` (`{ "addSec": 300 }` or `{ "finish": true }`), `…/takeover`, `…/cancel`; `DELETE /api/filechecks/:id`. One check runs at a time; files up to 512 MB.

### On your phone

<img src="docs/screenshots/phone.png" alt="VM cards on a phone, with live CPU, RAM and disk figures and the tab bar at the bottom" width="300"> <img src="docs/screenshots/phone-vm.png" alt="A machine's page on a phone, with buttons that jump to each card" width="300">

- **Add to Home Screen:** in Safari, tap Share → **Add to Home Screen** (on Android, Chrome's menu → **Install app**). StackMini then opens full screen like an app, and you can **pull down** on a page to refresh it.
- **Find a VM:** the magnifier at the top opens the quick switcher from any page.
- **Tab bar:** Machines, Images, Sandbox, Host and Settings sit at the bottom. Rows with lots of buttons keep the main two; the rest are under **⋯ More**.
- **Console:** the top bar keeps Back, the VM's name, the keyboard button (keyboard plus a row of special keys) and the mode button. **⋯** shows the rest (quality, clipboard, files, USB, Ctrl+Alt+Del, screenshot, record).
  - **Mouse mode** (default), like RealVNC Viewer: drag to move the pointer, tap to click, double-tap and drag to drag, two-finger tap to right-click, two-finger drag to scroll, three-finger tap to middle-click.
  - **Touch mode:** tap to click where you touch, hold to right-click, drag to drag, two-finger drag to scroll.
  - **Pinch to zoom** in either mode to read small text. The zoom button (for example **2.5× ✕**) zooms back out.

## Tested guest operating systems

What has really been installed and run on StackMini, on an Apple Silicon Mac mini. Feature-by-feature results are in [TESTING.md](TESTING.md). **When you test a guest OS, update its row here** (or add one), with the date.

| OS and version | Architecture | How it runs | Install | Network | Console and resize | Guest agent | Status | Last tested | Notes |
|---|---|---|---|---|---|---|---|---|---|
| Windows 11 (build 26300) | ARM64 | HVF native | Works: ISO, local account, TPM, Secure Boot | Works: VirtIO (drivers disc during Setup) | Works: console; fixed size, 800×600 to 1024×768 (ramfb) | Works: installed at first sign-in, file copy | Works with notes | 2026-12-21 | The VirtIO GPU display hangs at "Start boot option": keep ramfb. x64 apps run through Windows' own Prism emulation |
| Ubuntu Server 26.04 | ARM64 | HVF native | Works: ISO from the catalog | Works: NAT, port forwards | Works: follows the window (VirtIO GPU) | Works: file copy, shared folders | Works | 2026-12-18 | |
| Ubuntu 26.04 cloud image (Quick create) | ARM64 | HVF native | Works: cloud-init, SSH key | Works: SSH through the forwarded port | Works | Works | Works | 2026-12-19 | Ready in about 40 s |
| Ubuntu 26.04 with Xfce | ARM64 | HVF native | Works: Xfce added to the cloud image | Works | Works: desktop, follows the window | Works | Works | 2026-12-19 | The desktop in the README screenshots |
| Ubuntu Desktop 26.04.1 | ARM64 | HVF native | Works: live installer reached | Works | Works | Not tested | Works with notes | 2026-12-20 | Installer on screen 91 s after start (4 vCPU, 8 GB). Full install not run yet |
| Ubuntu Desktop 26.04.1 | x86-64 | TCG emulated | Limited: live session very slow | Works | Works | Not tested | Slow | 2026-12-20 | Login screen after 7.5 min, no installer after 15 min (4 vCPU, 8 GB). Use the ARM64 ISO |
| Ubuntu 26.04 with Rosetta (Quick create, x86 apps) | ARM64 | Tart (Virtualization.framework) + Rosetta | Works: cloud-init | Works: bridged; NAT gets no address while the Mac's VPN is on | Works: text console | — | Works with notes | 2026-12-19 | x86_64 programs and `linux/amd64` containers 1.4–1.6× the native time |
| macOS 26 | ARM64 | Tart (Virtualization.framework) | Works: fresh install from Apple's restore image | Limited: a VPN's "invisible on LAN" setting blocks DHCP (the app says so) | Works: console, screen picture | — | Works with notes | 2026-12-18 | Snapshots (shut down) and restore work |
| Windows 10 22H2 | x86-64 | TCG emulated | Limited: Setup reached in about 30 s; full install not run | Not tested | Works: Setup on screen | Not tested | Slow | 2026-12-19 | Windows 11 on ARM is much faster on Apple Silicon |
| Windows 7 Professional SP1 (32-bit) | x86 (32-bit) | TCG emulated (older PC: BIOS, IDE, e1000) | Works: full install, product key skipped, about 17 min from boot to desktop | Works: e1000 found during Setup | Works: console, 800×600 | Works: HD Audio (volume icon, no error) | Works (slow) | 2026-12-20 | 2 vCPU, 3 GB. Mouse (USB tablet) worked from the first screen |
| Windows 98 Second Edition (imported VirtualBox disk) | x86 (32-bit) | TCG emulated (older PC: BIOS, IDE, PCnet, VGA, SB16) | Works: imported, new hardware found, desktop; install from CD not tested | Works: PCnet gets an address (internet blocked during the test); after the import the card first had to be removed once in Device Manager | Works: 800×600 | Works: Sound Blaster 16 | Works with notes | 2026-12-22 | Tested on a Linux host with QEMU 11.2, not yet on a Mac. Windows 95 and Me not tested |
| Windows XP Professional SP3 (volume license) | x86 (32-bit) | TCG emulated (older PC: BIOS, IDE, RTL8139, Cirrus, AC97) | Works: about 13 min to the product key; VL media needs a key (James entered his) | Works: RTL8139, internet works | Works: Cirrus | Works: AC97 sound | Works (slow) | 2026-12-20 | Sound and internet checked by James at the desktop |

## REST API

![Settings & API: an API token named ci, alerts and share links](docs/screenshots/api.png)

Create a token under **Settings & API**, then:

```bash
export VMM=http://mac-mini.local:8080 TOKEN=vmm_xxx

# ready-to-SSH Ubuntu with your GitHub keys
KEYS=$(curl -s https://github.com/YOUR_GITHUB_USER.keys | jq -R . | jq -s .)
curl -s -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"image\":\"ubuntu-24.04\",\"name\":\"ci-runner\",\"cloudInit\":{\"username\":\"dev\",\"sshKeys\":$KEYS}}" \
  $VMM/api/vms/quick

curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/vms                       # list + live status
curl -s -X POST -H "Authorization: Bearer $TOKEN" $VMM/api/vms/<id>/start    # stop | kill | reset
curl -s -H "Authorization: Bearer $TOKEN" $VMM/api/stats                     # host + per-VM CPU/RAM
```

<details><summary>All endpoints</summary>

| Method | Path | |
|---|---|---|
| GET / POST | `/api/vms` | List and create (ISO install or `sourceImage` import) |
| POST | `/api/vms/quick` | Cloud image + cloud-init (`image`, `cloudInit{username, sshKeys, password, packages, customUserData}`, and `apps`: a list of app ids for an app server) |
| GET / POST / DELETE | `/api/vms/:id/containers`, `/api/vms/:id/containers/:name`, `/api/vms/:id/containers/:name/log` | Your own containers: list, deploy (`name`, `kind: 'compose'\|'dockerfile'`, `compose` or `dockerfile`, `env`, `port`, `replace`), read the files or the log, remove (`data: true` deletes its data). From a signed-in browser only |
| GET / PATCH / DELETE | `/api/vms/:id` | Read, change settings, delete (to Recently deleted; `?permanent=1` erases it right away) |
| GET / DELETE | `/api/trash` | Recently deleted: list (with sizes), or erase everything in it |
| POST / DELETE | `/api/trash/:key/restore`, `/api/trash/:key` | Restore a deleted VM, or erase it now |
| POST | `/api/vms/:id/{start,stop,kill,reset}` | Power (start also resumes a suspended VM) |
| POST | `/api/vms/:id/{pause,resume,suspend}` | Pause in memory, resume, or suspend to disk |
| DELETE | `/api/vms/:id/suspend` | Discard a suspended VM's saved state |
| PATCH | `/api/vms/:id` with `iso` / `extraIso` | Change or eject (`null`) the disc in CD drive 1 or 2, live if running |
| POST | `/api/vms/:id/disks` | Add a disk (`sizeGB`, optional `source` image from the library) |
| PATCH / DELETE | `/api/vms/:id/disks/:diskId` | Grow (`sizeGB`) or remove an extra disk |
| PATCH | `/api/vms/:id` with `tags`, `notes` | Up to 12 tags, notes up to 10,000 characters |
| POST | `/api/vms/:id/clone` | Clone (`name`) |
| GET / POST | `/api/vms/:id/snapshots` | List and take (`name`) |
| POST | `/api/vms/:id/snapshots/:name/restore` | Roll back |
| DELETE | `/api/vms/:id/snapshots/:name` | Delete snapshot |
| GET | `/api/vms/:id/screenshot` | PNG of the screen |
| GET | `/api/vms/:id/log` | QEMU command line and serial console |
| GET / POST / PUT / DELETE | `/api/isos`, `/api/isos/download`, `/api/isos/upload?name=`, `/api/isos/:name` | Image library |
| GET | `/api/vms/:id/guest` | Guest agent status: OS, user, default folder |
| GET | `/api/vms/:id/files?path=` | List a folder in the VM |
| PUT | `/api/vms/:id/files?dir=&name=` | Copy a file into the VM (raw body) |
| GET | `/api/vms/:id/files/download?path=` | Download a file from the VM |
| POST | `/api/vms/:id/shares/:name/mount` | Mount a shared folder in a Linux VM (now and at boot) |
| GET | `/api/usb/devices` | USB devices plugged into the host |
| GET | `/api/vms/:id/usb` | USB devices in a running VM (`attached` tells whether each is connected) |
| POST | `/api/vms/:id/usb/attach`, `/api/vms/:id/usb/detach` | Live attach (`vendorId`, `productId`, optional `bus`/`addr`) or detach (`id`) |
| PATCH | `/api/vms/:id` with `usb: [{vendorId, productId, name}]` | Devices to attach at every start |
| PATCH | `/api/vms/:id` with `isolated: true` | Isolate the VM for untrusted files (one way; see Isolated VMs) |
| POST | `/api/vms/:id/template` | Turn a VM into a template, or back (`on`) |
| POST | `/api/vms/:id/deploy` | New VM from a template (`name`, `linked`, `cpus`, `memoryMB`, `diskGB`, `network`, `cloudInit`, `start`) |
| POST | `/api/vms/:id/backup` | Back up now (live if running) |
| GET / DELETE | `/api/backups`, `/api/backups?path=` | List and delete backups |
| POST | `/api/backups/restore` | Restore a backup as a new VM (`path`, `name`) |
| GET / PUT | `/api/settings` | Backup folder, compression |
| GET | `/api/sandbox/templates` | Linux QEMU templates usable for sandbox runs |
| POST | `/api/sandbox/runs` | Start a run (`command`, `source{type:'folder', path}` or `source{type:'git', url, ref}`, `template`, `network: 'none'\|'internet'` (none unless you ask; a Git URL needs internet), `timeoutSec`, `keep: 'never'\|'on-failure'\|'always'`) |
| GET | `/api/sandbox/runs`, `/api/sandbox/runs/:id`, `/api/sandbox/runs/:id/log?from=` | List runs, read one (`state`, `exitCode`), tail its log |
| POST / DELETE | `/api/sandbox/runs/:id/cancel`, `/api/sandbox/runs/:id/rerun`, `/api/sandbox/runs/:id` | Cancel, run again, delete |
| GET | `/api/host`, `/api/stats`, `/api/catalog` | Host info, metrics, catalogs |

</details>

## Configuration (`.env`)

| Variable | Meaning |
|---|---|
| `RUNNER_TOKEN` | Shared secret between the web app and the runner |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Web login |
| `VMM_DATA_DIR` | Absolute path for ISOs and VM disks (shared by both parts) |
| `WEB_PORT` | Web UI port (default 8080) |
| `WEB_BIND` | Who can reach the web UI: `0.0.0.0` = any device on your network (default), `127.0.0.1` = this Mac only |
| `HTTPS` | `off` (default) or `on`: serve HTTPS with a self-signed certificate made in `<data>/tls` |
| `TLS_HOSTNAMES` | Extra names and addresses for that certificate, comma-separated, e.g. `my-mac.local,192.168.1.20` (`localhost` is always included; set by `setup.sh`) |
| `TLS_CERT` / `TLS_KEY` | Your own certificate and key (PEM), as paths inside the container, e.g. `/data/tls/my.crt`. They replace the self-signed one |
| `TRUST_PROXY` | Only behind a reverse proxy: Express's `trust proxy` setting (e.g. `loopback`), so the login limit sees real client addresses |
| `RUNNER_BIND` | Runner listen address (default `127.0.0.1`) |
| `TZ` | Time zone for backup and power schedules, e.g. `Europe/Berlin` (set by `setup.sh`) |

After you change `.env`, run `docker compose up -d` and `./runner/scripts/install-macos.sh`.

## Day-to-day

```bash
docker compose logs -f                          # web app logs
tail -f ~/Library/Logs/vm-manager-runner.log    # runner logs
git pull && docker compose up -d --build        # update
launchctl kickstart -k gui/$(id -u)/com.vmmanager.runner   # after an update: restart the runner (running VMs keep running)
./runner/scripts/uninstall-macos.sh             # remove the runner (keeps your VMs)
```

## Troubleshooting

- **"Runner offline":** check the runner log. Some Docker setups, such as Colima, can't reach services bound to the Mac's `127.0.0.1`. Set `RUNNER_BIND=0.0.0.0` in `.env` and re-run the runner installer. The token still protects the runner, but your firewall should block port 7070 from outside.
- **A VM won't start:** the error appears as a notification. The exact QEMU command is under **Details → Logs**.
- **Black console:** many Linux installers and cloud images write to the serial console first. Check **Logs → Serial console**.
- **Bridged option is greyed out:** run `./runner/scripts/enable-bridged-macos.sh`. The hint under the Network field says what's missing.
- **Bridged VM gets no IP:** check that the VM requests one with DHCP, and that the Mac is on Ethernet rather than Wi-Fi. Your router's client list shows the VM's MAC, which is listed on its card.
- **Backup failed:** the VM's Backups card shows the error. Usually the drive isn't mounted or is full. Use **Test** under Settings to check the folder.
- **USB device won't attach:** devices macOS is using (USB drives, even ejected ones, keyboards, mice, wired game controllers) can't be given to a VM. The VM's **Logs** show QEMU's own message.
- **"Too many wrong passwords":** wait the time shown, or run `docker compose restart web` to clear it. With Docker Desktop, every device on your network can reach the container from the same address, so one device's mistakes can lock out new logins from the others too. Browsers already signed in are not affected.
- **Can't open the UI after `HTTPS=on`:** use `https://`, not `http://`. If the address bar shows a name or IP the certificate doesn't cover, add it to `TLS_HOSTNAMES` and run `docker compose up -d`.
- **Sandbox run ends with "guest agent didn't answer":** the template needs the `qemu-guest-agent` package, enabled at boot. Install it in the template (turn the template back into a VM, start it, `sudo apt install qemu-guest-agent`, shut down, make it a template again).
- **Sandbox command not found:** the sandbox runs what's installed in the template. Add the tool there (for example `python3-venv`, `nodejs`, `build-essential`), or install it as part of the command when internet is on.
- **Quick create can't SSH in yet:** wait about 30 seconds for cloud-init. Check **Logs → Serial console** for `Cloud-init … finished`.

## StackMini vs. Proxmox

StackMini is a lightweight manager for a Mac, not a datacenter platform. It covers the everyday home-lab basics: bridged networking, scheduled live backups, templates with linked clones, snapshots, encryption, and an API. Proxmox still does much more: real clusters with shared storage and HA, LXC containers, ZFS/Ceph, firewall and VLANs, multiple users with 2FA, and PCIe/GPU passthrough. Proxmox can't run on Apple Silicon, though, and it has no macOS guests. Those are the gaps StackMini fills.

StackMini runs on Macs only. For a Linux machine, use Proxmox. Linux VMs **on your Mac** are fully supported.

*Proxmox is a trademark of Proxmox Server Solutions GmbH. StackMini is an independent project and is not affiliated with or endorsed by Proxmox.*

## Security

**Sign in with a code.** Turn on **Settings → Sign in another device → Allow sign-in with a code** (off by default). The sign-in page then offers **Sign in with a code**: the new device shows a code like `ABCD-EFGH`. On a device that's already signed in, type it under **Settings → Sign in another device**, check which device asks (browser, system and IP address), then **Approve** or **Deny**. The new device gets an ordinary session. Codes last 5 minutes, work once and are stored only as hashes. Making codes and entering them are rate-limited. Only a signed-in browser can approve (not an API token or a share link). Each code made, approved, denied or expired goes to the audit log, without the code. While the setting is off, every endpoint answers 404 and the sign-in page doesn't show the option.

Login uses a signed, httpOnly session cookie. Requests that change anything also need a custom header (CSRF protection). API tokens are stored hashed. The runner only accepts requests that carry the shared token and listens on localhost by default. StackMini is meant for a trusted network; for remote access use a VPN such as Tailscale rather than exposing the port. See [SECURITY.md](SECURITY.md).

- **Login limit:** after 5 wrong passwords from one address within 15 minutes, that address can't try again for a minute, doubling with each further mistake up to 15 minutes. A correct password clears it. If 100 wrong passwords arrive from any addresses within 15 minutes, all new logins pause for 15 minutes. Browsers that are already signed in keep working. Wrong attempts are logged (`docker logs vm-manager`).
- **This Mac only:** set `WEB_BIND=127.0.0.1` in `.env` and run `docker compose up -d`. Other devices can then no longer open the UI. Phones, other computers and share links on your network stop working too, unless you add Tailscale Serve (below). To check: `lsof -nP -iTCP:8080 -sTCP:LISTEN` should show `127.0.0.1:8080`, not `*:8080`.
- **Signing out everywhere:** change `ADMIN_PASSWORD` in `.env` and run `docker compose up -d`. Sessions are tied to the password, so every browser has to sign in again. (Signing out on one browser only ends that browser's cookie.)
- **Content-Security-Policy:** pages may run only StackMini's own scripts, so text that slipped into a page can't run code, and the UI can't be framed by another site.
- **HTTPS:** set `HTTPS=on` and run `docker compose up -d`. Open `https://…:8080`; the browser warns once because the certificate is self-signed. To be sure it's yours, compare the SHA-256 fingerprint in the browser's certificate details with the one in `docker logs vm-manager`. Re-run `./setup.sh` or edit `TLS_HOSTNAMES` if you open it by another name or address.
- **Trusted HTTPS without warnings:** with [Tailscale](https://tailscale.com) on the Mac, `tailscale serve --bg 8080` gives the UI a real certificate at `https://<mac-name>.<tailnet>.ts.net`, reachable only from your own devices. It works with `WEB_BIND=127.0.0.1` too. Leave `HTTPS=off` in that case, because Tailscale handles it.

## Contributing

PRs welcome! See [CONTRIBUTING.md](CONTRIBUTING.md). There's no build step: edit, refresh, `npm test`.

## Responsible use

StackMini is for system administration, malware analysis, security education and defensive research. Its developers do not condone using it to break into systems, spread malware, steal data or attack others. You are responsible for following the law and for isolating anything risky you run.

## License

[MIT](LICENSE)
