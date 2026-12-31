// Remote Desktop in the browser: guacamole-common-js, tunnelled through StackMini to guacd
// (see RDP-PLAN.md). The password goes in a POST for a one-time ticket, never in a URL.
import Guacamole from '/vendor/guacamole/guacamole-common.js';
import { initPhone } from '/rdp-phone.js';

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
// opened from a share link's console (?share=<token>): the link's own routes, checked on the server
const share = /^[\w-]{43}$/.test(params.get('share') || '') ? params.get('share') : null;
const vmId = share ? '' : params.get('vm') || '';
$('#rdp-vm').textContent = share ? 'Shared machine' : vmId ? `VM ${vmId}` : 'No VM chosen';
const ticketUrl = share ? `/api/share/${share}/rdp/ticket` : `/api/vms/${encodeURIComponent(vmId)}/rdp/ticket`;
const tunnelUrl = share ? `/ws/share/${share}/rdp` : `/ws/rdp/${encodeURIComponent(vmId)}`;

let client = null;

// phones and tablets get StackMini's floating bar, touch gestures and a phone-shaped desktop
const phone = matchMedia('(pointer: coarse)').matches ? initPhone({
  Guacamole,
  getClient: () => client,
  getName: () => $('#rdp-vm').textContent,
  testSound: () => testSound(),
  onHome: () => { closeClient(); location.href = share ? `/share/${share}` : `/#/vm/${encodeURIComponent(vmId)}`; },
  onDisconnect: () => { closeClient(); showError('Disconnected. Your programs keep running in Windows.'); },
}) : null;
if (phone && vmId) {
  fetch(`/api/vms/${encodeURIComponent(vmId)}`, { headers: { 'x-vmm': '1' } }).then((r) => (r.ok ? r.json() : null))
    .then((vm) => { if (vm?.name) $('#rdp-vm').textContent = vm.name; }).catch(() => {});
}

function closeClient() {
  const c = client;
  client = null;
  c?.disconnect();
}

// the size to ask Windows for
const wanted = () => phone?.desktopSize() || { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) };
let asked = null;

function showError(msg) {
  phone?.stop();
  $('#rdp-error').textContent = msg;
  $('#rdp-login').classList.remove('hidden');
  $('#rdp-screen').classList.add('hidden');
}

function fit() {
  if (!client) return;
  const d = client.getDisplay();
  const w = d.getWidth(), h = d.getHeight();
  if (!w || !h) return;
  const room = phone?.room() || { width: window.innerWidth, height: window.innerHeight };
  d.scale(Math.min(room.width / w, room.height / h));
  phone?.fitted();
}

// "Remember password" (the VM's own page only, never a share link): the runner keeps it in the
// Mac's Keychain, and this page only ever sees the saved user name
const savedUrl = `/api/vms/${encodeURIComponent(vmId)}/rdp/saved`;
async function loadSaved() {
  if (share || !vmId) return;
  const s = await fetch(savedUrl, { headers: { 'x-vmm': '1' } }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!s) return;
  $('#rdp-remember-row').classList.toggle('hidden', !s.available);
  if (s.available) $('#rdp-note').textContent = "Unless you tick Remember, the password goes to Windows once and isn't saved.";
  $('#rdp-saved').classList.toggle('hidden', !s.username);
  $('#rdp-saved-user').textContent = s.username || '';
  $('#rdp-form').username.required = !s.username;
}
loadSaved();

$('#rdp-forget').addEventListener('click', async () => {
  const r = await fetch(savedUrl, { method: 'DELETE', headers: { 'x-vmm': '1' } }).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  $('#rdp-error').textContent = r && r.ok ? '' : body.error || "Couldn't reach StackMini.";
  loadSaved();
});
$('#rdp-use-saved').addEventListener('click', () => connect({ useSaved: true }));

$('#rdp-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  if (!f.get('username')) return showError('Type the Windows user name.');
  connect({ username: f.get('username'), password: f.get('password'), ...(!share && f.get('remember') ? { remember: true } : {}) });
  e.target.password.value = '';
});

