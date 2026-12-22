// The Host page.
import { $, esc, ARCH_LABEL, state, refreshHost } from '/common.js';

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
  v.innerHTML = `<div class="page-head"><div><h1>Host</h1><div class="sub">The machine your VMs run on.</div></div></div>
    <div class="card kv">
      <div>Hostname</div><div>${esc(h.hostname)}</div>
      <div>Platform</div><div>${esc(h.platform)} / ${ARCH_LABEL[h.hostArch] || esc(h.hostArch)}</div>
      <div>CPU cores</div><div>${h.cpus}</div>
      <div>Memory</div><div>${(h.memoryMB / 1024).toFixed(1)} GB (${(h.freeMemoryMB / 1024).toFixed(1)} GB available${h.cachedMemoryMB != null ? `, ${(h.cachedMemoryMB / 1024).toFixed(1)} GB of it cached files` : ''}${h.memoryPressure ? `; pressure ${esc(h.memoryPressure)}` : ''})</div>
      <div>Data folder</div><div class="mono">${esc(h.dataDir)}</div>
      ${h.storage ? `<div>Machines folder</div><div class="mono">${esc(h.storage.vmsDir)}</div><div>Image library</div><div class="mono">${esc(h.storage.isoDir)}</div>` : ''}
      <div>Runner URL</div><div class="mono">${esc(h.runnerUrl)}</div>
    </div>
    <div class="section"><h2>Engines</h2><div class="card kv">
      <div>QEMU (Linux, Windows, other)</div><div>${q.available ? Object.entries(q.binaries).map(([a, p]) => `<div><b>${ARCH_LABEL[a]}</b>: ${accelLabel(h.accel[a])} <span class="hint mono">${esc(p)}</span></div>`).join('') : '<span class="error">Not installed. Run: brew install qemu</span>'}</div>
      <div>swtpm (TPM for Windows 11)</div><div>${q.swtpm ? 'Installed' : '<span class="hint">Not installed (optional): brew install swtpm</span>'}</div>
      <div>Tart (macOS guests)</div><div>${t.available ? 'Installed' : `<span class="hint">${h.platform === 'darwin' && h.hostArch === 'aarch64' ? 'Not installed (optional): brew install openai/tools/tart' : 'Needs an Apple Silicon Mac'}</span>`}</div>
    </div></div>`;
}
