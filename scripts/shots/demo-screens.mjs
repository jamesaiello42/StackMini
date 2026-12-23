// What the screens of the made-up machines show. They are drawn here, not taken from a real system,
// so no real desktop, prompt or file name can be in a picture. Each one is a small web page that the
// tool's own browser turns into a picture once, at the start.
export const SCREEN = { width: 1024, height: 640 };

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
/** {g:text} is green, {b:…} blue, {y:…} yellow and {d:…} dim. */
const colours = (s) => esc(s).replace(/\{([gbyd]):([^}]*)\}/g, '<i class="$1">$2</i>');
const STYLE = `html,body{margin:0;height:100%;background:#0c0f14;overflow:hidden}
  pre{margin:0;font:15px/21px Menlo,"DejaVu Sans Mono",monospace;color:#d7dde6}
  i{font-style:normal}.g{color:#7ee787}.b{color:#79c0ff}.y{color:#e3b341}.d{color:#8b949e}
  .cur{background:#d7dde6}`;
const text = (lines) => `<style>${STYLE}pre{padding:14px 18px}</style><pre>${colours(lines.join('\n'))}<span class="cur"> </span></pre>`;

const LOGIN = ['Ubuntu 26.04 LTS demo tty1', '', 'demo login: '];
const PROMPT = '{g:demo@server}:{b:~}$ ';
const SIGNED_IN = ['Ubuntu 26.04 LTS demo tty1', '', 'demo login: demo', 'Password: ', 'Welcome to Ubuntu 26.04 LTS (GNU/Linux aarch64)', '',
  '  {d:System load:}  0.08        {d:Memory usage:} 9%', '  {d:Usage of /:}   7.1% of 19GB {d:Processes:}    112', ''];
const STATUS = ['{g:●} nginx.service - A high performance web server', '     Active: {g:active (running)} since Mon 08:14; 6h ago', '   Main PID: 812 (nginx)', '      Tasks: 3', '     Memory: 6.4M', ''];

const EDITOR = ['{b:import} http {b:from} {y:"node:http"};', '', '{b:const} server = http.createServer((req, res) => {', '  res.setHeader({y:"content-type"}, {y:"text/plain"});', '  res.end({y:"Hello from the demo machine"});', '});', '', 'server.listen({y:8080});'];
const window_ = (title, x, y, w, h, body) => `<div class="win" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px"><div class="t"><b></b><b></b><b></b>${title}</div><pre>${colours(body.join('\n'))}</pre></div>`;
// plain colours: a GIF has only 256, so a soft change of colour or a shadow turns into bands
const DESKTOP = `<style>${STYLE}body{background:#1f5a66}
  .bar{height:28px;background:#11161dd9;color:#d7dde6;font:13px/28px -apple-system,"DejaVu Sans",sans-serif;padding:0 14px;display:flex;justify-content:space-between}
  .win{position:absolute;background:#10151c;border-radius:8px;overflow:hidden;box-shadow:0 0 0 1px #0a2a31}
  .t{height:28px;background:#232a34;color:#aeb8c4;font:12px/28px -apple-system,"DejaVu Sans",sans-serif;padding-left:12px}
  .t b{display:inline-block;width:10px;height:10px;border-radius:5px;background:#566170;margin-right:6px}.t b:last-of-type{margin-right:14px}
  .win pre{padding:12px 14px;font-size:14px;line-height:20px}</style>
  <div class="bar"><span>Applications &nbsp; Files &nbsp; Terminal</span><span>14:02</span></div>
  ${window_('server.js - Editor', 60, 70, 590, 330, EDITOR)}
  ${window_('Terminal', 430, 330, 540, 260, [`${PROMPT}node server.js &`, `${PROMPT}curl localhost:8080`, 'Hello from the demo machine', `${PROMPT}git status`, 'On branch main', 'nothing to commit, working tree clean', PROMPT])}`;

/** name -> the page to draw. The names are what a machine's `screen` and the step ['screen', …] use. */
export const SCREENS = {
  login: text(LOGIN),
  'signed-in': text([...SIGNED_IN, PROMPT]),
  terminal: text([...SIGNED_IN, `${PROMPT}systemctl status nginx`, ...STATUS, PROMPT]),
  desktop: DESKTOP,
};
