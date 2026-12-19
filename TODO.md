# Test and fix list

Things to try for real on a Mac, through VM Manager, and fix when they break. Tick an item off
(`- [x]`) when it has been tested and its bugs are fixed, and note the commit.

## Done

- [x] Windows 11 ARM64 install: VirtIO network driver during Setup, Secure Boot, TPM (a3149e8, 12c7279)
- [x] Windows local account without a Microsoft account, computer named after the VM (37846d5, a9d7a30, c14f4dd, 587333f)
- [x] Console "Type clipboard" / Paste with Shift characters (a71afcb)
- [x] Recently deleted (7-day trash), permanent delete, audit log (93ead32)
- [x] Backup & restore on the Mac: live and shut-down backups, default and custom backup folder, restore as a new VM that boots (see the commit that ticks this)

## To test

- [ ] Linux install from an Ubuntu ARM64 ISO: network and the browser console
- [ ] macOS VM through Tart: create, start, console, snapshots
- [ ] Encrypted VMs: encrypt, lock and unlock, and unlock again after a runner restart
- [ ] Phone layout (4.2) on a real iPhone: the page, the console's touch and mouse modes
- [ ] Live migration to a second Mac
- [ ] Push the repository to a private GitHub repository, so the code has a copy off this Mac
