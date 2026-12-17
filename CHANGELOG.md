# Changelog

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
