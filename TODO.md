# Test and fix list

Things to try for real on a Mac, through VM Manager, and fix when they break. Tick an item off
(`- [x]`) when it has been tested and its bugs are fixed, and note the commit.

## Done

- [x] Windows 11 ARM64 install: VirtIO network driver during Setup, Secure Boot, TPM (777c2d1, f9132b6)
- [x] Windows local account without a Microsoft account, computer named after the VM (3da397a, f5599dd, 59686fd, 29a68ab)
- [x] Console "Type clipboard" / Paste with Shift characters (d62e278)
- [x] Recently deleted (7-day trash), permanent delete, audit log (e8409c2)
- [x] Backup & restore on the Mac: live and shut-down backups, default and custom backup folder, restore as a new VM that boots (b0b1c24)
- [x] Private GitHub repository jamesaiello42/vm-manager, a copy of the code off this Mac; commits show only the GitHub no-reply address

## To test

- [ ] Linux install from an Ubuntu ARM64 ISO: network and the browser console
- [ ] macOS VM through Tart: create, start, console, snapshots
- [ ] Encrypted VMs: encrypt, lock and unlock, and unlock again after a runner restart
- [ ] Phone layout (4.2) on a real iPhone: the page, the console's touch and mouse modes
- [ ] Live migration to a second Mac
