// The Alerts card in Settings: messages to a phone or a webhook when something goes wrong.
import { $, $$, esc, api, act, saveAfter } from '/common.js';

const EVENTS = [
  ['crash', 'A VM crashes'],
  ['failed', 'A scheduled backup, start or stop fails'],
  ['disk', 'A drive with machines or images has less than 20 GB left'],
  ['space', 'A drive inside a VM is nearly full'],
  ['health', "A VM with a health check doesn't answer"],
  ['power', 'VMs are suspended because the Mac runs on a battery or UPS'],
  ['runner', 'The runner on the Mac is offline for 2 minutes'],
];

/** An ntfy topic nobody can guess: whoever knows it can read the alerts. */
function newTopic() {
  const letters = 'abcdefghjkmnpqrstuvwxyz23456789';
  return `https://ntfy.sh/stackmini-${[...crypto.getRandomValues(new Uint8Array(20))].map((n) => letters[n % letters.length]).join('')}`;
}

/** Under a feature that sends alerts of this kind: says so when they wouldn't arrive. */
export async function alertsOffHint(box, event) {
  const s = await api('GET', '/api/alerts').catch(() => null);
  if (!s || !box?.isConnected) return;
  const why = !s.on ? 'Alerts are off, so nothing is sent to your phone.' : !s.events.includes(event) ? "This kind of alert isn't ticked, so nothing is sent to your phone." : '';
  box.innerHTML = why && `⚠️ ${why} Change it in <a href="#/settings">Settings → Alerts</a>.`;
}

export function alertsCard() {
  return `<form class="card stack" id="alerts-form">
    <div class="hint">A message on your phone when something needs you, even when StackMini isn't open.</div>
    <label class="check"><input type="checkbox" name="al-on"> Send alerts</label>
    <div class="stack hidden" id="alerts-more">
      <label>Send them to<select name="al-kind"><option value="ntfy">My phone, with the ntfy app</option><option value="webhook">A webhook (Home Assistant, scripts…)</option></select></label>
      <label><span id="al-url-label"></span><input name="al-url" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="1000"></label>
      <div class="hint" id="al-how"></div>
      <div class="stack u-gap8" role="group" aria-label="Tell me when">${EVENTS.map(([k, text]) => `<label class="check"><input type="checkbox" name="al-event" value="${k}"> ${text}</label>`).join('')}</div>
      <div class="stack u-gap8" id="al-quiet">
        <label class="check"><input type="checkbox" name="al-quiet"> Quiet hours: hold alerts, and send them when these hours end</label>
        <div class="grid2 hidden" id="al-quiet-when">
          <label>From<input type="time" name="al-quiet-from" value="23:00"></label>
          <label>Until<input type="time" name="al-quiet-to" value="07:00"></label>
        </div>
        <div class="hint" id="al-waiting"></div>
      </div>
    </div>
    <div class="btn-row"><button class="btn primary">Save alerts</button><button type="button" class="btn" id="al-test">Send a test</button></div>
    <div class="hint" id="al-last"></div>
  </form>`;
}

const HOW = {
  ntfy: 'Install the free <b>ntfy</b> app (App Store or Google Play), tap <b>+</b> and enter the last part of this address as the topic. The names of your VMs and what went wrong pass through ntfy.sh, a public service, and anyone who knows the address can read them, so keep it to yourself. If you run your own ntfy server, enter its address here instead.',
  webhook: 'StackMini posts JSON to it: <code>event</code>, <code>title</code>, <code>message</code>, <code>vm</code> and <code>at</code>.',
};

export function bindAlerts(root) {
  const form = $('#alerts-form', root);
  const field = (n) => $(`[name=${n}]`, form);
  const urls = { ntfy: '', webhook: '' };
  let kind = 'ntfy';
  let saved = null;
  const sync = () => {
    const on = field('al-on').checked;
    $('#alerts-more', form).classList.toggle('hidden', !on);
    urls[kind] = field('al-url').value;
    kind = field('al-kind').value;
    if (on && kind === 'ntfy' && !urls.ntfy) urls.ntfy = newTopic();
    field('al-url').value = urls[kind];
    field('al-url').placeholder = kind === 'ntfy' ? 'https://ntfy.sh/your-topic' : 'https://example.com/hook';
    $('#al-url-label', form).textContent = kind === 'ntfy' ? 'ntfy address' : 'Webhook address';
    $('#al-how', form).innerHTML = HOW[kind];
    $('#al-test', form).disabled = !saved?.on;
    const quietOn = field('al-quiet').checked;
    $('#al-quiet-when', form).classList.toggle('hidden', !quietOn);
    field('al-quiet-from').disabled = !quietOn;
    field('al-quiet-to').disabled = !quietOn;
  };
  const showWaiting = (n, held) => {
    $('#al-waiting', form).textContent = !n ? '' : `${n === 1 ? '1 alert is' : `${n} alerts are`} ${held ? 'held until the quiet hours end.' : 'waiting to be sent.'}`;
  };
  const show = (s) => {
    saved = s;
    kind = s.kind;
    urls[s.kind] = s.url;
    field('al-on').checked = s.on;
    field('al-kind').value = s.kind;
    field('al-url').value = s.url;
    $$('[name=al-event]', form).forEach((b) => { b.checked = s.events.includes(b.value); });
    field('al-quiet').checked = !!(s.quiet && s.quiet.from && s.quiet.to);
    if (s.quiet && s.quiet.from && s.quiet.to) {
      field('al-quiet-from').value = s.quiet.from;
      field('al-quiet-to').value = s.quiet.to;
    }
    showWaiting(s.waiting, s.quietNow);
    const l = s.last;
    const when = l && new Date(l.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    $('#al-last', form).innerHTML = !l ? '' : l.ok ? `Last sent ${esc(when)}: ${esc(l.title)}`
      : `<span class="error">${esc(when)}: “${esc(l.title)}” wasn't sent. ${esc(l.error)}</span>`;
    sync();
  };
  field('al-on').onchange = sync;
  field('al-kind').onchange = sync;
  field('al-quiet').onchange = sync;
  const loaded = api('GET', '/api/alerts').then(show);
  saveAfter(loaded, $('button.primary', form));
  loaded.catch((e) => { $('#al-last', form).textContent = e.message; });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const on = field('al-on').checked;
    const quietOn = field('al-quiet').checked;
    const r = await act($('button.primary', form), () => api('PUT', '/api/alerts', {
      on, kind: field('al-kind').value, url: field('al-url').value.trim(), events: $$('[name=al-event]:checked', form).map((b) => b.value),
      quiet: quietOn ? { from: field('al-quiet-from').value, to: field('al-quiet-to').value } : null,
    }), on ? 'Alerts are on' : 'Alerts are off');
    if (r) show(r);
  };
  $('#al-test', form).onclick = async (e) => {
    const r = await act(e.target, () => api('POST', '/api/alerts/test', {}), 'Test sent');
    if (r) show(r);
  };
}
