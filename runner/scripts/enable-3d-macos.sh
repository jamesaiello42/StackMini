#!/usr/bin/env bash
# Experimental 3D acceleration for VMs: installs a QEMU built with virglrenderer and ANGLE
# (OpenGL ES on Metal) from the community qemu-virgl Homebrew tap:
#   https://github.com/milesbuckton/homebrew-qemu-virgl
# It's installed alongside the normal QEMU (keg-only, not linked), and VM Manager uses it
# only for VMs with 3D turned on. Everything else keeps using the normal QEMU.
#
# Usage: ./runner/scripts/enable-3d-macos.sh            (install or update)
#        ./runner/scripts/enable-3d-macos.sh --remove   (uninstall)
set -euo pipefail

[ "$(uname -s)" = "Darwin" ] || { echo "This script is for macOS. On Linux, stock QEMU already has VirGL (needs a GPU render node in /dev/dri)."; exit 1; }
[ "$(uname -m)" = "arm64" ] || { echo "3D acceleration needs an Apple Silicon Mac."; exit 1; }
command -v brew >/dev/null 2>&1 || { echo "Homebrew is required: https://brew.sh"; exit 1; }

TAP="milesbuckton/qemu-virgl"
FORMULA="$TAP/qemu-virgl"

if [ "${1:-}" = "--remove" ]; then
  brew uninstall --ignore-dependencies "$FORMULA" 2>/dev/null || true
  brew autoremove || true
  brew untap "$TAP" 2>/dev/null || true
  echo "3D QEMU removed. VMs with 3D turned on won't start until you turn 3D off for them."
  exit 0
fi

MACOS_MAJOR="$(sw_vers -productVersion | cut -d. -f1)"
cat <<EOF
This installs an experimental, community-built QEMU with 3D support from the
$TAP Homebrew tap. It's maintained by one person, follows their QEMU and
virglrenderer forks, and is not an official QEMU release.

EOF
if [ "$MACOS_MAJOR" -lt 27 ]; then
  echo "The tap publishes ready-made builds for macOS 27 only. On macOS $MACOS_MAJOR, Homebrew"
  echo "builds it from source: that needs the full Xcode app (not just the Command Line Tools)"
  echo "and can take an hour or more."
  XCODE="$(xcode-select -p 2>/dev/null || true)"
  case "$XCODE" in
    "" | */CommandLineTools*)
      echo
      echo "Full Xcode isn't selected (xcode-select -p: ${XCODE:-none}). Install Xcode from the App Store, then run:"
      echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -license accept"
      exit 1
      ;;
  esac
  echo
fi
read -r -p "Continue? [y/N] " ANSWER
case "$ANSWER" in y | Y | yes | YES) ;; *) echo "Cancelled."; exit 1 ;; esac

echo "==> Adding the tap…"
brew tap "$TAP"
if brew list --formula "$FORMULA" >/dev/null 2>&1; then
  echo "==> Updating (the tap's versions are branch names, so this reinstalls)…"
  brew update
  brew reinstall "$FORMULA"
else
  echo "==> Installing (dependencies: ANGLE, libepoxy, virglrenderer, MoltenVK)…"
  brew install "$FORMULA"
fi

QEMU="$(brew --prefix)/opt/qemu-virgl/bin/qemu-system-aarch64"
[ -x "$QEMU" ] || { echo "Install finished, but $QEMU is missing."; exit 1; }
PROPS="$("$QEMU" -device virtio-gpu-gl-pci,help 2>&1 || true)"
echo "==> Checking what it supports…"
echo "$PROPS" | grep -q "virtio-gpu-gl-pci" || { echo "This QEMU has no 3D graphics device; something went wrong."; exit 1; }
echo "    OpenGL (VirGL): yes"
if echo "$PROPS" | grep -qw venus; then echo "    Vulkan (Venus): yes"; else echo "    Vulkan (Venus): no"; fi
if echo "$PROPS" | grep -qw neptune; then echo "    Direct3D 11 (Neptune, Windows on ARM): yes"; else echo "    Direct3D 11 (Neptune): no"; fi

cat <<EOF

==> Done. In VM Manager, open a VM (shut down), choose Advanced hardware → 3D (experimental),
    and start it. Restart the runner if the option still says 3D isn't available:
      launchctl kickstart -k gui/\$(id -u)/com.vmmanager.runner
EOF
