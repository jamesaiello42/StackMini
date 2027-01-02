# Changelog

## Unreleased

- **Share links are short enough to type.** A new link also shows a short address, such as `192.168.1.20:8080/s/k7mp-4xqd`, to type on another device. Links made before the update keep working as they are.
- **Typing goes to the VM right after the screenshot or Record button.** The button kept the keyboard focus, so keys went to it until the screen was clicked. The VM's screen now takes the keyboard back after each button.
- **Shared clipboard for ARM machines:** it was missing from all of them, because StackMini asked QEMU for it in a way that QEMU for ARM doesn't answer. Restart the runner after updating, then shut a machine that is on down and start it once. A machine that is suspended now still resumes, and gets the clipboard at its next real start. Live snapshots from before load without it too: shut the machine down first, because one that is on with the clipboard can't go back to them.
- **Extra monitors show a picture.** Their windows stayed black ("Display output is not active"), because the machine only turns a monitor on when its window says how big it is.
- **⌘V in the console no longer opens Ubuntu's search** or Windows' Start menu. The text went there instead of into your program.
- **Swapping one disc for another works the first time** in a running Linux machine. It said that the drive is locked. Restart the runner after updating.
- **VMware disks that are split into 2 GB pieces can be imported.** Restart the runner after updating.
- **The console of macOS machines shows the right colors.** Red and blue had changed places.
- **A bridged macOS machine shows its address** when Tart's agent is in it, as in the prebuilt macOS images. macOS hides from StackMini which address belongs to which machine, so one you installed from Apple's own image still doesn't show it. Restart the runner after updating.
- **Bridged macOS machines on "Automatic" use the connection that is in use,** such as Wi-Fi. They always took the Mac's first network port, and had no network when no cable was in it. Restart the runner after updating.
- **Settings saves only what you changed.** With a machine's page open while its ports changed somewhere else, even a note was refused with "Stop the VM before changing its hardware".
- **Delete all past sandbox tests at once:** the Sandbox page has **Delete all…** above the file checks and above the runs. It asks first, and leaves tests that are still going and VMs you kept.
- **File checks start faster:** after a check, StackMini saves a started, signed-in and prepared copy of the test template, and the next check wakes a copy of that instead of starting Windows from the beginning. The first check with a template and network still takes as long as before. The saved copy takes some disk space, up to the template's memory and a little more. Restart the runner after updating.
- **Windows' own widgets are no longer blamed on a checked file.** They look up windows.msn.com by themselves, which could make a harmless file "Suspicious". Restart the runner after updating.
- **New Rosetta machines finish their setup without an error.** It waited 90 seconds for a helper that can't run in them, and then reported an error although the machine worked. Restart the runner after updating.
- **Suspending is much faster, and works for machines with a lot of memory.** QEMU saved at most 128 MB a second, however fast the drive is, and StackMini gave up after 5 minutes, so a machine with about 40 GB in use couldn't be suspended at all. Now it goes as fast as the drive, with up to 30 minutes. Changing shared folders while a machine runs is faster too. Restart the runner after updating.
- **Shared folders come back when changing them fails.** If a machine couldn't go on with its new shared folders, StackMini put the old ones back but left them unmounted inside the machine. Restart the runner after updating.
- **VirusTotal: "no engine flags it" is only said when engines looked.** A file that no engine has checked yet, or an answer that couldn't be read, looked like a clean one.
- **New machine keeps the name you typed** when you pick another system or Windows version.
- **You can shut down, look at and use a machine while it's being backed up.** A live backup kept QEMU's control line to itself until all disks were copied, so turning the machine off, its screenshot and changing a disc waited, for hours with a big disk. If you do turn it off halfway, that backup fails and says why. Suspending it, its snapshots and its shared folders wait until the backup has finished. Restart the runner after updating.
- **A machine whose export was cut off by a restart of StackMini can start again.** It stayed "being exported" for good, and could be neither started nor exported.
- **Machines that start with the Mac try again** for about two minutes when the runner isn't ready yet, instead of staying off.
- **A start that fails no longer leaves the machine's TPM running.** Encrypting the machine then said "The TPM is still running". Restart the runner after updating.
- **Exporting two machines with the same name at once** no longer mixes them into one file: the second is asked for another name. An export with a very long name can be imported again. Restart the runner after updating.
- **Closing the password box by clicking beside it** no longer leaves the Start button on "Working…".
- **Settings of a machine with an unusual amount of memory,** such as 256 MB for Windows 95, can be saved again.
- **Small fixes:** a machine that someone started through a share link counts as used, so its next automatic snapshot isn't skipped; a new machine waits when the runner is away for a moment during its download; a fake internet helper that crashed halfway its setup isn't called ready; and a page that breaks off in a web-only sandbox no longer hangs the program that asked for it. Restart the runner after updating.
- **USB capture is gone.** It took USB devices from macOS with a helper that ran as root, and while that was installed, a program running as you could take over the Mac. USB devices that macOS doesn't use itself still work in a VM; USB drives, keyboards, mice and wired game controllers don't. If you ever turned it on, run `./runner/scripts/enable-usb-capture-macos.sh --remove` once: the **Host** page says when it's still installed. Restart the runner after updating.
- **Bridged networking comes back by itself after the Mac restarts.** macOS can switch Wi-Fi off and on while it starts, and the bridging service could hang on that for good, so bridged machines got no network. It now waits for the connection and tries again when it doesn't start. Run `./runner/scripts/enable-bridged-macos.sh` once after updating, with your bridged machines shut down, and restart the runner.
- **A bridged machine's page shows how to connect over SSH as soon as its address is known.** Before, the box stayed away until you opened the page again.
- **Turning on bridged networking works again:** `enable-bridged-macos.sh` stopped with "IFACE?: unbound variable" on macOS's own bash, before it installed its service. The one-command installer had the same mistake in two messages.
- **StackMini runs on Macs only.** Setup on a Linux machine is gone: it was never tested on a real one, and Proxmox does that job. `setup.sh` now says so and stops there. The runner's Docker image and the code for a Linux host's bridges and USB devices went with it. Restart the runner after updating. Linux VMs on your Mac work as before.
- **Deleting a macOS VM while it is still downloading or installing really deletes it.** The download went on, and about 30 GB of disk appeared after the VM was gone from StackMini; the runner also crashed at that moment. The download is now stopped first. If Tart is missing, StackMini says so instead of forgetting the VM's disk. Restart the runner after updating.
- **The fake internet is one click, and turns itself off:** **Set up fake internet** on the Sandbox page now finishes by itself, and its card shows how far it is. A file check turns the helper on, and it shuts down again when no check needs it, which frees 1 GB of memory.
- **MIDI music plays in Windows 95 and 98.** Their Sound Blaster was missing its music chip, so .mid files were silent. Restart the runner after updating, then shut the machine down and start it once.
- **Windows 95 no longer stops with a "Windows protection error"** because the processor is too fast for it. Its machine starts slow and gets full speed at the sign-in screen. Restart the runner after updating.
- **An imported Windows 95 disk no longer hangs at "Booting from Hard Disk..."** when StackMini enlarged it. Restart the runner after updating, then shut the machine down and start it once.
- **Sound for Windows Me:** Me doesn't notice the Sound Blaster 16 that Windows 95 and 98 use. Pick **Intel AC'97** under **Advanced hardware → Sound** instead, a card Me has a driver for. Restart the runner after updating.
- **Deploy your own containers:** a Linux machine's page has a **Containers** card. Paste a Compose file or a Dockerfile, or start from an app such as Jellyfin; StackMini installs Docker, starts it and opens its ports while the machine runs. **App server** takes your own file too. Restart the runner after updating, then shut a machine that is on down and start it once.
- **Suspend and live snapshots work for Windows on ARM with sound.** They were always refused, because QEMU can't save the USB sound card these machines have. StackMini now unplugs it for that moment and plugs it in again after, so a sound that is playing can stop. Restart the runner after updating, then shut each of these machines down and start it once.
- **Windows 95, 98 and Me:** the page no longer offers to attach USB devices, which never worked: these machines have no USB ports. Restart the runner after updating.
- **A file check has its own live page:** the sandbox's screen, which you can use, and beside it the programs the file starts, its network attempts, new files and warnings while it runs. Afterwards the same page has the report and the screenshots to step through. Restart the runner after updating.
- **Quiet hours for alerts:** pick two times in **Settings → Alerts**, such as 22:00 to 07:00. What goes wrong in between is held, also when StackMini restarts, and sent when they end. Off by default.
- **A VM on NAT can't reach services on your Mac any more.** Before, a program in the VM could use anything that listens on the Mac for the Mac itself, through the address `10.0.2.2`. Internet, port forwards and Remote Desktop work as before. If a VM needs the Mac, for example a Windows VM that opens the Mac's File Sharing at `\\10.0.2.2`, turn on **Let it reach this Mac** in its settings. Restart the runner after updating; each VM is covered from its next start.
- **Sandbox:** a new run starts with its network on **None**, every time you open the page. Pick **Internet** when the command downloads something. `vmm-sandbox.mjs` and the API do the same: a script that downloads something, or uses a Git repository, needs `--internet` (API: `network: 'internet'`). Restart the runner after updating.
- **A sandbox run with internet can't reach your Mac or home network any more.** It gets web pages and downloads only, and a VM you keep from a run has no network. Programs that ignore the usual proxy settings, such as Gradle and Maven, need them set in the command.
- **Security: StackMini trusts less of what comes from outside it.** Machines, disk images, appliances, backups and share links are checked more strictly, and what they can send is limited. A backup that was changed after StackMini made it can be refused when you restore it. Restart the runner after updating.
- **3D acceleration is gone.** It was experimental, needed a QEMU build kept up by one person, and made every change to starting a VM harder. A VM that had it on now starts with its normal display; nothing else about the VM changes. On a Mac where you installed that QEMU: `brew uninstall qemu-virgl`. Restart the runner after updating.
- **App server:** search a list of 17 Docker apps, such as Jellyfin, Nextcloud and Home Assistant, pick the ones you want, and get a Linux server that installs them by itself. They open with one tap from the Machines page. Restart the runner after updating.
- **The pages of an app server load every time.** On a Mac, QEMU has room for one waiting connection, and a browser opens several, so Jellyfin or Portainer often didn't load. Now StackMini's runner takes the connections and hands them on. Restart the runner after updating, then turn an app server that is on off and on again.
- **Moving a running VM to another Mac is gone** (live migration). It was experimental and never tried between two real Macs, and starting, stopping and scheduling VMs all had to allow for it. To take a VM to another Mac, shut it down and use **Export**, or restore a backup there. Finish a move that is going on before you update. Restart the runner after updating. The last version with it is commit d47093d.
- **The app list is shorter:** 17 apps instead of 52, so each one can be kept working. An app server you already have keeps all its apps running; one that left the list no longer shows on its **Apps** card, but its address still works.
- **Updates of Linux machines:** see on a machine's page how many are waiting, and install them with one tap, with a snapshot first. For systems with apt or dnf that have the guest agent. Nothing is restarted for you. A machine that is still going through its first start says so, instead of "Up to date".
- **Installing Linux updates no longer says it failed** when a small update restarts the machine's guest agent right away. The updates themselves went on; StackMini stopped following them.
- **Suspend a machine by itself** when it did nothing for 1 to 12 hours, under **Schedule** on its page. Off by default.
- **Start order:** choose which machines start first, and how long the next ones wait, when several start with the Mac or as a tag. They shut down the other way round.
- **Storage page:** what your machines, snapshots, backups and images take up, biggest first. Open it from the **Host** page.
- **Saved commands:** keep a command and run it again on one or several machines.
- **Small fixes:** the runner's name in the top bar of a phone ends in "…" when it's too long, the buttons of a file check sit at the edge, and the harmless test file works on Ubuntu 26.04 too.
- **A new, cloned or restored machine no longer gets a port that another program on the Mac has.** It couldn't start then, for example when something else used port 2222, which the first machine gets for SSH.
- **Protect a machine:** tick **Protect this machine** under **Danger zone** on its page, and it can't be deleted, forced off, reset or put back to a snapshot until you untick it.
- **Web pages of a machine:** add a port or an address on its page, and it opens with one tap from the Machines page.
- **Notes on snapshots,** such as "before the big update".
- **The activity list says which settings changed,** from what to what. Notes and passwords are never shown there.
- **Sort the Machines page** by name, by which ones run, by what you used last, or by memory or disk size. Favourites stay at the top.
- **A copy of a VM no longer takes over its jobs.** A VM cloned, or made from a template, while the original was being exported said "being exported" for good, so it could never start.
- **Space inside a machine:** its page shows how full its drives are, the Machines page marks one that's nearly full, and an alert can tell you. Needs the guest agent. Restart the runner after updating.
- **Health check:** get an alert, or a restart, when a machine stops answering. It's on a machine's page and off by default, and the Machines page marks one that doesn't answer.
- **The health check notices a machine that hangs.** StackMini's own readings of memory and free space could hold the silent guest agent each time the check looked, so it could think the machine was only busy, for ever. Restart the runner after updating.
- **A VM no longer hangs at its next restart after a live snapshot.** On Apple chips QEMU has a bug: once a running VM's memory was saved (a snapshot by hand or an automatic one), the VM came back from a restart with a black screen, also when Windows or Linux restarted by itself for an update. StackMini now turns such a VM off and on again when it restarts, which takes a few seconds longer. A VM that already had a live snapshot before this update needs to be shut down and started once. Restart the runner after updating.
- **A VM that was on when the Mac shut down stays off afterwards**, unless it's set to start by itself. After a live snapshot, StackMini took the Mac's shutdown for a restart of the VM and would have started it again. Restart the runner after updating.
- **Sandbox runs that were waiting keep their order** when the runner restarts. The newest went first. Restart the runner after updating.
- **The activity list no longer misses an entry** after one was cut off by a crash or a full drive.
- **The times on the Schedule card are no longer cut off** in a narrow window.
- **Network traffic** in the usage graphs, for machines with the guest agent.
- **Power cut:** StackMini can suspend your machines when the Mac runs on a battery or UPS, and start them again when the power is back. It's on the **Host** page and off by default.
- **Fewer "Cannot reach the VM runner" errors:** Docker now and then loses a request to the Mac. StackMini now keeps its connections open instead of making a new one each time, and a question that gets no answer within 2.5 seconds is asked again. Restart the runner after updating.
- **The logs say why the web app couldn't reach the runner:** the web app's log names the reason, and the runner's log says when it stood still or was slow to answer. Restart the runner after updating.
- **Metrics** for Prometheus, Grafana and Home Assistant at `/api/metrics`.
- **Going back to a snapshot with memory can no longer lose your current disks.** If the VM's hardware settings had changed since the snapshot, its memory couldn't be loaded, but the disks had already gone back, while StackMini said they were unchanged. On a VM that was on, it also stayed stopped without saying so. Now the disks are put back as they were just before, and the message says whether the VM was turned off. Restart the runner after updating.
- **Changing the password of an encrypted VM is safer.** If the TPM (Windows 11) couldn't change over, the disks already had only the new password while StackMini said it had failed, and the VM didn't start any more. Now the old password is removed last, and keeps working when the change fails. Restart the runner after updating.
- **Timer:** suspend, shut down or start a VM in half an hour to 12 hours, on its page under **Schedule**, or on a phone from **⋯** on the Machines page.
- **Favourites:** tap the star on a machine to keep it at the top of the Machines page.
- **Activity:** see what happened to your machines, when, and who did it. There's a card on each machine's page and on the **Host** page, and a page with everything that you can search.
- **Back up or snapshot a tag's machines together,** next to starting and stopping them.
- **Automatic snapshots:** daily or weekly, keeping only the last few, on a machine's page under **Snapshots**. Off by default, and yours are never deleted.
- **The installer waits for the old runner to end** before it starts the new one. Before, it could stop with "Bootstrap failed: 5" and leave StackMini without a runner until you ran it again.
- **Scheduled backups that take longer than a minute were made twice,** right after each other. That took twice the time, and the second one pushed an older backup out. Now there is one.
- **A scheduled backup isn't skipped any more** when the VM was busy at that moment, or when the runner restarted or didn't answer for a while. It is tried again every minute for an hour, and only then counts as failed.
- **macOS VMs: safer restore and delete.** Restoring a snapshot deleted the VM before the restored one took its place; if StackMini stopped right then, the VM couldn't start any more. The old one now stays until the restored one is there. If Tart can't delete a VM or snapshot, StackMini says so instead of forgetting it while its disk still takes up space. Restart the runner after updating.
- **Downloads and uploads to the image library no longer fill the drive your VMs are on.** They stop when less than 2 GB is left there. Unfinished files that a restart of the runner left behind are deleted, and the same image can't be uploaded twice at once. Restart the runner after updating.
- **Sandbox runs and file checks clean up after themselves.** Restart the runner after updating.
  - A VM kept from a sandbox run came back on the Machines page seconds after you deleted it, without its disk, and then couldn't be restored from Recently deleted.
  - If the runner stopped just as a run or check ended, its throwaway VM stayed behind, still running and not listed anywhere. It's now removed when the runner starts.
  - A template could be deleted or turned back into a VM while a file check was using it.
  - A full drive during a run could stop the runner.
