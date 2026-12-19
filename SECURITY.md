# Security policy

StackMini is designed for a trusted home or lab network. It starts processes on your host, so please:

- Don't expose the web port (8080) directly to the internet; use a VPN such as Tailscale or WireGuard.
- Keep the runner bound to `127.0.0.1` unless you need otherwise, and keep `RUNNER_TOKEN` secret.
- Treat API tokens like passwords; revoke unused ones in **Settings & API**.
- If you only use the UI on the Mac itself, set `WEB_BIND=127.0.0.1`.
- On a network you share with others, turn on `HTTPS=on` (or use Tailscale Serve), so the password and session cookie aren't sent in plain text.

## Web login

- Wrong passwords are limited: 5 per address in 15 minutes, then a lock of 1 minute that doubles with each further mistake, up to 15 minutes. 100 wrong passwords from any addresses in 15 minutes pause all new logins for 15 minutes. While locked, even the right password is refused, so a guesser learns nothing. Each wrong attempt is logged with the client address.
- Behind Docker Desktop's port forwarding, clients may all appear with the same address, so the per-address limit can act for everyone. Signed-in sessions and API tokens are unaffected.
- With `HTTPS=on`, the session cookie is marked `Secure`. The self-signed key is stored in `<data>/tls/key.pem`, readable only by its owner.

## Guest integration

- File transfer and shared folders are available only to logged-in users or API tokens, like everything else. Uploads need the CSRF header.
- The runner runs commands in a VM through its guest agent (as root or SYSTEM) only to list folders, set file ownership and mount shared folders. Values are passed as arguments or base64, never spliced into shell or PowerShell code.
- **3D acceleration (optional, experimental):** the 3D QEMU comes from a community Homebrew tap, not from QEMU or Homebrew themselves, and VMs with 3D on run it. For Windows, **Install 3D driver** downloads a test-signed driver (checked against the release's published SHA-256) and turns on Windows test signing, which lets Windows load drivers that aren't signed by Microsoft. Only enable it on VMs where that trade-off is acceptable.
- **USB capture (optional, macOS):** `enable-usb-capture-macos.sh` installs a root-owned wrapper and a sudoers rule so VMs with saved USB devices can take them from macOS. QEMU drops to your user before the VM runs, and the wrapper only runs `qemu-system-*` from standard install folders, with `-daemonize` and without privilege options. But QEMU and its libraries come from Homebrew, which your user can modify, so while capture is installed, any program running as your user could gain root without a password. It's off by default; remove it with `--remove`.
- USB passthrough gives a VM full control of the device, the same as plugging it into that machine. Only attach devices you'd trust the VM with. Device IDs are validated before they reach QEMU.
- Shared folders: `/` and any folder that contains, or sits inside, the StackMini data folder are refused, so a VM can't reach other VMs' disks.

## Review

The latest review, with what was fixed and what is left, is in [SECURITY-REVIEW.md](SECURITY-REVIEW.md).

## Reporting a vulnerability

Please report it privately with GitHub's **Report a vulnerability** button on the Security tab instead of opening a public issue.
