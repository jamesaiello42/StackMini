// Who sets a VM's screen size when several consoles are open (a phone and a Mac, say).
// Only one console at a time may ask the VM to change size; the others scale the picture to
// their own window. The first console to connect gets it; it passes on when that console
// closes (to the longest-connected admin console, else the longest-connected share link) or
// when another console takes it over. A share link can't take it from an admin console.

export const CLIENT_RE = /^[a-z0-9]{8,32}$/;

export class SizeOwners {
  constructor() {
    this.vms = new Map(); // vmId -> { clients: Map<client, { kind, shareId, label, conns }>, owner }
  }

  vm(vmId) {
    if (!this.vms.has(vmId)) this.vms.set(vmId, { clients: new Map(), owner: null });
    return this.vms.get(vmId);
  }

  /** A console connected (kind 'admin' or 'share'). A reconnecting console keeps its place. */
  join(vmId, client, { kind, shareId = null, label = '' }) {
    if (!CLIENT_RE.test(client || '')) return;
    const v = this.vm(vmId);
    const c = v.clients.get(client);
    if (c) c.conns++;
    else v.clients.set(client, { kind, shareId, label: String(label).slice(0, 60), conns: 1 });
    if (!v.owner || !v.clients.has(v.owner)) v.owner = client;
  }

  /** A console's connection closed. */
  leave(vmId, client) {
    const v = this.vms.get(vmId);
    const c = v?.clients.get(client);
    if (!c) return;
    if (--c.conns > 0) return;
    v.clients.delete(client);
    if (v.owner === client) {
      const all = [...v.clients.entries()];
      v.owner = (all.find(([, x]) => x.kind === 'admin') || all[0] || [null])[0];
    }
    if (!v.clients.size) this.vms.delete(vmId);
  }

  /** Take the size over; a share link can't take it from an admin console. */
  take(vmId, client) {
    const v = this.vms.get(vmId);
    const c = v?.clients.get(client);
    if (!c) return false;
    const owner = v.clients.get(v.owner);
    if (c.kind === 'share' && owner && owner.kind === 'admin' && v.owner !== client) return false;
    v.owner = client;
    return true;
  }

  isOwner(vmId, client) {
    const v = this.vms.get(vmId);
    return !v || !v.owner || v.owner === client;
  }

  /** What a console needs to know: does it set the size, and who does otherwise. */
  state(vmId, client) {
    const v = this.vms.get(vmId);
    const c = v?.clients.get(client);
    const owner = v?.clients.get(v?.owner);
    return {
      owner: this.isOwner(vmId, client),
      consoles: v ? v.clients.size : 0,
      ownerKind: owner?.kind || null,
      ownerLabel: owner ? owner.label : null,
      canTake: !!c && (c.kind === 'admin' || owner?.kind !== 'admin'),
    };
  }

  /** The share client this id belongs to, if it is one of that share's consoles. */
  shareClient(vmId, client, shareId) {
    const c = this.vms.get(vmId)?.clients.get(client);
    return !!c && c.kind === 'share' && c.shareId === shareId;
  }

  adminClient(vmId, client) {
    return this.vms.get(vmId)?.clients.get(client)?.kind === 'admin';
  }
}
