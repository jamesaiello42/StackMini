<div align="center">

# 🖥️ VM Manager

**A self-hosted web dashboard for running Linux, Windows and macOS virtual machines on your Mac mini, or on any Linux box with KVM.**

Hardware-accelerated · Browser console · Ready-to-SSH Linux in one click · REST API

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node 20+](https://img.shields.io/badge/node-20%2B-339933?logo=node.js&logoColor=white)
![Apple Silicon](https://img.shields.io/badge/Apple%20Silicon-native-black?logo=apple)
![Docker](https://img.shields.io/badge/docker-ready-2496ED?logo=docker&logoColor=white)

![Dashboard](docs/screenshots/dashboard.png)

</div>

## ✨ Features

- **⚡ Quick create:** pick Ubuntu, Debian, Fedora or AlmaLinux and get a VM you can SSH into in about a minute. Cloud-init sets up your user and keys, so there's no installer to click through.
- **🔑 Import your SSH keys from GitHub:** type your GitHub username and your public keys are added (`github.com/<you>.keys`).
- **💿 Install anything from an ISO:** a one-click catalog for popular distros, any URL, or your own upload. Windows 11 comes ready with UEFI and a TPM 2.0 chip.
- **🍎 macOS guests** on Apple Silicon through [Tart](https://tart.run) and Apple's Virtualization framework.
- **🖥️ Console in the browser** (noVNC): Ctrl+Alt+Del, type your clipboard into the VM, full screen.
- **📸 Snapshots and 🧬 clones:** roll back with one click. Each clone gets its own SSH port, hostname and SSH host keys.
- **📊 Live dashboard:** screen thumbnails for each VM, CPU/RAM sparklines and host stats.
- **📦 Bring your own disks:** import `qcow2`, `vmdk`, `vdi`, `vhdx` or `raw` disks from UTM, VirtualBox or Parallels.
- **🤖 REST API with tokens:** script it from CI, cron or Home Assistant.
- **🔁 Autostart:** chosen VMs come back up after the host reboots.
- **🪶 Tiny footprint:** no frameworks and no build step, three runtime dependencies in total.

| Quick create | VM details | Console |
|---|---|---|
| ![](docs/screenshots/quick-create.png) | ![](docs/screenshots/vm-details.png) | ![](docs/screenshots/console.png) |

## 🚀 Install (Mac mini)

Requirements: macOS 13 or later, [Homebrew](https://brew.sh), and [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [OrbStack](https://orbstack.dev).

```bash
git clone https://github.com/<you>/vm-manager.git
cd vm-manager
./setup.sh
```

`setup.sh` creates `.env` with random secrets, installs `qemu`, `swtpm` and `tart` with Homebrew, installs the runner as a LaunchAgent, and starts the web app with Docker Compose. At the end it prints the URL and your login.

> **Headless Mac mini?** Turn on automatic login (System Settings → Users & Groups) and Docker's "Start when you sign in", so everything comes back after a reboot.

### Linux host with KVM

```bash
./setup.sh   # on Linux it uses docker-compose.linux.yml: both parts in Docker, with /dev/kvm passed through
```

## 🧠 How it works

```
 Browser ──► Web app (Docker) ──────────► Runner (native, on the host) ──► QEMU + HVF/KVM   Linux · Windows · BSD
             UI, REST API, image library    starts VMs, snapshots, stats    Tart              macOS
             console WebSocket proxy        VNC over unix socket
```

Docker on macOS runs inside a Linux VM, so containers can't use Apple's hypervisor, and VMs started inside Docker would be fully emulated. The web app therefore runs in Docker, and a small native **runner** (Node.js, one dependency) starts VMs with hardware acceleration. The two share a data folder (`~/VMManager` by default) and talk over HTTP using a shared token.

## 📖 Usage tips

**Pick ARM64 images on Apple Silicon.** They run at near-native speed. x86-64 images work too, but they're emulated and roughly 5 to 20× slower.

**Quick create** downloads the cloud image once and caches it in the image library. The VM's SSH command appears on its card, for example `ssh -p 2222 dev@mac-mini.local`. Allow about 30 seconds after the first boot for cloud-init to finish.

**Windows 11**
- Download the ISO from Microsoft ([ARM64](https://www.microsoft.com/software-download/windows11arm64) / [x64](https://www.microsoft.com/software-download/windows11)) and upload it. Also download the **VirtIO drivers** ISO from the catalog and attach it as the *Drivers ISO*.
- If setup says the PC doesn't meet the requirements, press **Shift+F10** and run `reg add HKLM\SYSTEM\Setup\LabConfig /v BypassTPMCheck /t REG_DWORD /d 1` (repeat with `BypassSecureBootCheck` and `BypassRAMCheck`).
- To skip the Microsoft account, press Shift+F10 at the network screen and run `OOBE\BYPASSNRO`.

**macOS guests:** choose a fresh install from Apple's restore image (about 15 GB, 20 to 40 minutes) or a prebuilt Cirrus Labs image (`admin`/`admin`). Apple's license allows at most two macOS VMs running at once. Tart is free for personal use; check its license for other uses.

**Snapshots** are offline: shut the VM down, then take or restore one. They're stored inside the qcow2 disk, with the UEFI variables saved next to it.

## 🤖 REST API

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
| POST | `/api/vms/quick` | Cloud image + cloud-init (`image`, `cloudInit{username, sshKeys, password, packages, customUserData}`) |
| GET / PATCH / DELETE | `/api/vms/:id` | Read, change settings, delete |
| POST | `/api/vms/:id/{start,stop,kill,reset}` | Power |
| POST | `/api/vms/:id/clone` | Clone (`name`) |
| GET / POST | `/api/vms/:id/snapshots` | List and take (`name`) |
| POST | `/api/vms/:id/snapshots/:name/restore` | Roll back |
| DELETE | `/api/vms/:id/snapshots/:name` | Delete snapshot |
| GET | `/api/vms/:id/screenshot` | PNG of the screen |
| GET | `/api/vms/:id/log` | QEMU command line and serial console |
| GET / POST / PUT / DELETE | `/api/isos`, `/api/isos/download`, `/api/isos/upload?name=`, `/api/isos/:name` | Image library |
| GET | `/api/host`, `/api/stats`, `/api/catalog` | Host info, metrics, catalogs |

</details>

## ⚙️ Configuration (`.env`)

| Variable | Meaning |
|---|---|
| `RUNNER_TOKEN` | Shared secret between the web app and the runner |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Web login |
| `VMM_DATA_DIR` | Absolute path for ISOs and VM disks (shared by both parts) |
| `WEB_PORT` | Web UI port (default 8080) |
| `RUNNER_BIND` | Runner listen address (default `127.0.0.1`) |

After you change `.env`, run `docker compose up -d` and `./runner/scripts/install-macos.sh`.

## 🛠️ Day-to-day

```bash
docker compose logs -f                          # web app logs
tail -f ~/Library/Logs/vm-manager-runner.log    # runner logs
git pull && docker compose up -d --build        # update
./runner/scripts/uninstall-macos.sh             # remove the runner (keeps your VMs)
```

## 🩺 Troubleshooting

- **"Runner offline":** check the runner log. Some Docker setups, such as Colima, can't reach services bound to the Mac's `127.0.0.1`. Set `RUNNER_BIND=0.0.0.0` in `.env` and re-run the runner installer. The token still protects the runner, but your firewall should block port 7070 from outside.
- **A VM won't start:** the error appears as a notification. The exact QEMU command is under **Details → Logs**.
- **Black console:** many Linux installers and cloud images write to the serial console first. Check **Logs → Serial console**.
- **Quick create can't SSH in yet:** wait about 30 seconds for cloud-init. Check **Logs → Serial console** for `Cloud-init … finished`.

## 🔒 Security

Login uses a signed, httpOnly session cookie. Requests that change anything also need a custom header (CSRF protection). API tokens are stored hashed. The runner only accepts requests that carry the shared token and listens on localhost by default. VM Manager is meant for a trusted network; for remote access use a VPN such as Tailscale rather than exposing the port. See [SECURITY.md](SECURITY.md).

## 🤝 Contributing

PRs welcome! See [CONTRIBUTING.md](CONTRIBUTING.md). There's no build step: edit, refresh, `npm test`.

## License

[MIT](LICENSE)
