// The guard for coding assistants (scripts/guard.mjs): which folders they may delete.
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandProblem } from '../../scripts/guard.mjs';

test('guard: scratch folders may be deleted under both names of the temporary folder', () => {
  for (const c of ['rm -rf /tmp/stackmini-scratch', 'rm -rf /private/tmp/stackmini-scratch', 'rm -rf /private/tmp/stackmini-*', 'rm -r "/private/tmp/stackmini-scratch/data"', 'rm -rf web/node_modules']) {
    assert.equal(commandProblem(c), '', c);
  }
});

test('guard: no way out of the temporary folder, and never the whole of it', () => {
  const link = `/tmp/vmm-guard-link-${process.pid}`;
  fs.symlinkSync('/usr', link);
  try {
    for (const c of ['rm -rf /tmp/../Volumes/Mac/VMs', 'rm -rf /private/tmp/../../Users/Shared', 'rm -rf /tmp/$X/data', 'rm -rf /tmp', 'rm -rf /tmp/', 'rm -rf /private/tmp',
      `rm -rf ${link}/lib`, `rm -rf ${link}/li*`, `rm -rf ${link.slice(0, -1)}*/lib`, `rm -rf ${link.slice(0, -1)}*/`, 'rm -rf /tmp/{a,../usr/lib}', 'rm -rf /tmp/*', 'rm -rf /private/tmp/*', 'rm -rf /private/tmpfiles', 'rm -rf /Volumes/Mac/stackmini-scratch', 'rm -rf /tmp/a /Volumes/Mac/VMs', 'rm -rf /tmp/VMManager']) {
      assert.match(commandProblem(c), /is not allowed/, c);
    }
  } finally { fs.unlinkSync(link); }
});
