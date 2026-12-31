// Which of the devices in a running VM is this one, plugged into the Mac?

const kind = (d) => `${d.vendorId}:${d.productId}`;

/**
 * devices: all that are plugged into the Mac. live: what the VM has. Two devices of one kind (two equal
 * sticks) are told apart by the place that StackMini put in the id (runner/src/usb.js). One that is
 * attached at every start has no place in its id: it's taken to be the first that is left.
 */
export function attachedAs(d, devices, live) {
  const same = live.filter((x) => x.attached && kind(x) === kind(d));
  const twins = devices.filter((x) => kind(x) === kind(d));
  if (twins.length < 2) return same[0];
  const byPlace = (x) => same.find((l) => l.id.endsWith(`-b${x.bus ?? 0}-a${x.addr ?? 0}`));
  const found = twins.map(byPlace);
  const left = same.filter((l) => !found.includes(l));
  return byPlace(d) || left[twins.filter((x) => !byPlace(x)).indexOf(d)];
}
