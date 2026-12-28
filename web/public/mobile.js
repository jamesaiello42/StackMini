// Phone helpers: an iOS-style action sheet, "⋯ More" for crowded button rows, tables shown as
// stacked cards, and pull to refresh in the home-screen app. The CSS hides and stacks
// things under 760px; on VM cards it goes by the card's own width, on any screen.

const phone = matchMedia('(max-width: 760px)');
const touch = matchMedia('(pointer: coarse)');
const standalone = () => navigator.standalone || matchMedia('(display-mode: standalone)').matches;

/** Bottom sheet with one button per item: { label, danger, disabled, run }. */
export function actionSheet(title, items) {
  document.querySelector('.sheet-backdrop')?.remove();
  const back = document.createElement('div');
  back.className = 'sheet-backdrop';
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', title || 'Actions');
  const group = document.createElement('div');
  group.className = 'sheet-group';
  if (title) {
    const t = document.createElement('div');
    t.className = 'sheet-title';
    t.textContent = title;
    group.append(t);
  }
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `sheet-item${it.danger ? ' danger' : ''}`;
    b.textContent = it.label;
    b.disabled = !!it.disabled;
    b.onclick = () => { close(); it.run(); };
    group.append(b);
  }
  const cancel = document.createElement('div');
  cancel.className = 'sheet-group';
  const cb = document.createElement('button');
  cb.type = 'button';
  cb.className = 'sheet-item cancel';
  cb.textContent = 'Cancel';
  cb.onclick = close;
  cancel.append(cb);
  sheet.append(group, cancel);
  back.append(sheet);
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(back);
  return close;
}

const label = (b) => (b.textContent || b.title || '').replace(/\s+/g, ' ').trim();
const KEEP_ACTS = ['console', 'start', 'resume', 'stop'];

/** Rows of 4+ buttons (3+ on a VM card, or with data-compact) keep their two main ones; the rest move into a "⋯" sheet. */
function compactRow(row) {
  if (row.dataset.mob) return;
  row.dataset.mob = '1';
  if (row.querySelector('input, select, textarea') || row.closest('.modal, form')) return;
  const btns = [...row.children].filter((b) => b.matches('button.btn, a.btn') && !b.classList.contains('hidden'));
  const details = btns.filter((b) => b.matches('a[href^="#/vm/"]'));
  const acts = btns.filter((b) => !details.includes(b));
  if (acts.length < (row.closest('.vm-card') || 'compact' in row.dataset ? 3 : 4)) return;
  const rank = (b) => (b.classList.contains('primary') ? 0 : KEEP_ACTS.includes(b.dataset.act) ? 1 : b.classList.contains('danger') ? 3 : 2);
  const keep = new Set([...acts].sort((a, b) => rank(a) - rank(b)).slice(0, 2));
  const extra = acts.filter((b) => !keep.has(b));
  extra.forEach((b) => b.classList.add('ovf'));
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'btn small more-btn';
  const word = document.createElement('span');
  word.textContent = 'More';
  more.append('⋯ ', word);
  more.setAttribute('aria-label', 'More actions');
  more.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const title = row.closest('.vm-card')?.querySelector('h3, .vm-name, strong')?.textContent?.trim()
      || document.querySelector('#view h1')?.textContent?.trim() || '';
    actionSheet(title, extra.map((b) => ({ label: label(b), danger: b.classList.contains('danger'), disabled: b.disabled, run: () => b.click() })));
  };
  (details[0] || null) ? details[0].before(more) : row.append(more);
}

/** Wide tables become one card per row on phones, each cell labelled by its column. */
function stackTable(t) {
  if (t.classList.contains('no-stack')) return;
  const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent.trim());
  if (!heads.length) return;
  t.classList.add('stack');
  // rows can be replaced after the table first shows, so label any row that has no labels yet
  for (const tr of t.querySelectorAll('tbody tr:not([data-mob])')) {
    tr.dataset.mob = '1';
    [...tr.children].forEach((td, i) => { if (heads[i] && !td.hasAttribute('colspan')) td.dataset.label = heads[i]; });
  }
}

function enhance() {
  const view = document.getElementById('view');
  if (!view) return;
  view.querySelectorAll('.btn-row').forEach(compactRow);
  view.querySelectorAll('table').forEach(stackTable);
}

/** Pull down at the top of the page to reload it (home-screen app only: browsers have their own). */
function pullToRefresh(refresh) {
  const ind = document.getElementById('ptr');
  if (!ind) return;
  let y0 = null, dy = 0, busy = false;
  const THRESHOLD = 70;
  window.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1 || window.scrollY > 0 || document.querySelector('.modal-backdrop, .sheet-backdrop')) { y0 = null; return; }
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0 || window.scrollY > 0) { ind.classList.remove('on', 'ready'); return; }
    ind.classList.add('on');
    ind.classList.toggle('ready', dy > THRESHOLD);
    ind.style.top = `calc(env(safe-area-inset-top) + ${Math.min(dy / 2, 60)}px)`;
  }, { passive: true });
  window.addEventListener('touchcancel', () => { y0 = null; if (!busy) ind.classList.remove('on', 'ready'); });
  window.addEventListener('touchend', async () => {
    if (y0 == null) return;
    y0 = null;
    if (dy <= THRESHOLD) { ind.classList.remove('on', 'ready'); return; }
    busy = true;
    ind.classList.remove('ready');
    ind.classList.add('spin');
    try { await refresh(); } finally {
      setTimeout(() => { ind.classList.remove('on', 'spin'); busy = false; }, 400);
    }
  });
}

export function initMobile({ refresh }) {
  let queued = false;
  const run = () => { queued = false; enhance(); };
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(run); } })
    .observe(document.getElementById('view'), { childList: true, subtree: true });
  enhance();
  if (touch.matches && (standalone() || new URLSearchParams(location.search).has('ptr'))) pullToRefresh(refresh);
  return { phone };
}
