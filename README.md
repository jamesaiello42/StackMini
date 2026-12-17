# VM Manager

A self-hosted web app for creating and running virtual machines on a Mac mini.
Install **Linux**, **Windows** or **macOS** from your browser, then use the VM
through a live console in the browser.

```
 Browser ──► Web app (Docker) ──► Runner (native on the Mac) ──► QEMU  (Linux / Windows / other)
             UI + API + ISO lib    small Node service            Tart  (macOS guests)
```

## Why two parts?

Docker on macOS runs inside a Linux VM, so a container **can't** use Apple's
hypervisor. A VM started from inside Docker would be fully emulated and very slow.
So the app is split in two:

- **Web app (Docker):** the dashboard, the API, the ISO library (downloads and uploads),
  and the console proxy.
- **Runner (native):** a small service that starts VMs with hardware acceleration
  (`hvf`). It installs as a macOS LaunchAgent, which keeps it running in the background.

Both parts share one data folder (default `~/VMManager`), which holds `isos/` and `vms/`.

## Install on the Mac mini

Requirements: macOS 13 or later, [Homebrew](https://brew.sh), and
[Docker Desktop](https://www.docker.com/products/docker-desktop/) (or OrbStack) running.

```bash
cd vm-manager
./setup.sh
```

`setup.sh` does the following:
1. Creates `.env` with a random runner token and admin password.
2. Installs `qemu`, `node` and `swtpm` with Homebrew. On Apple Silicon it also
   installs `tart`.
3. Installs the runner as a LaunchAgent and starts it.
4. Runs `docker compose up -d --build` for the web app.

At the end it prints the URL and the login. Open `http://<mac-mini-ip>:8080` from
any device on your network.

> **Headless Mac mini:** the runner is a LaunchAgent, so it starts when your user logs in.
> Turn on automatic login (System Settings → Users & Groups) so it comes back
> after a reboot. Docker Desktop also needs "Start when you sign in" turned on.

## Using it

1. **ISO library → Popular images:** one click downloads the latest Ubuntu, Debian,
   Fedora or Alpine. You can also paste any ISO URL, or upload a file.
2. **Machines → New machine:** pick the OS, pick the ISO, set CPU, RAM and disk,
   then click Create. The console opens in a new tab.
3. When the install is finished, open the machine's **Details** page, turn off
   **Boot from the installer ISO**, and restart the VM.

### Pick the right ISO architecture

On an **Apple Silicon** Mac mini (M1 to M4), use **ARM64 (aarch64)** ISOs. They run
at near-native speed. x86-64 ISOs also work, but they are fully emulated and run
roughly 5 to 20 times slower, which is fine for light tasks only.
On an Intel Mac mini it's the other way around.

### Windows 11

- Download the ISO from Microsoft and upload it in the ISO library. Microsoft
  doesn't allow direct downloads.
  - Apple Silicon: [Windows 11 ARM64](https://www.microsoft.com/software-download/windows11arm64)
  - Intel: [Windows 11 x64](https://www.microsoft.com/software-download/windows11)
- From **Popular images**, also download **VirtIO drivers** and choose it as the
  *Drivers ISO*. Windows needs it for networking on ARM.
- The VM gets a TPM 2.0 (swtpm) and UEFI by default. If setup still says the PC
  doesn't meet the requirements, press **Shift+F10** and run:
  `reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1`
  (repeat with `BypassSecureBootCheck` and `BypassRAMCheck`), then go back one step.
- To skip the Microsoft account, press Shift+F10 at the network screen and run `OOBE\BYPASSNRO`.

### macOS guests (Apple Silicon only)

These use [Tart](https://tart.run), which runs on Apple's Virtualization framework.
QEMU can't boot macOS on Apple Silicon. There are two choices:
- **Fresh install:** downloads the latest macOS restore image (about 15 GB) and
  installs it. This takes 20 to 40 minutes, and progress shows in the machine's log.
- **Prebuilt image:** clones a Cirrus Labs image (login `admin` / `admin`). This is faster.

Apple's license allows at most 2 macOS VMs running at the same time. Tart is free
for personal use; see its license for other uses.

### Networking and SSH

VMs use NAT networking and can reach the internet. To reach a service inside a VM,
add a **port forward** in the VM's settings. For example, forward host 2222 to
guest 22, then run `ssh -p 2222 user@<mac-mini-ip>`.

## Day-to-day commands

```bash
docker compose logs -f                                   # web app logs
tail -f ~/Library/Logs/vm-manager-runner.log             # runner logs
docker compose up -d --build                             # update/restart web app after changes
./runner/scripts/install-macos.sh                        # reinstall/restart runner
./runner/scripts/uninstall-macos.sh                      # remove runner (keeps VMs)
```

## Linux host (optional)

On a Linux server with KVM, both parts run in Docker:

```bash
./setup.sh      # uses docker-compose.linux.yml automatically on Linux
```

## Configuration (`.env`)

| Variable | Meaning |
|---|---|
| `RUNNER_TOKEN` | Shared secret between the web app and the runner. Must match on both sides. |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Web login. |
| `VMM_DATA_DIR` | Absolute path to the data folder for ISOs and VM disks. |
| `WEB_PORT` | Web UI port (default 8080). |
| `RUNNER_BIND` | Runner listen address (default `127.0.0.1`). See troubleshooting. |

After you change `.env`, run `docker compose up -d` and `./runner/scripts/install-macos.sh`.

## Troubleshooting

- **"Runner offline" in the sidebar.** Check the runner log. If the runner is running
  but the container still can't reach it (some Docker setups, such as Colima, can't
  reach services bound to the Mac's `127.0.0.1`), add `RUNNER_BIND=0.0.0.0` to `.env`
  and re-run the runner installer. The token still protects the runner, but your
  firewall should block port 7070 from the internet.
- **A VM won't start.** The error appears as a notification. The exact QEMU command
  is under **Details → Logs → QEMU command**.
- **The console is black.** Many Linux installers show text on the serial console
  first. Check **Logs → Serial console**, or wait a few seconds.

## Security notes

- Everything except login needs a signed session cookie. Requests that change
  anything also need a custom header (CSRF protection).
- The runner accepts only requests that carry `RUNNER_TOKEN`, and by default it
  listens on localhost only.
- This is meant for your home network. Don't expose port 8080 to the internet
  directly. If you need remote access, use a VPN (for example Tailscale).

## Project layout

```
web/       Docker app: Express API (src/), static frontend (public/), noVNC console
runner/    Native runner: QEMU + Tart engines, LaunchAgent installer (scripts/)
setup.sh   One-command install
```
