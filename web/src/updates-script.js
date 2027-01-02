// The shell scripts that look for and install a Linux machine's updates, and what their output means.
const DIR = '/run/stackmini-updates'; // cleared by a restart, and only root can write there

/** Prints manager=, count=, security=, stale= (not every list could be fetched) and reboot=. Exit 3: its lists couldn't be fetched. Exit 4: no apt or dnf. Exit 6: its first start isn't over, so its lists aren't there yet and it would seem up to date. */
export const CHECK = `
command -v cloud-init >/dev/null && LC_ALL=C cloud-init status 2>/dev/null | grep -q '^status: running' && exit 6
if command -v apt-get >/dev/null; then
  out=$(apt-get -q update 2>&1) || { echo "$out" | tail -n 5; exit 3; }
  echo "$out" | grep -qE '^W: (Failed to fetch|Some index files)' && echo stale=yes
  list=$(LC_ALL=C apt-get -s upgrade --with-new-pkgs | grep '^Inst ')
  echo manager=apt
  echo "count=$(printf '%s' "$list" | grep -c '^Inst ')"
  echo "security=$(printf '%s' "$list" | grep -ci -- -security)"
  [ -e /var/run/reboot-required ] && echo reboot=yes
elif command -v dnf >/dev/null; then
  list=$(LC_ALL=C dnf -q check-update 2>&1); code=$?
  [ $code = 0 ] || [ $code = 100 ] || { echo "$list" | tail -n 5; exit 3; }
  echo manager=dnf
  echo "count=$(printf '%s\\n' "$list" | sed '/^Obsoleting/,$d' | awk 'NF==3' | wc -l)"
  command -v needs-restarting >/dev/null && ! needs-restarting -r >/dev/null 2>&1 && echo reboot=yes
else exit 4; fi
exit 0`;

/**
 * For systemd-run: after an update of a library, Ubuntu (needrestart) restarts every service that used the
 * old one. That was the service installing the updates too, which was ended and began again.
 */
export const NO_RESTART = '--property=RefuseManualStop=yes';

/**
 * Starts the installation and returns at once. It runs apart from the guest agent: an update can
 * restart the agent, which would otherwise end the installation halfway.
 */
export const INSTALL = `
mkdir -p -m 700 ${DIR} && cd ${DIR} || exit 1
if [ -e running ] && kill -0 "$(cat running)" 2>/dev/null; then echo 'Updates are being installed already.'; exit 5; fi
rm -f code running
cat > run.sh <<'END'
echo $$ > ${DIR}/running
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
if command -v apt-get >/dev/null; then
  apt-get -y -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs
else dnf -y upgrade; fi > ${DIR}/log 2>&1 < /dev/null
echo $? > ${DIR}/code.new; mv ${DIR}/code.new ${DIR}/code
END
: > log
if command -v systemd-run >/dev/null && [ -d /run/systemd/system ]; then systemd-run --quiet --collect ${NO_RESTART} --unit=stackmini-updates /bin/sh ${DIR}/run.sh
else setsid /bin/sh ${DIR}/run.sh > /dev/null 2>&1 < /dev/null & fi`;

/** First line: the exit code, "running", or "gone" after a restart. Then the end of the log. */
export const PROGRESS = `cd ${DIR} 2>/dev/null || { echo gone; exit 0; }
cat code 2>/dev/null || echo running
tail -c 3000 log`;

/** What a command wrote, as a terminal would leave it: without colours, and of a line that was written over and over (apt's "5%", "10%") only the last. */
export const asShown = (text) => String(text).replace(/\u001b\[[\d;]*[mK]/g, '').split('\n').map((line) => {
  let end = line.length;
  while (line[end - 1] === '\r') end--;
  return end ? line.slice(line.lastIndexOf('\r', end - 1) + 1) : line;
}).join('\n');

/** The end of a text, in whole lines. */
function lastLines(text, most = 400) {
  const all = String(text).trim();
  const end = all.slice(-most);
  return end === all || !end.includes('\n') ? end : end.slice(end.indexOf('\n') + 1);
}

export function readCheck({ code, output }) {
  if (code === 4) throw new Error('StackMini knows how to update Linux systems with apt or dnf, and this one has neither');
  if (code === 6) throw new Error('The machine is still being set up (its first start). Look again in a few minutes.');
  const said = Object.fromEntries([...String(output).matchAll(/^(manager|count|security|reboot|stale)=(\w+)\s*$/gm)].map((m) => [m[1], m[2]]));
  if (code !== 0 || !said.manager) throw new Error(`The machine couldn't look for updates: ${lastLines(output) || `ended with ${code}`}`);
  return { manager: said.manager, count: Number(said.count) || 0, security: said.security === undefined ? null : Number(said.security) || 0, reboot: said.reboot === 'yes', stale: said.stale === 'yes' };
}

export function readProgress(output) {
  const [first, ...rest] = String(output).split('\n');
  const log = asShown(rest.join('\n')).trim();
  if (/^\d+$/.test(first.trim())) return { done: true, code: Number(first), log };
  if (first.trim() === 'gone') return { done: true, code: null, log };
  return { done: false, log };
}