- **Easier on a phone:** a machine's page, Settings and Sandbox have a strip of buttons under the top bar that jump to each card, so you no longer scroll through everything. After you change a machine's settings, **Save changes** stays in sight until you save or discard them, on a computer too. The Machines page shows your first machine without scrolling, and a tap on a button is no longer lost when the list refreshes at that moment.
- **On a phone, the buttons that jump to a card** sometimes stopped short of it, when a card above was still loading. They now end at the card.
- **Suspend and live snapshots no longer fill the drive your VMs are on.** A live snapshot needs room for the VM's memory plus 2 GB, and says so if that's missing. A suspend that would leave less than 1 GB stops, and the VM goes on. A suspend that took longer than 5 minutes could freeze the VM afterwards; it now goes on properly. Restart the runner after updating.
- **Moving a running VM to another Mac survives a restart of StackMini.** Restart the runner on both Macs after updating.
  - If StackMini restarted halfway (an update, for example), a VM with autostart could be started here while it already ran on the other Mac. It now waits for how the move ended, and the old copy never starts by itself.
  - If the runner restarted during the last step, the VM stayed frozen. It now goes on, and what the move left behind is cleaned up.
  - The other Mac told you to delete the VM that was arriving. Its page now has **It has arrived** and **Stop waiting** for when a move was interrupted.
