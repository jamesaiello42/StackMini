// The pictures and recordings the tool knows by name. Each one is a list of steps (STEPS in
// studio.mjs says what they do). {web-server} becomes that made-up machine's id, and text=Start is
// the button or link that says "Start". The names of pictures are those of docs/screenshots, so
// `--out docs/screenshots` replaces the README's.
export const PICTURES = {
  dashboard: ['The Machines page', [['open', '#/']]],
  'vm-details': ["A machine's page", [['open', 'vm:web-server']]],
  'quick-create': ['The Quick create dialog', [['open', '#/'], ['click', '#quick-vm'], ['fill', '.modal [name=name]', 'my-server'], ['fill', '.modal [name=username]', 'demo']]],
  'app-server': ['The App server dialog with three apps picked', [['open', '#/'], ['click', '#app-server'], ['click', 'text=Jellyfin'], ['click', 'text=Home Assistant'], ['fill', '#app-search', 'photos'], ['click', 'text=Immich']]],
  'apps-card': ["The Apps card on an app server's page", [['open', 'vm:media-server'], ['wait', '#apps-now .ok-tag'], ['only', '#apps-card']]],
  'quick-switcher': ['The quick switcher', [['open', '#/'], ['click', '#switcher'], ['fill', '#qs-input', 'de']]],
  console: ['The console of a Linux desktop', [['open', 'console:dev-desktop']]],
  activity: ['The Activity page', [['open', '#/activity']]],
  storage: ['The Storage page', [['open', '#/space'], ['full']]],
  images: ['The Image library', [['open', '#/isos']]],
  host: ['The Host page', [['open', '#/host']]],
  sandbox: ['The Sandbox page with a log open', [['open', '#/sandbox'], ['click', '#sbx-runs [data-log]'], ['wait', '#sbx-log-card:not(.hidden)'], ['full']]],
  api: ['The Settings page', [['open', '#/settings'], ['full']]],
  'recently-deleted': ['Settings, Recently deleted', [['open', '#/settings'], ['wait', '#trash-rows [data-restore]'], ['only', '#trash-card']]],
  automation: ["A machine's Schedule card", [['open', 'vm:dev-desktop'], ['only', '#power-card']]],
  updates: ['The Updates card', [['open', 'vm:web-server'], ['only', '#updates-card']]],
  phone: ['The Machines page on a phone', [['phone'], ['open', '#/']]],
  'phone-vm': ["A machine's page on a phone", [['phone'], ['open', 'vm:web-server']]],
  'phone-console': ['The console on a phone', [['phone'], ['open', 'console:web-server']]],
};

export const RECORDINGS = {
  demo: ['Quick create, the console, a snapshot, and the phone layout', [
    ['open', '#/'], ['hold', 1500],
    ['click', '#quick-vm'], ['hold', 700], ['fill', '.modal [name=name]', 'my-server'], ['fill', '.modal [name=username]', 'demo'], ['fill', '.modal [name=password]', 'made-up'], ['hold', 500],
    ['click', '#qc-create'], ['wait', '#vm-head .status.running'], ['hold', 1800],
    ['click', '#vm-head [data-act=console]'], ['wait', '#conn.ok'], ['hold', 1000], ['screen', 'my-server', 'signed-in'], ['hold', 1300], ['screen', 'my-server', 'terminal'], ['hold', 2000],
    ['open', 'vm:web-server'], ['hold', 900], ['click', '#snap-take'], ['fill', '.modal [name=snapName]', 'before-the-change'], ['click', '#snap-go'], ['hold', 1800],
    ['phone'], ['open', '#/'], ['hold', 2000], ['open', 'vm:web-server'], ['hold', 2000],
  ]],
  switcher: ['Finding a machine with the quick switcher', [['open', '#/'], ['hold', 1000], ['click', '#switcher'], ['hold', 500], ['fill', '#qs-input', 'media'], ['hold', 900], ['click', '.qs-row'], ['hold', 1800]]],
};
