// Imported first by the runner tests, before any runner code: the tests write VMs, ISOs,
// backups and trash into the runner's data folder, so they must never run against the real
// one (~/VMManager by default). ./scripts/check.sh and `npm test` set VMM_DATA_DIR to a
// scratch folder; running `node --test` by hand without it stops here.
import os from 'node:os';
import path from 'node:path';

const dir = process.env.VMM_DATA_DIR ? path.resolve(process.env.VMM_DATA_DIR.replace(/^~(?=$|\/)/, os.homedir())) : '';
const real = path.join(os.homedir(), 'VMManager');
if (!dir || dir === real || real.startsWith(`${dir}${path.sep}`)) {
  console.error('Runner tests need VMM_DATA_DIR set to a scratch folder, not your real VM folder.\n'
    + 'Run ./scripts/check.sh, or `npm test` in runner/.');
  process.exit(1);
}