- **Start again after a crash:** tick **Start again by itself if it crashes** in a VM's settings. If its QEMU dies, StackMini starts it within about 2 minutes and tells you if alerts are on. It gives up after 3 new starts in an hour. A VM that you shut down, suspend or force off stays off.
- **Safer backups, moves and encryption.** Restart the runner after updating.
  - **Backing up a running VM with several disks** copied them one after the other, so in the backup they could be minutes apart. Files that span disks (LVM, a database and its log) could be broken after a restore. All disks are now copied as they are at one moment. The copies need more room while the backup is made. Make a new backup of such VMs.
  - **Backups, clones, exports, imports and new disks no longer fill the drive your VMs are on,** which would freeze them. They stop when less than 2 GB is left there (compacting: 512 MB). A restore first checks that there's room.
  - **Moving a VM to another drive, compacting, encrypting:** the new copy is now really on the drive before the original is deleted, so a power cut or an unplugged drive can't lose both.
  - **Encrypting or decrypting** changed the TPM first and the disks later. If the runner stopped in between, Windows couldn't use its TPM any more. Now both change at the end.
  - **A backup cut off by a restart of the runner** left its half-made files behind, and QEMU went on writing them. The VM's next backup cleans up.
  - **An export to a full drive** could hang, and the VM couldn't be started until the runner was restarted. A drive that's unplugged while you download from the image library no longer stops the runner, and one missing file no longer hides the whole library.
  - **The list of backups failed to load** when the backup folder held something that can't be opened, as the top folder of a drive does.
