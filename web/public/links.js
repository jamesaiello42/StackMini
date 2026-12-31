// A machine's web pages: chips on its card, and the card on its page where you add them.
import { $, $$, esc, api, act, toast } from '/common.js';
import { appLinks } from '/apps-card.js';
import { containerLinks } from '/containers.js';

/** Where a link leads from this browser: { href }, or { why } when it can't be reached now. */
export function linkTarget(vm, link, host = location.hostname) {
  if (link.url) return { href: link.url };
  if (!vm.status?.running) return { why: 'The machine is off' };
  const at = (name, port) => ({ href: `http${link.https ? 's' : ''}://${name}:${port}${link.path || '/'}` });
  const mode = vm.network?.mode || 'nat';
  if (mode === 'bridged' || vm.engine === 'tart') return vm.status.ip ? at(vm.status.ip, link.port) : { why: "The machine's address isn't known yet" };
  if (mode !== 'nat') return { why: "This machine's network can't be reached from here" };
  const f = (vm.portForwards || []).find((x) => x.guest === link.port && x.proto !== 'udp');
  return f ? at(host, f.host) : { why: `Forward a port to ${link.port} under Settings, Network` };
}

/** For a machine's card: only the pages that open now. */
export function linkChips(vm) {
  const open = [...appLinks(vm), ...containerLinks(vm), ...(vm.links || [])].map((l) => ({ ...l, ...linkTarget(vm, l) })).filter((l) => l.href);
  return open.length ? `<div class="user-tags">${open.map((l) => `<a class="tag user-tag web-link" href="${esc(l.href)}" target="_blank" rel="noopener noreferrer" title="${esc(l.href)}">↗ ${esc(l.name)}</a>`).join('')}</div>` : '';
}

const address = (l) => l.url || `${l.https ? 'https:' : ''}${l.port}${l.path && l.path !== '/' ? l.path : ''}`;

export function drawWebLinks(box, vm, saved) {
  // what is being typed stays while the page refreshes
  if (!box || box.contains(document.activeElement) || $$('input', box).some((i) => i.value)) return;
  const links = vm.links || [];
  const html = `<h2 class="u-h2">Web pages</h2>
    <div class="hint">Pages this machine serves, one tap away on the Machines page. Type a port in the machine, such as <code>8080</code>, <code>8080/admin</code> or <code>https:8443</code>, or a full address.</div>
    ${links.map((l, i) => {
      const to = linkTarget(vm, l);
      return `<div class="drive-row"><div class="u-minw0"><b class="u-break-word">${to.href ? `<a href="${esc(to.href)}" target="_blank" rel="noopener noreferrer">${esc(l.name)}</a>` : esc(l.name)}</b>
        <div class="hint u-break-all">${esc(address(l))}${to.why ? ` · ${esc(to.why)}` : ''}</div></div>
        <div class="btn-row"><button type="button" class="btn small danger" data-unlink="${i}" aria-label="Remove ${esc(l.name)}">Remove</button></div></div>`;
    }).join('')}
    <form class="link-add"><input name="linkName" placeholder="Name, e.g. Home Assistant" maxlength="40" aria-label="Name" autocomplete="off">
      <input name="linkAddress" placeholder="Port or address" maxlength="500" aria-label="Port or address" autocomplete="off" autocapitalize="none" spellcheck="false">
      <button class="btn small primary" type="submit">Add</button></form>`;
  const from = html + JSON.stringify(links);
  if (box.dataset.from === from) return; // nothing changed: a tap on a button isn't lost
  box.dataset.from = from;
  box.innerHTML = html;
  const save = async (btn, next, msg) => {
    const r = await act(btn, () => api('PATCH', `/api/vms/${vm.id}`, { links: next }), msg);
    if (!r) return;
    $$('input', box).forEach((i) => { i.value = ''; });
    document.activeElement?.blur?.();
    saved(r);
  };
  $('form', box).onsubmit = (e) => {
    e.preventDefault();
    const to = $('[name=linkAddress]', box).value.trim();
    if (!to) return toast('Type a port or an address', 'err');
    save($('button[type=submit]', box), [...links, { name: $('[name=linkName]', box).value, address: to }], 'Web page added');
  };
  $$('[data-unlink]', box).forEach((b) => (b.onclick = () => save(b, links.filter((_, i) => i !== Number(b.dataset.unlink)), 'Web page removed')));
}
