// The command line of a made-up VM, for the tests that check it.
import { buildArgs } from '../src/qemu.js';

export const p = {
  dir: '/d', disk: '/d/disk.qcow2', vars: '/d/vars.fd', pid: '/d/pid', qmp: '/d/qmp', vnc: '/d/vnc',
  serial: '/d/serial', tpmSock: '/d/tpm.sock', seed: '/nonexistent/cidata.iso',
};
export const args = (spec, ctx = {}) => buildArgs({ id: 'abcd1234', name: 'vm', cpus: 2, memoryMB: 2048, ...spec },
  { p, accel: 'hvf', fwCode: '/fw/code.fd', tpm: false, ...ctx }).join(' ');
