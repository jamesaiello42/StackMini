// Why QEMU can't save a running VM's memory (suspend, live snapshot), in words that say what to do.
const REASONS = [
  [/vdagent/i, "this QEMU can't save the shared clipboard channel (QEMU 10.1 or newer can). Update QEMU, or turn off Shared clipboard under Advanced hardware"],
  [/virtfs|9p/i, 'a shared folder is mounted in the VM. Unmount it in the guest first'],
  [/usb-host|host device/i, 'a USB device from the host is attached. Detach it first'],
  [/usb-audio/i, 'its USB sound device is in the way. Shut the VM down and start it once: from then on this works'],
  [/nvme/i, "this QEMU can't save an NVMe disk, which Windows VMs have (QEMU 11.1 or newer can). Update QEMU, then shut the VM down and start it"],
  [/usb-net/i, "a USB network card can't be saved. Shut the VM down and pick another network card under Advanced hardware"],
];

export const whyNotSaved = (message) => REASONS.find(([re]) => re.test(message))?.[1] || message;
