# Changelog

## 3.1.0

- **Sound in the browser console**: per-VM sound card (Intel HD Audio, USB audio, and the PC speaker on x86). Audio is captured through QEMU's VNC audio extension by a runner-side, audio-only VNC client and played with Web Audio, with a volume control. It's on by default for new Windows VMs and off for everything else, so existing VMs are unchanged.
- **Console quality setting**: sharp (home network), balanced or low bandwidth, remembered per browser.

## 3.0.0

- **Bridged networking**: VMs can get their own IP from your router. On macOS this uses socket_vmnet (`runner/scripts/enable-bridged-macos.sh`, so QEMU stays unprivileged), on Linux a host bridge, and Tart's `--net-bridged` for macOS guests. The VM's IP is detected with the guest agent or the ARP table and shown on its card.
- **Backups**: back up now or on a daily/weekly schedule, to any folder such as an external drive or a network share. Running VMs are backed up live with QEMU `blockdev-backup`. Backups can be compressed, old ones are pruned automatically, and any backup can be restored as a new VM.
- **Templates**: convert a VM to a read-only template and deploy linked clones (qcow2 overlays) or full copies, with fresh cloud-init identity. The base is protected while linked VMs exist.
- Stable per-VM MAC addresses and a QEMU guest agent channel on every QEMU VM.
- `TZ` setting for schedules. The Linux Docker runner can attach VMs to host bridges.
- Hardening: backup paths are validated in both the web app and the runner.

## 2.0.0

- **Quick create**: ready-to-SSH Ubuntu, Debian, Fedora and AlmaLinux VMs from cloud images, configured with cloud-init.
- **Import SSH keys from GitHub** by username.
- **Snapshots**: take, restore and delete (disk plus UEFI variables).
- **Clone** VMs; clones get fresh SSH port forwards, hostname and cloud-init instance ID.
- **Live dashboard**: screen thumbnails, per-VM CPU/RAM/disk with sparklines, host stats.
- **Import existing disks** (qcow2, vmdk, vdi, vhdx, raw) from UTM, VirtualBox or Parallels.
- **REST API tokens** and an API reference page.
- **Autostart** VMs when the host boots.
- Tests, CI (including a real VM boot), multi-arch images on GHCR, Dependabot.

## 1.0.0

- Web UI, ISO library, browser console, Linux/Windows via QEMU, macOS via Tart.