async function connect(sign) {
  $('#rdp-error').textContent = '';
  resumeSound(); // now, while the tap on Connect still counts as one
  const ratio = window.devicePixelRatio || 1;
  asked = wanted();
  const r = await fetch(ticketUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vmm': '1' },
    body: JSON.stringify({ ...sign, ...asked, dpi: phone ? 96 : Math.round(96 * ratio) }),
  }).catch(() => null);
  const body = r ? await r.json().catch(() => ({})) : {};
  if (r && r.status === 401) return showError('Sign in to StackMini first, then come back to this page.');
  if (share && r && r.status === 403 && !body.error) return showError('Open the share link again, then come back to this page.');
  if (!r || !r.ok) return showError(body.error || "Couldn't reach StackMini.");
  if (sign.remember) loadSaved(); // the form offers it when this connection ends

  // one connection per page: close the last one first, or its keys and screen updates linger
  closeClient();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tunnel = new Guacamole.WebSocketTunnel(`${proto}//${location.host}${tunnelUrl}`);
  const c = new Guacamole.Client(tunnel);
  client = c;
  const screen = $('#rdp-screen');
  screen.replaceChildren(c.getDisplay().getElement());
  $('#rdp-login').classList.add('hidden');
  screen.classList.remove('hidden');
  phone?.start();
  // guacd's reason, in words: the most common one is Windows' one-session-per-user rule
  const why = (err) => (/other connection/i.test(err?.message || '')
    ? 'Another Remote Desktop window took over this session. Connect again here to take it back.'
    : err?.message || 'Remote Desktop stopped.');
  c.onerror = (err) => { if (client === c) showError(why(err)); };
  // Guacamole.Client doesn't watch its own tunnel: when the link to StackMini drops or goes
  // quiet for 15 s, only the tunnel knows. Say so instead of leaving a frozen picture.
  tunnel.onerror = (status) => {
    if (client !== c) return;
    client = null;
    c.disconnect();
    showError(`The link to StackMini dropped (${status?.message || 'no reason given'}). Connect again to carry on where you left off.`);
  };
  // when the connection ends (guacd gave up, Windows signed out, the network dropped), say so
  // instead of leaving a frozen picture on screen
  c.onstatechange = (state) => {
    if (client !== c || state !== Guacamole.Client.State.DISCONNECTED) return;
    client = null;
    if ($('#rdp-login').classList.contains('hidden')) showError('Remote Desktop disconnected. Connect again to carry on where you left off.');
  };
  heardWindows = false;
  c.onaudio = () => { heardWindows = true; return null; }; // null: Guacamole's own player
  c.getDisplay().onresize = fit;
  c.connect(`ticket=${encodeURIComponent(body.ticket)}`);

  // mouse and touch go to Windows, at the screen's scale (this display element is new each time)
  const mouse = new Guacamole.Mouse(c.getDisplay().getElement());
  const send = (state) => c.sendMouseState(state, true);
  mouse.onEach(['mousedown', 'mouseup', 'mousemove'], (ev) => send(ev.state));
  if (!phone) {
    const touch = new Guacamole.Mouse.Touchscreen(c.getDisplay().getElement());
    touch.onEach(['mousedown', 'mouseup', 'mousemove'], (ev) => send(ev.state));
  }
  resumeSound();
}

// set up once per page, for whichever connection is current
// Sound plays through Web Audio, which a browser may keep paused until the person clicks or types.
// An iPhone also pauses it again after a call or a look at another app, and only the end of a touch
// or a click may wake it. The screen and the key row keep their touches to themselves, so listen on
// the window, before them.
function resumeSound() {
  // iPhones play web pages' sound like a ringtone, muted by silent mode, unless it's called playback
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* the default then */ }
  const ctx = Guacamole.AudioContextFactory.getAudioContext();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
}
const wakeSound = () => { if (client) resumeSound(); };
for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'keydown', 'touchend', 'click']) window.addEventListener(ev, wakeSound, { passive: true, capture: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) wakeSound(); });
let heardWindows = false; // Windows has played something in this connection
/** A short beep from this page (not from Windows), and whether Windows has sent any sound: tells the two apart. */
function testSound() {
  resumeSound();
  const ctx = Guacamole.AudioContextFactory.getAudioContext();
  if (!ctx) return 'This browser can\u2019t play sound';
  const tone = ctx.createOscillator(), volume = ctx.createGain();
  tone.frequency.value = 660;
  volume.gain.value = 0.2;
  tone.connect(volume).connect(ctx.destination);
  tone.start();
  tone.stop(ctx.currentTime + 0.35);
  return heardWindows ? 'Beep! Windows is sending sound too' : 'Beep! Nothing from Windows yet';
}
// keys go to Windows only while connected (returning false keeps them from the browser);
// on the sign-in form they type into the form as usual (true lets them through)
const keyboard = new Guacamole.Keyboard(document);
// (the phone's on-screen keyboard types through its own field, see rdp-phone.js)
const keysOn = () => !!client && !phone?.typing() && $('#rdp-login').classList.contains('hidden');
keyboard.onkeydown = (k) => {
  if (!keysOn()) return true;
  client.sendKeyEvent(1, k);
  return false;
};
keyboard.onkeyup = (k) => { if (keysOn()) client.sendKeyEvent(0, k); };
// another window gets the release of a key that is down now (Alt+Tab, ⌘Tab): let go of it here, or Windows keeps holding it
window.addEventListener('blur', () => keyboard.reset());

// guacd reconnects at the new size, so ask once the window has stopped changing
let resizeTimer = null;
window.addEventListener('resize', () => {
  fit();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (!client) return;
    fit();
    const size = wanted();
    // on a phone, opening the keyboard also "resizes" the page: only a real change (turning it) counts
    if (phone && (phone.typing() || (size.width === asked.width && size.height === asked.height))) return;
    asked = size;
    client.sendSize(size.width, size.height);
  }, 600);
});
window.addEventListener('beforeunload', () => client?.disconnect());
