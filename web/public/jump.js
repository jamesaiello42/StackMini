// Finding your way on a long page on a phone: a strip with one button per card that stays under
// the top bar, and a Save button that stays in sight while a form has changes that aren't saved.

const still = matchMedia('(prefers-reduced-motion: reduce)');

const TOUCHED = ['pointerdown', 'touchstart', 'wheel', 'keydown'];

/** Fills `bar` with a button for each heading (h2) in `root`, and keeps it right when cards come and go. */
export function jumpBar(bar, root) {
  let targets = [];
  let queued = false;
  let stale = false; // the headings may have changed
  // The card just asked for. Cards above it can still be loading and push it away, so for a few
  // seconds the page goes to it again when that happens, until you touch or scroll it yourself.
  let goal = null;
  let goalUntil = 0;
  const forget = () => { goal = null; };
  const go = (box) => box.scrollIntoView({ behavior: still.matches ? 'auto' : 'smooth', block: 'start' });
  const mark = () => {
    if (!bar.getClientRects().length) return; // wide screens don't show it
    const line = bar.getBoundingClientRect().bottom + 24;
    const atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
    const past = targets.filter((t) => t.box.getBoundingClientRect().top <= line);
    const asked = goal && targets.find((t) => t.box === goal); // also marked when the page is too short to bring it to the top
    const now = asked || (atEnd ? targets[targets.length - 1] : past[past.length - 1] || targets[0]);
    for (const t of targets) {
      if ((t === now) === t.button.classList.contains('on')) continue;
      t.button.classList.toggle('on', t === now);
      if (t !== now) { t.button.removeAttribute('aria-current'); continue; }
      t.button.setAttribute('aria-current', 'true');
      bar.scrollTo({ left: t.button.offsetLeft - (bar.clientWidth - t.button.offsetWidth) / 2 });
    }
  };
  const draw = () => {
    const found = [...root.querySelectorAll('h2')].filter((h) => !h.closest('.hidden')).map((h) => ({ name: h.textContent.trim(), box: h.closest('.section, .card') || h }));
    if (found.length !== targets.length || found.some((f, i) => f.name !== targets[i].name || f.box !== targets[i].box)) {
      targets = found.map((f) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = f.name;
        button.onclick = () => { goal = f.box; goalUntil = Date.now() + 4000; go(goal); };
        return { ...f, button };
      });
      bar.replaceChildren(...targets.map((t) => t.button));
    }
    mark();
  };
  const later = (what) => () => {
    if (!bar.isConnected) { // another page is open now
      seen.disconnect();
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      for (const e of TOUCHED) window.removeEventListener(e, forget, true);
      resized.disconnect();
      return;
    }
    if (what === draw) stale = true;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; if (stale) { stale = false; draw(); } else mark(); });
  };
  const onScroll = later(mark);
  const seen = new MutationObserver(later(draw));
  // the page got taller or shorter
  const resized = new ResizeObserver(() => {
    if (goal && (Date.now() > goalUntil || !goal.isConnected)) forget();
    if (goal && bar.isConnected) go(goal);
    onScroll();
  });
  resized.observe(root);
  for (const e of TOUCHED) window.addEventListener(e, forget, { passive: true, capture: true });
  seen.observe(root, { childList: true, subtree: true, attributeFilter: ['class'] });
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  draw();
}

const valueOf = (el) => (el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value);

/**
 * Gives `form` the class "changed" while something in it differs from what was saved.
 * saved() takes what's there now as saved; saved(field) does that for one field.
 */
export function trackChanges(form) {
  let base = new Map();
  const fields = () => [...form.elements].filter((el) => el.matches('input, select, textarea'));
  const look = () => {
    const now = fields();
    form.classList.toggle('changed', now.length !== base.size || now.some((el) => !base.has(el) || base.get(el) !== valueOf(el)));
  };
  const saved = (field) => {
    if (field) base.set(field, valueOf(field)); else base = new Map(fields().map((el) => [el, valueOf(el)]));
    look();
  };
  form.addEventListener('input', look);
  form.addEventListener('change', () => setTimeout(look)); // one field can change others
  form.addEventListener('click', () => setTimeout(look)); // rows that are added or removed
  saved();
  return saved;
}
