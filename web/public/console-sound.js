// The console's sound: PCM streamed from the runner (QEMU's VNC audio), played with Web Audio.
//
// Browsers only let a page play sound after a tap, click or key press. An iPhone also pauses it when
// you look at another app or take a call, and sometimes leaves it stuck, saying it plays when it
// doesn't. So while sound is on, coming back to the page and every tap wake it again. The choice is
// remembered in this browser: a console opened again plays from its first tap.

const REMEMBER = 'vmm-sound';
const STALE_MS = 5000; // a phone may drop the connection while the page is away, without telling it

/** button and volume: the controls. url(): the sound's WebSocket address. */
export function initSound({ button, volume, url }) {
  const sound = { on: false, ctx: null, gain: null, ws: null, fmt: { rate: 44100, channels: 2 }, next: 0, chunks: 0, available, wake };
  let ready = false; // the VM has a sound card
  let hiddenAt = 0;
  let checking = false;
  const label = (text) => { button.textContent = text; };

  function showState() {
    if (!sound.on) label('🔇 Sound off');
    else if (sound.ctx?.state !== 'running') label('🔊 Tap for sound');
    else label(sound.ws?.readyState === 1 ? '🔊 Sound on' : '🔊 Connecting…');
  }

  function openAudio() {
    const ws = new WebSocket(url());
    ws.binaryType = 'arraybuffer';
    sound.ws = ws;
    ws.onopen = showState;
    ws.onmessage = (e) => {
      if (sound.ws !== ws) return;
      if (typeof e.data === 'string') {
        const m = JSON.parse(e.data);
        if (m.type === 'format') sound.fmt = m;
        if (m.type === 'error') label('⚠️ Sound error');
        return;
      }
      playChunk(e.data);
    };
    ws.onclose = () => {
      if (sound.ws !== ws) return;
      sound.ws = null;
      if (sound.on) { label('🔊 Reconnecting…'); setTimeout(() => sound.on && !sound.ws && openAudio(), 3000); }
    };
  }
  function closeAudio() {
    const ws = sound.ws;
    sound.ws = null;
    ws?.close();
  }

  function playChunk(ab) {
    const { ctx } = sound;
    if (ctx?.state !== 'running') return;
    const ch = sound.fmt.channels || 2;
    const pcm = new Int16Array(ab, 0, (ab.byteLength >> 1) - ((ab.byteLength >> 1) % ch));
    const frames = pcm.length / ch;
    if (!frames) return;
    const buf = ctx.createBuffer(ch, frames, sound.fmt.rate || 44100);
    for (let c = 0; c < ch; c++) {
      const out = buf.getChannelData(c);
      for (let i = 0; i < frames; i++) out[i] = pcm[i * ch + c] / 32768;
    }
    const now = ctx.currentTime;
    if (sound.next < now + 0.02) sound.next = now + 0.08; // underrun: build a small cushion
    if (sound.next > now + 0.5) return; // fell too far behind: drop to keep latency low
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(sound.gain);
    src.start(sound.next);
    sound.next += buf.duration;
    sound.chunks++;
  }

  function newContext() {
    // iPhones play web pages' sound like a ringtone, muted by silent mode, unless it's called playback
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* the default then */ }
    sound.ctx?.close().catch(() => {});
    sound.ctx = new AudioContext();
    sound.gain = sound.ctx.createGain();
    sound.gain.gain.value = parseFloat(volume.value);
    sound.gain.connect(sound.ctx.destination);
    sound.ctx.onstatechange = showState;
    sound.next = 0;
  }

  /** "Running", but its clock stands still: only a new context plays again. */
  function replaceIfStuck() {
    const { ctx } = sound;
    if (checking || ctx.state !== 'running') return;
    checking = true;
    const t = ctx.currentTime;
    setTimeout(() => {
      checking = false;
      if (!sound.on || sound.ctx !== ctx || document.hidden || ctx.state !== 'running' || ctx.currentTime !== t) return;
      newContext();
      wake();
    }, 500);
  }

  /** Makes sure sound plays, if it's on. Called on every tap, so it does nothing when all is well. */
  function wake() {
    if (!sound.on || !ready) return;
    if (!sound.ctx || sound.ctx.state === 'closed') newContext();
    if (sound.ctx.state !== 'running') sound.ctx.resume().then(showState, () => {});
    if (!sound.ws) openAudio();
    showState();
  }

  /** Called when the console learns whether this VM has a sound card. */
  function available(yes) {
    ready = yes;
    if (!yes) return;
    if (!sound.on && localStorage.getItem(REMEMBER) === 'on') { sound.on = true; showState(); }
  }

  button.addEventListener('click', () => {
    // on, but still waiting for a tap: this is the tap
    if (sound.on && sound.waiting) { sound.waiting = false; wake(); return; }
    sound.on = !sound.on;
    localStorage.setItem(REMEMBER, sound.on ? 'on' : 'off');
    if (sound.on) wake();
    else { closeAudio(); showState(); }
  });
  volume.addEventListener('input', () => { if (sound.gain) sound.gain.gain.value = parseFloat(volume.value); });

  // The screen and the key row keep their touches to themselves, so listen on the window, before them.
  for (const ev of ['pointerdown', 'pointerup', 'mousedown', 'keydown', 'touchend', 'click']) {
    window.addEventListener(ev, (e) => {
      // the button's own tap must not wake the sound first and then switch it off
      if (button.contains(e.target)) { if (ev === 'pointerdown') sound.waiting = sound.on && sound.ctx?.state !== 'running'; return; }
      wake();
    }, { passive: true, capture: true });
  }
  const back = () => {
    if (!sound.on || !sound.ctx) return;
    // a computer keeps playing in the background: leave its connection alone
    const paused = sound.ctx.state !== 'running' || matchMedia('(pointer: coarse)').matches;
    if (paused && hiddenAt && Date.now() - hiddenAt > STALE_MS) closeAudio(); // wake() opens a new one
    hiddenAt = 0;
    wake();
    replaceIfStuck();
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else back(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) back(); });
  return sound;
}
