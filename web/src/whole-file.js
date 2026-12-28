import fs from 'node:fs';

/** Replaces a file in one step, so that a full drive or a power cut leaves the old one as it was. */
export function writeWhole(file, text, { mode = 0o666, before = () => {} } = {}) {
  const tmp = `${file}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd); // on the disk before it replaces the old one, or a power cut could leave an empty file
    } finally {
      fs.closeSync(fd);
    }
    before();
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
