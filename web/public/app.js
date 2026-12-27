// StackMini frontend: plain ES modules, no build step.
import { initMobile } from '/mobile.js';
import { $, $$, state, api, showLogin, refreshHost, REFRESH_TIMEOUT } from '/common.js';
import { initSwitcher } from '/switcher.js';
import { noteRecent } from '/vm-info.js';
import { viewMachines } from '/page-machines.js';
import { viewVm } from '/page-vm.js';
import { viewIsos } from '/page-isos.js';
import { viewSandbox } from '/page-sandbox.js';
import { viewActivity } from '/activity.js';
import { viewSpace } from '/page-space.js';
import { viewHost } from '/page-host.js';
import { viewSettings } from '/page-settings.js';

// ---------------- sign in with a code (the new device) ----------------
const codeLogin = { run: 0 };
function showCodeForm(on) {
  $('#login-form').classList.toggle('hidden', on);
  $('#code-panel').classList.toggle('hidden', !on);
  if (!on) codeLogin.run++;
}
$('#code-login').addEventListener('click', async () => {
  $('#login-error').textContent = '';
  let r;
  try {
    r = await api('POST', '/api/device-login/start', {});
  } catch (err) {
    $('#login-error').textContent = err.message;
    return;
  }
  showCodeForm(true);
  const run = ++codeLogin.run;
  $('#device-code').textContent = r.code;
  const until = Date.now() + r.expiresIn * 1000;
  const waiting = () => {
    const m = Math.max(0, Math.round((until - Date.now()) / 60000));
    $('#code-status').textContent = `Waiting for approval… The code works for ${m || 'less than 1'} more minute${m === 1 ? '' : 's'}.`;
  };
  waiting();
  while (codeLogin.run === run) {
    const p = await api('POST', '/api/device-login/poll', { poll: r.poll }).catch(() => ({ state: 'error' }));
    if (codeLogin.run !== run) return;
    if (p.state === 'approved') {
      showCodeForm(false);
      return boot();
    }
    if (p.state === 'denied' || p.state === 'expired') {
      $('#code-status').textContent = p.state === 'denied' ? 'The sign-in was denied.' : 'The code expired. Ask for a new one.';
      $('#device-code').textContent = '';
      return;
    }
    if (p.state === 'error') await new Promise((ok) => setTimeout(ok, 3000));
    waiting();
  }
});
$('#code-cancel').addEventListener('click', () => showCodeForm(false));

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#login-error').textContent = '';
  try {
    await api('POST', '/api/login', { username: f.get('username'), password: f.get('password') });
    boot();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
$('#logout').addEventListener('click', async () => {
  await api('POST', '/api/logout').catch(() => {});
  showLogin();
});

async function boot() {
  while (!state.catalog) {
    try {
      await api('GET', '/api/me', undefined, { anyPage: true, timeoutMs: REFRESH_TIMEOUT });
      state.catalog = await api('GET', '/api/catalog', undefined, { anyPage: true, timeoutMs: REFRESH_TIMEOUT });
    } catch (e) {
      if (e.signIn) return; // api() shows the form
      // restarting, or the connection is gone for a moment: that's no reason to sign in again
      $('#login').classList.add('hidden');
      $('#app').classList.remove('hidden');
      $('#view').textContent = `${e.message.replace(/\.?$/, '.')} Trying again…`;
      await new Promise((ok) => setTimeout(ok, 3000));
    }
  }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await refreshHost();
  route();
  state.mobile ||= initMobile({ refresh: async () => { await refreshHost(); route(); } });
}

// ---------------- router ----------------
window.addEventListener('hashchange', route);
window.addEventListener('offline', () => { if (state.host) refreshHost(); }); // ask at once instead of at the next refresh
function route() {
  if (!state.catalog) return; // boot() is still waiting for an answer, and calls this after it
  state.visit = (state.visit || 0) + 1;
  clearInterval(state.timer);
  $('#modal-root').innerHTML = '';
  const h = location.hash.replace(/^#/, '') || '/';
  const [, page, arg] = h.split('/');
  $$('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === (page === 'vm' ? 'machines' : ['activity', 'space'].includes(page) ? 'host' : page || 'machines')));
  if (!page) return viewMachines();
  if (page === 'settings') return viewSettings();
  if (page === 'vm' && arg) { noteRecent(arg); return viewVm(arg); }
  if (page === 'isos') return viewIsos();
  if (page === 'host') return viewHost();
  if (page === 'space') return viewSpace();
  if (page === 'activity') return viewActivity(arg);
  if (page === 'sandbox') return viewSandbox();
  viewMachines();
}

initSwitcher();
boot();
