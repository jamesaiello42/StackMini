// The VirtIO display with several monitors, and a saved memory. For every monitor but the first,
// QEMU (10.0 to 11.2, at least) decides how it saves and loads it by a byte of something else:
// hw/display/virtio-gpu.c, scanout_vmstate_after_v2() takes each monitor for the first one. That
// byte differs from one start of QEMU to the next, and a memory saved one way doesn't load the other
// way: with 2 monitors about 1 time in 16, with 3 up to half of the time. Nothing has run and
// nothing is lost by then, and another try has another chance.
import { monitorsOf } from './qemu.js';

/** load(), again and again when it throws an error with `notLoaded` and the VM has several monitors. */
export async function untilLoaded(spec, load, { tries = 40, forMs = 60e3 } = {}) {
  const until = Date.now() + forMs;
  for (let i = 1; ; i++) {
    try {
      return await load();
    } catch (e) {
      if (!e.notLoaded || monitorsOf(spec) < 2 || i >= tries || Date.now() > until) throw e;
    }
  }
}
