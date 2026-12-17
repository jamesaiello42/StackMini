# Security policy

VM Manager is designed for a trusted home or lab network. It starts processes on your host, so please:

- Don't expose the web port (8080) directly to the internet; use a VPN such as Tailscale or WireGuard.
- Keep the runner bound to `127.0.0.1` unless you need otherwise, and keep `RUNNER_TOKEN` secret.
- Treat API tokens like passwords; revoke unused ones in **Settings & API**.

## Guest integration

- File transfer and shared folders are available only to logged-in users or API tokens, like everything else. Uploads need the CSRF header.
- The runner runs commands in a VM through its guest agent (as root or SYSTEM) only to list folders, set file ownership and mount shared folders. Values are passed as arguments or base64, never spliced into shell or PowerShell code.
- **3D acceleration (optional, experimental):** the 3D QEMU comes from a community Homebrew tap, not from QEMU or Homebrew themselves, and VMs with 3D on run it. For Windows, **Install 3D driver** downloads a test-signed driver (checked against the release's published SHA-256) and turns on Windows test signing, which lets Windows load drivers that aren't signed by Microsoft. Only enable it on VMs where that trade-off is acceptable.
- **USB capture (optional, macOS):** `enable-usb-capture-macos.sh` installs a root-owned wrapper and a sudoers rule so VMs with saved USB devices can take them from macOS. QEMU drops to your user before the VM runs, and the wrapper only runs `qemu-system-*` from standard install folders, with `-daemonize` and without privilege options. But QEMU and its libraries come from Homebrew, which your user can modify, so while capture is installed, any program running as your user could gain root without a password. It's off by default; remove it with `--remove`.
- USB passthrough gives a VM full control of the device, the same as plugging it into that machine. Only attach devices you'd trust the VM with. Device IDs are validated before they reach QEMU.
- Shared folders: `/` and any folder that contains, or sits inside, the VM Manager data folder are refused, so a VM can't reach other VMs' disks.

## Reporting a vulnerability

Please report it privately with GitHub's **Report a vulnerability** button on the Security tab instead of opening a public issue.
