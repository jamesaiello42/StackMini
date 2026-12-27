// The Host page.
import { $, esc, ARCH_LABEL, state, api, act, refreshHost } from '/common.js';
import { usageCard, bindUsage, CPU, ram } from '/usage.js';
import { drawBattery } from '/battery.js';
import { activityCard, drawActivity } from '/activity.js';

const awakeNow = (a) => (!a.on ? 'Off: VMs stop working while the Mac sleeps.' : a.active ? 'Working now, because a VM is on.' : 'No VM is on, so the Mac can sleep.');

// ---------------- host ----------------
export async function viewHost() {
  const visit = state.visit;
  await refreshHost();
  if (visit !== state.visit) return;
  const h = state.host;
  const v = $('#view');
  if (!h.connected) {
    v.innerHTML = `<div class="page-head"><div><h1>Host</h1></div></div>
      <div class="card stack"><div class="warn">Can't reach the runner at <code>${esc(h.runnerUrl)}</code>: ${esc(h.error)}</div>
      <div class="hint">The runner is the small native service on your Mac that actually starts VMs (Docker on macOS can't use Apple's hypervisor).
      On the Mac, run <code>./runner/scripts/install-macos.sh</code> from the project folder, and make sure <code>RUNNER_TOKEN</code> in <code>.env</code> matches.</div>
      <div><button class="btn" id="host-retry">Retry</button></div></div>`;
    $('#host-retry').addEventListener('click', () => location.reload());
    return;
  }
  const q = h.engines.qemu, t = h.engines.tart;
  const accelLabel = (a) => ({ hvf: 'Apple Hypervisor (fast)', kvm: 'KVM (fast)', tcg: 'Emulation (slow)' }[a] || a);
  v.innerHTML = `<div class="page-head"><div><h1>Host</h1><div class="sub">The machine your VMs run on.</div></div>
      <div class="btn-row"><a class="btn" href="#/space">What takes up space</a></div></div>
    <div class="card kv">
      <div>Hostname</div><div>${esc(h.hostname)}</div>
      <div>Platform</div><div>${esc(h.platform)} / ${ARCH_LABEL[h.hostArch] || esc(h.hostArch)}</div>
      <div>CPU cores</div><div>${h.cpus}</div>
      <div>Memory</div><div>${(h.memoryMB / 1024).toFixed(1)} GB (${(h.freeMemoryMB / 1024).toFixed(1)} GB available${h.cachedMemoryMB != null ? `, ${(h.cachedMemoryMB / 1024).toFixed(1)} GB of it cached files` : ''}${h.memoryPressure ? `; pressure ${esc(h.memoryPressure)}` : ''})</div>
      <div>Data folder</div><div class="mono">${esc(h.dataDir)}</div>
      ${h.storage ? `<div>Machines folder</div><div class="mono">${esc(h.storage.vmsDir)}</div><div>Image library</div><div class="mono">${esc(h.storage.isoDir)}</div>` : ''}
      <div>Runner URL</div><div class="mono">${esc(h.runnerUrl)}</div>
    </div>
    ${h.oldUsbCapture ? `<div class="section" id="old-capture"><div class="card stack"><div class="warn">USB capture from an older version is still installed. StackMini no longer uses it, and with it, a program running as you could take full control of the Mac.</div>
      <div class="hint">To remove it, run <code>./runner/scripts/enable-usb-capture-macos.sh --remove</code> on the Mac, from the project folder. It asks for your Mac password. Your VMs aren't affected.</div></div></div>` : ''}
    <div class="section">${usageCard()}</div>
    ${h.awake?.supported ? `<div class="section"><h2>Sleep</h2><div class="card stack">
      <label class="check"><input type="checkbox" id="awake" ${h.awake.on ? 'checked' : ''}> Keep the Mac awake while a VM runs</label>
      <div class="hint"><span id="awake-now">${awakeNow(h.awake)}</span> The screen can still turn off. On battery the Mac sleeps as usual, and so does a MacBook whose lid you close.</div></div></div>` : ''}
    <div class="section" id="battery-box"></div>
    <div class="section">${activityCard()}</div>
    <div class="section"><h2>Engines</h2><div class="card kv">
      <div>QEMU (Linux, Windows, other)</div><div>${q.available ? Object.entries(q.binaries).map(([a, p]) => `<div><b>${ARCH_LABEL[a]}</b>: ${accelLabel(h.accel[a])} <span class="hint mono">${esc(p)}</span></div>`).join('') : '<span class="error">Not installed. Run: brew install qemu</span>'}</div>
      <div>swtpm (TPM for Windows 11)</div><div>${q.swtpm ? 'Installed' : '<span class="hint">Not installed (optional): brew install swtpm</span>'}</div>
      <div>Tart (macOS guests)</div><div>${t.available ? 'Installed' : `<span class="hint">${h.platform === 'darwin' && h.hostArch === 'aarch64' ? 'Not installed (optional): brew install openai/tools/tart' : 'Needs an Apple Silicon Mac'}</span>`}</div>
    </div></div>`;
  drawActivity($('#activity-card'));
  drawBattery();
  bindUsage(v, 'host', [CPU, ram(h.memoryMB)]);
  if ($('#awake')) $('#awake').onchange = async (e) => {
    const on = e.target.checked;
    const r = await act(null, () => api('PUT', '/api/host/awake', { on }), on ? 'The Mac stays awake while a VM runs' : 'The Mac can sleep while VMs run');
    if (!r) e.target.checked = !on;
    else $('#awake-now').textContent = awakeNow(r);
  };
}
