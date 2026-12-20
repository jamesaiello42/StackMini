// Remote Desktop in the browser: guacamole-common-js, tunnelled through StackMini to guacd
// (see RDP-PLAN.md). The password goes in a POST for a one-time ticket, never in a URL.
import Guacamole from '/vendor/guacamole/guacamole-common.js';

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
// opened from a share link's console (?share=<token>): the link's own routes, checked on the server
const share = /^[\w-]{43}$/.test(params.get('share') || '') ? params.get('share') : null;
const vmId = share ? '' : params.get('vm') || '';
$('#rdp-vm').textContent = share ? 'Shared machine' : vmId ? `VM ${vmId}` : 'No VM chosen';
const ticketUrl = share ? `/api/share/${share}/rdp/ticket` : `/api/vms/${encodeURIComponent(vmId)}/rdp/ticket`;
const tunnelUrl = share ? `/ws/share/${share}/rdp` : `/ws/rdp/${encodeURIComponent(vmId)}`;

let client = null;

function showError(msg) {
  $('#rdp-error').textContent = msg;
  $('#rdp-login').classList.remove('hidden');
  $('#rdp-screen').classList.add('hidden');
}

function fit() {
  if (!client) return;
  const d = client.getDisplay();
  const w = d.getWidth(), h = d.getHeight();
  if (w && h) d.scale(Math.min(window.innerWidth / w, window.innerHeight / h));
}

$('#rdp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#rdp-error').textContent = '';
  const f = new FormData(e.target);
  const ratio = window.devicePixelRatio || 1;
  const r = await fetch(ticketUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vmm': '1' },
    body: JSON.stringify({ username: f.get('username'), password: f.get('password'), width: Math.round(window.innerWidth), height: Math.round(window.innerHeight), dpi: Math.round(96 * ratio) }),
  }).catch(() => null);
  e.target.password.value = '';
  const body = r ? await r.json().catch(() => ({})) : {};
  if (r && r.status === 401) return showError('Sign in to StackMini first, then come back to this page.');
  if (share && r && r.status === 403 && !body.error) return showError('Open the share link again, then come back to this page.');
  if (!r || !r.ok) return showError(body.error || "Couldn't reach StackMini.");

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tunnel = new Guacamole.WebSocketTunnel(`${proto}//${location.host}${tunnelUrl}`);
  client = new Guacamole.Client(tunnel);
  const screen = $('#rdp-screen');
  screen.replaceChildren(client.getDisplay().getElement());
  $('#rdp-login').classList.add('hidden');
  screen.classList.remove('hidden');
  client.onerror = (err) => showError(err?.message || 'Remote Desktop stopped.');
  client.getDisplay().onresize = fit;
  client.connect(`ticket=${encodeURIComponent(body.ticket)}`);

  // mouse and touch go to Windows, at the screen's scale
  const mouse = new Guacamole.Mouse(client.getDisplay().getElement());
  const send = (state) => client.sendMouseState(state, true);
  mouse.onEach(['mousedown', 'mouseup', 'mousemove'], (ev) => send(ev.state));
  const touch = new Guacamole.Mouse.Touchscreen(client.getDisplay().getElement());
  touch.onEach(['mousedown', 'mouseup', 'mousemove'], (ev) => send(ev.state));
  const keyboard = new Guacamole.Keyboard(document);
  keyboard.onkeydown = (k) => client.sendKeyEvent(1, k);
  keyboard.onkeyup = (k) => client.sendKeyEvent(0, k);
});

// guacd reconnects at the new size, so ask once the window has stopped changing
let resizeTimer = null;
window.addEventListener('resize', () => {
  fit();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (client) client.sendSize(Math.round(window.innerWidth), Math.round(window.innerHeight));
  }, 600);
});
window.addEventListener('beforeunload', () => client?.disconnect());