- **A VM frozen by a full drive says so.** QEMU freezes a VM when its disk can't be written, and the page kept calling it Running. It now shows **Frozen: drive full** with what to do, and sends an alert if those are on. Free some space and click **Resume**: the VM carries on where it was. Restart the runner after updating.
- **Safer VMs: fixes from a full review of the code.** Restart the runner after updating.
  - **One job at a time per VM.** A VM could be started while it was being moved, compacted, encrypted, backed up or cloned, or started twice at the same moment, which could lose what it wrote to its disk. The second job is now refused with a message that says what the VM is busy with.
  - **Resuming a suspended VM that takes long to load** could leave the saved memory behind. Loading it again later would have damaged the VM's files. It now waits, and the saved memory is gone before the VM runs. A VM caught halfway by a runner restart is put right when the runner starts.
  - **The list of VMs** started empty when its file couldn't be read, and the next change saved that over it. StackMini now keeps a copy from before each change and uses it, and never overwrites a list it can't read.
  - **Moving, cloning or compacting a big VM** no longer fails in the page after 5 minutes while it carries on underneath. Uploads that take longer than 5 minutes work too.
  - **Live migration:** when the other Mac's last answer got lost, the VM that had just arrived there was deleted. It is now asked again and never deleted.
  - **A restart during a move** told you to delete the VM. A VM that can't be turned off is no longer deleted, and one that can't be put in Recently deleted stays where it is.
  - **Security:** a broken request or console connection could stop the runner or the web app. Imported disk images can no longer pull in other files from the Mac.
  - Smaller: after the Mac restarts, another program can't be mistaken for a VM; cancelling a download from a VM no longer blocks its guest agent; copies of VMs get their own Remote Desktop port; a full copy of a linked clone no longer counts as linked.
