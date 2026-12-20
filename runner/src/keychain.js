// "Remember password" for Remote Desktop: a VM's Windows sign-in, kept in the Mac's login
// Keychain through Apple's `security` tool. Never in a file, never in a log, never in a URL.
//
// The secret never goes on a command line (where `ps` would show it): `security -i` reads the
// add command from stdin, with the secret hex-encoded so no quoting is needed. Reading it back
// with `find-generic-password -w` prints it to our stdout only.
//
// Only the VM's owner uses it (the web app's /api/vms/:id/rdp routes). Share links never do:
// their route never passes useSaved or remember to the runner.
import { spawn } from 'node:child_process';
import { run } from './util.js';

export const SERVICE = 'StackMini-RDP';
const ID = /^[a-z0-9]{1,64}$/;
const NOT_FOUND = 44; // security's exit code when there's no such item

const account = (id) => {
  if (!ID.test(String(id))) throw new Error('bad VM id');
  return `vm-${id}`;
};

/** The stored secret: base64url of {u, d, p}, so it's plain ASCII both ways. */
export function encodeSecret({ username, domain, password }) {
  return Buffer.from(JSON.stringify({ u: username || '', d: domain || '', p: password || '' })).toString('base64url');
}

/** The sign-in from a stored secret, or null when it isn't one of ours. */
export function decodeSecret(text) {
  try {
    const o = JSON.parse(Buffer.from(String(text).trim(), 'base64url').toString('utf8'));
    if (typeof o?.u !== 'string' || typeof o.p !== 'string' || !o.u) return null;
    return { username: o.u, domain: typeof o.d === 'string' ? o.d : '', password: o.p };
  } catch {
    return null;
  }
}

/** The line `security -i` reads to add (or with -U, replace) a VM's item. Only ids and hex in it. */
export function addCommand(id, cred) {
  return `add-generic-password -U -s ${SERVICE} -l ${SERVICE} -a ${account(id)} -X ${Buffer.from(encodeSecret(cred)).toString('hex')}\n`;
}

export function makeKeychain({ bin = 'security', platform = process.platform } = {}) {
  const available = platform === 'darwin';
  const need = () => {
    if (!available) throw Object.assign(new Error("Remembering the Windows password needs the Mac's Keychain, so it's only on macOS."), { status: 501 });
  };

  /** The saved sign-in for this VM, or null. */
  async function load(id) {
    if (!available) return null;
    try {
      return decodeSecret((await run(bin, ['find-generic-password', '-s', SERVICE, '-a', account(id), '-w'])).stdout);
    } catch (e) {
      if (e.code === NOT_FOUND) return null;
      throw Object.assign(new Error("Couldn't read the saved password from the Keychain."), { status: 500 });
    }
  }

  async function save(id, cred) {
    need();
    if (!cred?.username || !cred.password) throw Object.assign(new Error('Type the user name and password to remember them'), { status: 400 });
    const line = addCommand(id, cred);
    await new Promise((resolve, reject) => {
      const p = spawn(bin, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', reject);
      p.on('close', resolve);
      p.stdin.end(line);
    });
    // `security -i` doesn't report a failed command in its exit code: read it back to be sure
    const back = await load(id).catch(() => null);
    if (!back || back.username !== cred.username || back.password !== cred.password || back.domain !== (cred.domain || '')) {
      throw Object.assign(new Error("Couldn't save the password in the Keychain."), { status: 500 });
    }
  }

  async function forget(id) {
    if (!available) return;
    try {
      await run(bin, ['delete-generic-password', '-s', SERVICE, '-a', account(id)]);
    } catch (e) {
      if (e.code !== NOT_FOUND) throw Object.assign(new Error("Couldn't remove the saved password from the Keychain."), { status: 500 });
    }
  }

  return { available, load, save, forget };
}
