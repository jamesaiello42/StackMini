// Copies are only as good as the drive they reached: the system keeps what was written in memory
// for a while, and qemu-img doesn't wait for it. Call these before the original is deleted, or a
// power cut or an unplugged drive just afterwards could lose both.
import fs from 'node:fs';
import path from 'node:path';

const UNSUPPORTED = ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']; // some network drives can't be asked

/** Waits until a file (or a folder and everything in it) is on its drive. Throws if it can't be written there. */
export async function onDisk(p) {
  const st = await fs.promises.lstat(p);
  if (st.isDirectory()) for (const n of await fs.promises.readdir(p)) await onDisk(path.join(p, n));
  else if (!st.isFile()) return;
  const h = await fs.promises.open(p, 'r');
  try {
    await h.sync();
  } catch (e) {
    if (!UNSUPPORTED.includes(e.code)) throw e;
  } finally {
    await h.close();
  }
}

/** Puts a small file in place in one step: on a full drive the one that was there stays, never half a new one. */
function inOneStep(file, make) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    make(tmp);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
export const writeWhole = (file, data) => inOneStep(file, (tmp) => fs.writeFileSync(tmp, data));
export const copyWhole = (src, file) => inOneStep(file, (tmp) => fs.copyFileSync(src, tmp));
