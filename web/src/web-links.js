// The web pages of a machine: a port inside it, or a full address. The page turns a port into an
// address that works from the browser (linkHref in public/links.js).
const MAX = 8;
const fail = (msg) => Object.assign(new Error(msg), { status: 400 });

/** "8080", ":8080/admin", "https:8443" or "https://nas.example/". Returns { url } or { port, https, path }. */
export function parseAddress(input) {
  const text = String(input ?? '').trim();
  if (!text || text.length > 500 || /[\s\u0000-\u001f\u007f]/.test(text)) throw fail('Type a port, such as 8080, or an address, such as https://example.com');
  const m = /^(?:(https?):)?:?(\d{1,5})(\/.*)?$/i.exec(text);
  if (m) {
    const port = Number(m[2]);
    if (port < 1 || port > 65535) throw fail('Ports go from 1 to 65535');
    return { port, https: m[1]?.toLowerCase() === 'https', path: m[3] || '/' };
  }
  let u;
  try { u = new URL(text); } catch { throw fail(`That's not a port or a web address: ${text.slice(0, 60)}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw fail('Web addresses start with http:// or https://');
  if (u.username || u.password) throw fail("Leave the user name and password out of the address: it isn't stored safely");
  return { url: u.href };
}

/** Checks a list of { name, address } or saved links. */
export function cleanLinks(input) {
  if (input === null) return [];
  if (!Array.isArray(input) || input.length > MAX) throw fail(`Up to ${MAX} web pages`);
  return input.map((l) => {
    const saved = l?.url || (l?.port ? `${l.https ? 'https' : 'http'}:${l.port}${l.path || '/'}` : '');
    const to = parseAddress(l?.address ?? saved);
    const name = String(l?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return { name: name || (to.url ? new URL(to.url).host : `Port ${to.port}`), ...to };
  });
}
