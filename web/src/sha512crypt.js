// SHA-512 crypt ("$6$…"), the password hash format Linux uses in /etc/shadow.
// Quick-create VMs give cloud-init this hash, so the guest password is never stored in plain text.
// Algorithm: https://www.akkadia.org/drepper/SHA-crypt.txt (default 5000 rounds).
import crypto from 'node:crypto';

const ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ORDER = [[0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13], [56, 14, 35],
  [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41]];
const sha512 = (...parts) => {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
};
/** `len` bytes made of `digest` repeated. */
const repeat = (digest, len) => {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += 64) digest.copy(out, i, 0, Math.min(64, len - i));
  return out;
};

/** Hash `password` with `salt` (up to 16 characters; random if not given). */
export function sha512crypt(password, salt = randomSalt()) {
  const key = Buffer.from(String(password), 'utf8');
  const s = Buffer.from(String(salt).slice(0, 16), 'utf8');

  const b = sha512(key, s, key);
  const a = crypto.createHash('sha512').update(key).update(s).update(repeat(b, key.length));
  for (let n = key.length; n > 0; n >>= 1) a.update(n & 1 ? b : key);
  const da = a.digest();

  const dp = repeat(sha512(...Array(key.length).fill(key)), key.length);
  const ds = repeat(sha512(...Array(16 + da[0]).fill(s)), s.length);

  let c = da;
  for (let i = 0; i < 5000; i++) {
    const h = crypto.createHash('sha512');
    h.update(i & 1 ? dp : c);
    if (i % 3) h.update(ds);
    if (i % 7) h.update(dp);
    h.update(i & 1 ? c : dp);
    c = h.digest();
  }

  // the digest's bytes in the order the format specifies, 3 at a time into 4 characters
  let out = '';
  const enc = (v, n) => { for (let k = 0; k < n; k++, v >>= 6) out += ALPHABET[v & 63]; };
  for (const [x, y, z] of ORDER) enc((c[x] << 16) | (c[y] << 8) | c[z], 4);
  enc(c[63], 2);
  return `$6$${s.toString('utf8')}$${out}`;
}

export function randomSalt() {
  const bytes = crypto.randomBytes(16);
  return [...bytes].map((x) => ALPHABET[x & 63]).join('');
}

export const isSha512Crypt = (h) => /^\$6\$[^$]{1,16}\$[./0-9A-Za-z]{86}$/.test(String(h || ''));
