// Opens and closes forwarded ports of a running VM, through QEMU's monitor. Ports don't belong to
// the VM's hardware, so one that was suspended can still go on after a change (looseHashes in qemu.js).
import fs from 'node:fs';
import { qmp } from './qmp.js';
import { paths, status, err409 } from './qemu-paths.js';
import { addFront, dropFront, withInnerPorts } from './fronts.js';

const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;
/** { proto, host, guest } with nothing else in it: these end up in a monitor command. */
function clean(list) {
  if (!Array.isArray(list ?? [])) throw Object.assign(new Error('bad ports'), { status: 400 });
  return (list || []).map((f) => {
    if (!validPort(f?.host) || !validPort(f?.guest) || !['tcp', 'udp'].includes(f.proto)) throw Object.assign(new Error('bad ports'), { status: 400 });
    return { proto: f.proto, host: f.host, guest: f.guest };
  });
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

/** Change a running VM's forwards: { add: [{ proto, host, guest }], remove: [same] }. All of `add` or none. */
export async function forwardsLive(id, { add, remove } = {}) {
  const adding = clean(add), removing = clean(remove);
  const p = paths(id);
  if (!status(id).running) throw err409('The VM is not running');
  if (readJson(p.net).mode !== 'nat') throw err409('Only a VM on NAT has forwarded ports');
  if (!readJson(`${p.stateInfo}.next`).loose) throw err409('This machine was started by an older StackMini. Shut it down and start it again once; then its ports can be opened while it runs.');
  const hmp = async (line) => String(await qmp(p.qmp, 'human-monitor-command', { 'command-line': line }) || '').trim();
  const fronts = () => readJson(p.net).fronts || [];
  const saveFronts = (list) => fs.writeFileSync(p.net, JSON.stringify({ ...readJson(p.net), fronts: list }));

  const close = async (f) => {
    const front = f.proto === 'tcp' && fronts().find((x) => x.port === f.host && x.guest === f.guest);
    if (front) {
      dropFront(id, front.port);
      saveFronts(fronts().filter((x) => x.port !== front.port));
    }
    await hmp(`hostfwd_remove net0 ${front ? `tcp:127.0.0.1:${front.inner}` : `${f.proto}::${f.host}`}`);
  };
  for (const f of removing) await close(f);
  const opened = [];
  try {
    for (const f of adding) {
      let at = `udp::${f.host}`;
      if (f.proto === 'tcp') {
        const [front] = await withInnerPorts([{ port: f.host, guest: f.guest }]);
        await addFront(id, front);
        saveFronts([...fronts(), front]);
        at = `tcp:127.0.0.1:${front.inner}`;
      }
      opened.push(f);
      const said = await hmp(`hostfwd_add net0 ${at}-:${f.guest}`);
      if (said) throw err409(`Port ${f.host} couldn't be opened: ${said.slice(0, 200)}`);
    }
  } catch (e) {
    for (const f of opened) await close(f).catch(() => {});
    throw e;
  }
  return { ok: true };
}