- **A tag's machines together:** pick a tag on the Machines page to start, suspend or shut down all its machines at once. It asks first, goes on when you close the page, says what didn't work, and never forces a machine off.
- **Run a command on several machines** and see the results side by side: **Run a command…** on the Machines page. It uses the guest agent (sh on Linux, PowerShell on Windows). Not for isolated or macOS machines, and only from a signed-in browser. Restart the runner after updating.
- **Usage history:** a VM's page shows its CPU, RAM and disk over the last 24 hours or 7 days, and the **Host** page shows the Mac's CPU and RAM. Point at a graph, or drag a finger along it, to read a moment. It starts filling after this update.
- **The Mac stays awake while a VM runs.** On by default, with a switch on the **Host** page. The screen can still turn off, and on battery the Mac sleeps as usual. Restart the runner after updating.
- **Alerts on your phone:** turn them on in **Settings → Alerts** and get a message when a VM crashes, a scheduled backup, start or stop fails, a drive has less than 20 GB left, or the runner is offline. They go through the free ntfy app, your own ntfy server, or a webhook. Off by default. Restart the runner after updating.
- **Quick switcher:** press **⌘K** (Ctrl+K on Windows and Linux) on any page, or tap the magnifier at the top on a phone, and type part of a machine's name. Enter opens the console of a running machine, or the page of one that's off. Add an action to do it from there: `dev start`, `win remote`, `lab shut`. The machines you used last come first, and pages are in the list too. Force off isn't offered.
- **Schedule:** a VM can start, and suspend or shut down, by itself at times you choose on its page, on the days you pick. Off by default. Nothing is forced off, a VM that's being backed up is left running, and a time missed by more than 10 minutes is skipped. The Machines page shows the times on the VM's card.
- Fix: **the mouse on Windows 95, 98 and Me** drifted away from the pointer in the console, so taps and clicks landed somewhere else. Windows 9x doubles faster mouse moves and loses some that arrive together. The runner now sends moves it follows exactly, and presses buttons only when the pointer is there. Restart the runner after updating.
- Fix: **the console's sound stopped after you left it.** It now comes back when you return from another app, and a console you open again has sound from the first tap if you had it on. On an iPhone it also plays in silent mode, like a video does.
- Fix: **file checks got stuck at "Booting"** with a Windows test template. Windows' Fast Startup only hibernates it at shutdown, so the guest agent never answered in the copy. New Windows on ARM VMs with a local account now turn Fast Startup off, and the test template's check stops you if it's on. Also fixed: **Make test template** did nothing for a VM that had been one before, and **Check a file** didn't offer a new template until you reloaded the page. Restart the runner after updating.
- **An imported Windows 98 disk sets up its new hardware by itself.** It used to ask about every device with a wizard of its own. Choose **Windows 95, 98 or Me** when you make the VM; the first starts then look like the end of Windows Setup. Only the VM's own copy of the disk is changed, never the image in the library. Restart the runner after updating.
- Fix: **pages could be wider than a phone's screen** when a folder path was long, and a VM's page was too wide on larger phones and small tablets. A VM's cards now sit under each other up to 900 px.
- Fix: **Shut down on a macOS VM pulled the plug**, and files saved seconds before could be lost. It now asks macOS to shut down, like the power button: macOS shows a question in the console, and you click **Shut Down** there. **Force off** still turns it off at once. Restart the runner after updating.
- Small fixes for Linux VMs with Rosetta: the console no longer calls them macOS VMs, and the log that holds the console's password can only be read by your account. The README says how to spot switched-off IPv4 forwarding, the reason for no IPv4 internet on NAT in our test, and how to switch it on. Restart the runner after updating.
- **The page says when it loses its connection.** When StackMini stops answering (no network, the Mac asleep), the page used to keep showing the old status, or replace the machines with "Failed to fetch". It now keeps what it showed, says that it may be out of date, and carries on by itself when StackMini is back. The runner's state at the side or top of the page now updates by itself too.
- Fix: **opening another page before the first one had loaded** could draw the old page over the new one, or leave the new one half filled in.
- **Windows 95, 98 and Me.** New choice under **Windows version**: an older PC with only the hardware they know (IDE disk, AMD PCnet network, Sound Blaster 16, PS/2 mouse, 1 vCPU, at most 512 MB). Tested with an imported Windows 98 SE disk. **Windows version** is now also in a VM's settings, so a disk imported as the wrong version can be fixed without importing it again. Restart the runner after updating.
- Fix: **Remote Desktop could be silent on an iPhone.** Sound now wakes on any tap, including on the desktop and the key row, and after another app or a call paused it. It also plays in silent mode, like a video does; music from other apps pauses while Windows plays sound. New: **Test sound** in the session menu beeps from the page and says whether Windows is sending sound.
- Fix: **the key row above the iPhone keyboard did nothing in Remote Desktop.** Tapping Esc, Tab, Ctrl or an arrow closed the keyboard before the key was sent. Keys now go to Windows and the keyboard stays open. Tapping **win** opens Start; hold it to use it with the next key (Win+R). The desktop also no longer shrinks for a moment when the keyboard closes in Brave.
- Fixes from a full test of the page on real VMs. Restart the runner after updating.
  - **Live backups missed files saved in the last half minute.** Linux keeps new files in memory for a while, so in a restored backup they were missing or empty (a package installed just before the backup was broken). The runner now has a Linux VM write its files to disk first, through the guest agent.
  - **Templates:** a template could be erased, or turned back into a VM, while a linked clone of it was in Recently deleted, which would have made that clone impossible to restore. Now it's refused, and a linked clone can only be restored when its template is there.
  - **Console Reconnect** started an endless loop of new connections, one every 8 seconds.
  - **Pasting or typing long text** into a VM (over about 150 characters) lost keys or left one stuck. It now waits between keys, about 40 characters a second.
  - **Linux text console:** following the window hid the last lines, with the prompt. Quick Create VMs now keep their own size unless you pick another.
  - **Fake internet:** names didn't resolve (INetSim's DNS server doesn't work on Ubuntu 24.04) and the web server had no pages. dnsmasq now answers names, every web address gets a page, and the helper no longer takes 2 minutes to start. Delete an existing `fake-internet` helper and set it up again.
  - **Layout:** table headers line up with their columns again, a VM's page no longer scrolls sideways on a phone, and the sign-in-with-a-code card has its gap and a normal **Look up** button.
  - Smaller: starting a locked VM no longer leaves a "last start failed" note, an isolated VM says so on its page and its console has no USB button, view-only share links don't suggest changing the VM's settings, and guest agent errors no longer name folders on the Mac.
- Fix: **VM cards keep a steady layout.** The disk figure and the **Details** button used to drop to a line of their own, depending on the card's width and the numbers. CPU and its graph are now always on one line and RAM and disk on the next, and the buttons stay on one row: when they don't all fit, the less used ones (such as **Pause** and **Force off**) are under **⋯ More**.
- Fix: **a VM's card could show more RAM than the VM has** (24.8 GB for a 16 GB VM). macOS counts memory twice when both the VM and QEMU use it. The card now shows what the VM's own system reports, such as **RAM 6.2 of 16 GB**, when the guest agent answers. Without it, the card shows the Mac's figure as **up to**, never above the VM's size. If QEMU holds far more than double counting explains, the card says so. Restart the runner after updating.
- **Remote Desktop is made for phones.** The desktop takes the phone's shape, with a small floating bar for zoom, the session menu and the keyboard. Drag the bar along the top or side edges. The menu switches between mouse pointer and touch, and has Start, Switch apps, Ctrl+Alt+Del, Back to StackMini and Disconnect. The keyboard comes with a row of keys phones lack, and opening it slides the desktop instead of shrinking it. Computers with a mouse are unchanged. The console's pinch zoom also keeps its edges right now.
- **USB drives on a Mac:** the app and README said to eject a drive and attach it again, but macOS keeps its driver on an ejected drive, so **Attach now** still failed. They now say what works: turn on USB capture, eject the drive, tick **At every start** and restart the VM. Restart the runner after updating.
- Fix: **a bridged Linux VM with Rosetta stayed on "looking for IP…"** when macOS hides its ARP table from the runner. StackMini now also asks your router for the VM by name; if it still finds no address after 3 minutes, the VM's page says where to look. An address the VM doesn't answer on is shown as **(not answering)**. Restart the runner after updating.
- **Browser Remote Desktop freezes:** when a session ends (guacd's "User is not responding", a dropped network), the page now says it disconnected and shows the sign-in form again instead of a frozen picture. Connecting again closes the old connection first, so keys no longer go to old connections. Pictures come as PNG or JPEG only (WebP left out while freezes are looked into).
- **Windows on ARM installs the guest agent by itself.** A new Windows on ARM VM with a local account gets the x64 QEMU guest agent at first sign-in (the virtio-win MSI can't install on ARM64, so the drivers disc carries it plus a script that unpacks it and makes it a service). Remote Desktop's certificate pinning, file copy, the IP address and clean shutdown then work without manual steps.
- Fix: **browser Remote Desktop had no sound.** The runner's handshake with guacd now lists the sound formats the page plays (raw PCM), and the page wakes the browser's audio on your first click or key press. Restart the runner after updating.
- Fix: **Windows 10 with "Local account"** stopped at once in Setup ("Windows cannot read the <ProductKey> setting from the unattend answer file"). The answer file now leaves an empty product key that Setup always asks for, so Setup opens on its usual product key page.
- Fixes from a full Windows 10 x64 install: **Type it into the VM** and **Paste** type more slowly on emulated VMs (x86-64 on Apple Silicon), which dropped and repeated characters; the console's display hint no longer talks about Windows on ARM's ramfb on x86-64 Windows (it points to Windows' own Display resolution); and picking Microsoft's `Win10_…_x64v1.iso` in **New machine** now switches the CPU to x86-64.
- **Remember the Windows password for Remote Desktop** (macOS): tick **Remember password in this Mac's Keychain** on the sign-in page. Next time the page offers **Connect as …** and **Forget saved password**. It's kept in your login Keychain (`StackMini-RDP`), never in a file or log, removed when the VM is deleted permanently, and share links never use it.
- **Allow Remote Desktop from my network** (Windows VMs, off by default). A switch on the Remote Desktop card also opens the VM's forward on the Mac's home-network address (the first private Wi-Fi or Ethernet address, never `0.0.0.0`), so RDP apps on your other devices can connect. The card shows the address and port, and warns that Windows' password and NLA are then the only protection. It opens and closes at once on a running VM (through QEMU's monitor) and is in `audit.log`. Turning Remote Desktop off turns it off too.
- **Remote Desktop in the browser:** signs in to Windows through guacd (it needed a writable home folder), shows the wallpaper, and resizes by reconnecting at the new window size. Share links with console or full-use access get a **🖥 Remote Desktop** button; the guest signs in with their own Windows account, view-only links can't, and revoking the link disconnects it.
- **Guest passwords are no longer stored in plain text.** A password set for a Quick-create or cloud-init VM is kept only as a SHA-512 crypt hash (what Linux stores in `/etc/shadow`), and the API never returns it (`cloudInit.hasPassword` instead). Passwords saved by older versions are hashed when the web app starts. After updating, restart the runner too, so it writes the hash into new VMs.
- **Security review** ([SECURITY-REVIEW.md](SECURITY-REVIEW.md)). Fix: a WebSocket request with a junk `Origin` header (such as `null`) or a malformed cookie stopped the web app, without a login. New: a Content-Security-Policy on every page (only StackMini's own scripts run, no framing). Changing `ADMIN_PASSWORD` now signs out every browser. On macOS the web container runs as an unprivileged user with a read-only filesystem (rebuild with `docker compose up -d --build`).
- **Share links get the full console:** the link opens the same console page as yours (on-screen keyboard and key row, touch modes, Ctrl+Alt+Del, Type clipboard, shared clipboard, sound, screenshot and recording), limited by what the link allows. New **Allow file transfer** option for console links adds the Files panel; it's checked on the server, and uploads and downloads are in `audit.log`. View-only links get the picture only: the server also stops the VM's clipboard from reaching them.
- **Share links:** let someone use one machine's screen from a link, for 30 minutes to 30 days, without your login. View only, console, or console plus start/stop/restart; optional max opens and a label; a QR code to scan. Guests see only that machine; view-only input is dropped on the server; revoking or expiry disconnects at once; links are stored as hashes and every step is in `audit.log`.
- macOS VMs: a **no network** tag and hint when a NAT VM has had no address for 3 minutes (a VPN app such as NordVPN can block the Mac's DHCP server). README explains it.
- **New name: StackMini.** The app, page title, Home Screen name and docs now say StackMini (was VM Manager); the GitHub repository is `StackMini`. The data folder, `VMM_*` settings, the runner's service name and file names stay the same, so nothing needs migrating.
- **ISO catalog:** Ubuntu 26.04 LTS (server for ARM64 and x86-64, desktop for x86-64, and the cloud image for Quick create). Fix: the catalog picks the newest point release (26.04.1 over 26.04); the digits in `arm64` used to count as a version.
- **Express 5 and Node 26:** the web server runs on Express 5 and the web container on Node 26 LTS.
- **Recently deleted:** deleting a VM moves it to a trash for 7 days (a rename on the same drive, so it's instant) instead of erasing it. Restore or erase it in **Settings → Recently deleted**, which also shows how much space it uses; the runner erases items older than 7 days at start and daily. **Delete permanently** in the delete dialog (or `DELETE /api/vms/:id?permanent=1`) still erases right away. macOS (Tart) VMs are always deleted permanently.
- **Audit log:** deletes (to the trash and permanent), restores, live migrations that delete the source, snapshot rollbacks and deletes, extra-disk removals and backup deletes are logged to the web log and to `audit.log` in the data folder, with the VM, the time and who did it (web session or API token name, and IP).
- **Windows local account:** new Windows VMs can skip the Microsoft account. **Local account (skip Microsoft account)** in the create form (on by default) adds an `autounattend.xml` to the `VMM-DRIVERS` disc that creates a local administrator (name and optional password), names the computer after the VM and hides the online account and Wi-Fi screens; the other Setup screens stay interactive. Only the name is saved in the VM list.
- Fix: the `VMM-DRIVERS` disc could not be built on a Mac: virtio-win.iso stores the Windows 11 driver files as hard links to the Server 2025 copies, so extracting only the Windows 11 folders failed and Setup had no network driver. The link targets are now extracted too.
- Fix: the console's **Type clipboard** and **Paste** now press Shift for capitals and symbols such as `:` (`start ms-cxh:localonly` arrived as `start ms-cxh;localonly`).
- Fix: OVAs packed with macOS `tar` no longer show its hidden `._` metadata entries as files.

## 4.2.0

- Fix: **Windows has network during setup.** Windows has no driver for QEMU's VirtIO network card, so OOBE stopped at "Let's connect you to a network". The first Windows VM now downloads the VirtIO drivers ISO into the library, and while a Windows VM boots its installer VM Manager attaches a `VMM-DRIVERS` disc with that CPU's drivers in a `$WinPEDriver$` folder, which Windows Setup loads and installs by itself (built with `hdiutil` on a Mac, `xorriso` or `genisoimage` on Linux). If the drivers ISO is missing, starting the VM says so.
- **Phone experience**, modelled on mobile apps for Proxmox and on mobile VNC viewers:
  - Installable to the home screen (web app manifest and icons). In the installed app, pull down to refresh.
  - Bottom tab bar on phones, with icons; the top bar shows the runner status and Sign out.
  - Button rows with four or more actions keep the main two and put the rest in an iOS-style **⋯ More** action sheet.
  - Tables (API tokens, backups, images, sandbox runs) turn into one card per row, each value labelled.
  - Console: a compact top bar with **⋯** for the rest of the controls; **mouse mode** (trackpad: drag moves the pointer, tap clicks, double-tap-drag drags, two-finger tap right-clicks, two-finger drag scrolls) and **touch mode** (tap where you touch, hold to right-click); **pinch to zoom** and pan with a one-tap zoom reset; a gesture tip the first time.

## 4.1.0

- **Encryption:** encrypt a QEMU VM's disks (LUKS, AES-256-XTS) and TPM state (AES-256) with a password. Locked VMs ask for it when they start; the runner keeps it in memory only until **Lock** or a restart. Change the password or remove the encryption later. Backups and full clones stay encrypted. Encrypted VMs can't be suspended, take live snapshots, be templates or have linked clones.
- **Live migration:** move a running QEMU VM to another Mac running VM Manager without shutting it down. Disks are mirrored over NBD and memory follows with QEMU's migration, both over TLS with a one-time key. On failure the VM keeps running where it was. New API: `POST /api/vms/:id/migrate`, `POST /api/migrations/incoming`, `/finish`, `/abort`.
- **Multiple network cards:** up to 4 per VM, each with its own mode (NAT, bridged, internal network), model and MAC.
- **Multiple monitors:** up to 4 on the VirtIO GPU, each extra one in its own console window.
- **CPU limit** (execution cap, changes live) and **low CPU priority**.
- **Snapshots for macOS VMs:** instant APFS clones in Tart's storage.
- **📁 Browse buttons:** every field that takes a folder on the Mac opens a folder picker (drives, home folders, new folder), and **Move…** uses it too.
- Fix: **Windows 11 on ARM passes Setup's TPM 2.0 and Secure Boot checks.** QEMU on Apple Silicon aborted when given a TPM (HV_BAD_ARGUMENT from the TPM's PPI memory region, qemu-project/qemu#4663), so ARM VMs started without one; the TPM now starts with PPI turned off. ARM Windows VMs also boot Secure Boot firmware with Microsoft's keys enrolled (edk2 from Ubuntu's `qemu-efi-aarch64`, bundled in `runner/firmware/`), because the firmware QEMU ships for ARM has no Secure Boot. A **Secure Boot** checkbox in Hardware turns it on or off for any ARM VM; switching keeps the old UEFI settings aside and restores them if you switch back.
- Fix: **Windows setup no longer drops to the UEFI shell.** Windows install discs wait a few seconds for "Press any key to boot from CD or DVD" and otherwise skip to the empty disk and then the shell. While a new Windows VM (empty disk) boots from its installer disc, VM Manager now presses the key for you, and stops as soon as Setup starts loading.
- **Wrong-CPU installer discs are caught:** starting a new VM from an ISO made for the other kind of CPU (for example an x64 Windows ISO on an Apple Silicon VM) now explains the problem instead of ending in the UEFI shell. VM Manager reads the disc's UEFI boot image to tell.
- README: "Like Proxmox, but for Mac minis" tagline and a **Why VM Manager** section.
- Fix: Tart moved to the `openai/tools` Homebrew tap, so the installer's `brew install cirruslabs/cli/tart` failed. The installer and the app's hints now use `brew install openai/tools/tart`.

## 4.0.0

- **Storage locations:** choose the default folder for new VMs and the image library folder (ISO downloads, uploads, exported appliances) under Settings. Optionally move the library's files to the new folder. Folders on external drives work; a folder that isn't available is reported clearly.
- **Per-VM location:** create, clone, deploy, import or restore a VM into a folder of your choice, and **move** an existing VM to another folder or drive. Linked clones keep finding their template.
- The image library is now kept by the runner (which can reach any folder on the host); the web app talks to it. Library files can be downloaded to the browser.
- **Live snapshots:** take a snapshot of a running QEMU VM, memory included. Restore it on the running VM, or start a shut-down VM from it. Snapshots can be deleted while the VM runs.
- **Appliances:** import `.ova` files from VirtualBox, VMware and VM Manager (disks converted straight out of the `.ova`), and export VMs as `.ova` (OVF 1.0, streamOptimized VMDK).
- **Networking:** internal networks between VMs (no root needed), "not connected", and plugging or unplugging the network cable of a running VM.
- **Compact disks**, **boot menu at start**, and **screenshots and screen recording** in the browser console.

## 3.8.1

- **Fix: VMs wouldn't start on a Mac.** QEMU was given `-name …,process=…`, which only works on Linux, so every start failed with "Change of process name not supported by your OS". Commas in VM names are now escaped too.
- **Fix: a failed first start no longer shows as "Setup failed".** The VM was made, so Start stays available and the error shows as "Couldn't start" until the next successful start. VMs left stuck by the bug above are repaired when the web app starts. Start errors when creating from **New machine** are no longer swallowed.
- **Fix: Windows on ARM VMs with a TPM failed to start under Apple's hypervisor** (`tpm-tis-device`: `HV_BAD_ARGUMENT`). They use `tpm-crb-device` where QEMU has it; otherwise they start without a TPM and say how to bypass Windows setup's TPM check.
- **Fix: suspending an ARM VM on a Mac crashed QEMU** (Objective-C fork-safety abort in Hypervisor.framework after `-daemonize`), and the runner then waited forever. QEMU now runs with `OBJC_DISABLE_INITIALIZE_FORK_SAFETY=YES`, and QMP commands fail at once when QEMU exits. If you use USB capture, run `./runner/scripts/enable-usb-capture-macos.sh` again to update the root helper.
- A clearer message for names with characters that aren't allowed.
- **Works on iPhone.** The dashboard fits phone screens (swipeable tabs, full-screen dialogs, no zoom when typing), and the console has a **⌨️ Keyboard** button with a row of keys phones lack (Esc, Tab, Ctrl, Alt, Win, arrows, F1–F12). Add it to the Home Screen from Safari to run it full screen.

## 3.8.0

- **AI test sandbox:** run a command on a project in a disposable linked clone of a Linux template and get passed/failed with the exit code. The project comes from a folder on the host (packed without `node_modules`, virtualenvs and caches, copied in through the guest agent) or a Git URL cloned in the guest. Runs are queued (2 at once by default, `VMM_SANDBOX_PARALLEL`), have a time limit, can be cancelled, and survive a runner restart (interrupted runs are marked and their VMs deleted).
- Sandbox VMs get no shared folders, clipboard, USB, sound or port forwards. **No internet** mode uses QEMU's `restrict=on` user networking, which also blocks the host and LAN.
- **Keep the VM** never, on failure, or always: kept VMs appear on the Machines page, tagged `sandbox`.
- **Sandbox page** in the web UI with a live log, re-run and cancel; REST API under `/api/sandbox`.
- **`scripts/vmm-sandbox.mjs`:** a dependency-free CLI for AI coding tools (Aider's `--test-cmd`, Continue, scripts, git hooks). Streams the log and exits with the command's exit code (124 timeout, 125 sandbox error, 130 cancelled); Ctrl+C cancels the run.
- A template used by a running sandbox can't be deleted or turned back into a VM.

## 3.7.0

- **Pause and resume** QEMU VMs in memory, from the dashboard or the VM page.
- **Suspend to disk:** saves the VM's memory and device state to a file (QEMU migration to `file:`) and stops it; Start loads it and the guest carries on. Refused, with a clear message, if the VM's hardware changed since; **Discard saved state** boots it fresh. While suspended, hardware, disc and disk changes are blocked.
- **Change discs while running:** both CD drives always exist (empty when no disc is in them), and discs are inserted, swapped or ejected live through QMP. Changes are remembered for the next start. A second CD drive is now available for every QEMU VM, not just Windows.
- **Extra disks:** up to 8 more disks per QEMU VM (`disk-d1.qcow2`…), empty or copied from a library image, growable. Included in snapshots, clones, linked clones, templates, backups (live and offline) and restores, and in disk usage.
- **Tags** on VMs, shown on dashboard cards; a dashboard **search** box (name, notes, tags, OS, IP, status) and tag filter chips. Notes (up to 10,000 characters) show on the cards.
- Fix: saving the VM settings form no longer puts back a disc changed in the Drives card.

## 3.6.0

- **Login limit:** 5 wrong passwords from one address in 15 minutes lock that address for a minute, doubling up to 15 minutes; a flood from many addresses pauses new logins for everyone. Locked attempts get `429` with `Retry-After`, and wrong attempts are logged.
- **This Mac only:** `WEB_BIND=127.0.0.1` makes the web UI reachable only from the Mac (port binding on macOS, `LISTEN_HOST` on Linux).
- **HTTPS:** `HTTPS=on` serves the UI over HTTPS with a self-signed certificate for `localhost` and `TLS_HOSTNAMES`, made once and remade when the names change or it's about to expire. Or bring your own with `TLS_CERT` and `TLS_KEY`. The certificate's SHA-256 fingerprint is logged at start.
- `TRUST_PROXY` for running behind a reverse proxy.
- `setup.sh` adds the new settings to existing `.env` files and prints the right address.
- The web container's health check works with HTTPS.

## 3.5.0

- **3D acceleration (experimental)** for QEMU VMs: OpenGL (VirGL) and Vulkan (Venus) for Linux guests, and Vulkan/OpenGL/Direct3D 10–11 or Direct3D 11 (Neptune) for Windows on ARM. Uses the community `milesbuckton/qemu-virgl` Homebrew tap (QEMU + virglrenderer + ANGLE/Metal), installed by `runner/scripts/enable-3d-macos.sh` next to the normal QEMU. On Linux hosts with a GPU render node, stock QEMU provides OpenGL.
- 3D picture in the browser console (`egl-headless`, keeps VNC, thumbnails and console sound) or in a window on the Mac's screen (Cocoa GL, lowest latency, sound on the Mac).
- **Install 3D driver** for Windows on ARM VMs: downloads the test-signed `viogpu3d` driver, verifies its SHA-256 and installs it through the guest agent (test certificate, test signing, no hibernation/Fast Startup, removes `viogpudo`), then restarts Windows. A status check shows whether the driver is running.
- **Force off** now waits for QEMU to exit and kills it if it doesn't within 3 seconds.
- The USB capture wrapper accepts the 3D QEMU and passes the Vulkan driver path through sudo.

## 3.4.0

- **Game controllers**: recognized in USB lists (Xbox, PlayStation, Nintendo and others), shown with 🎮 and listed first, with specific advice when one can't be attached.
- **USB capture (macOS, optional)**: `runner/scripts/enable-usb-capture-macos.sh` installs a root-owned wrapper (`vmm-qemu-capture`) and a sudoers rule. VMs with saved USB devices then start with QEMU as root just long enough to take those devices from macOS (for example wired Xbox controllers, which macOS 15+ drives itself), then run as your user. The USB card shows whether capture is on; `uninstall-macos.sh` removes it.

## 3.3.0

- **USB passthrough** for QEMU VMs: lists the host's USB devices (macOS `ioreg`, Linux sysfs), attaches and detaches them live through QMP (`usb-host` on the xHCI controller), and attaches saved devices at every start. Available from the VM page's **USB devices** card, the console's 🔌 **USB** panel and the API.
- The Linux Docker runner maps `/dev/bus/usb` for USB passthrough.

## 3.2.0

- **Shared clipboard** (text, both ways) using QEMU's built-in SPICE agent endpoint (`qemu-vdagent`), relayed through the VNC console. Press ⌘V or Ctrl+V on the console to paste, or use the 📋 panel. Paste-by-typing is the fallback for guests without tools.
- **File transfer** through the QEMU guest agent: drag and drop or paste files onto the console, and use the 📁 Files panel to browse the VM and download. Never overwrites, and names are made safe for Windows and Linux.
- **Shared folders**: 9p for QEMU VMs (mounted automatically by Quick Create, or **Mount in VM**), and Tart `--dir` for macOS guests. Read-only option. Folders containing VM Manager's data are refused.
- Quick Create always installs `qemu-guest-agent`.
- The runner's tests use a temporary data folder.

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
