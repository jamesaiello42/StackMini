// The Usage card: CPU, RAM and disk over the last 24 hours or 7 days, on a VM's page and the Host page.
import { $, $$, esc, api } from '/common.js';

const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 96, TOP = 6, BOTTOM = 18, LEFT = 44, RIGHT = 8;

const svgEl = (name, attrs, text) => {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
};
const gb = (n) => (n >= 100 ? String(Math.round(n)) : String(+n.toFixed(n < 1 ? 2 : 1)));

/** The next round number up, for the top of a disk chart. */
export function niceMax(n) {
  if (!(n > 0)) return 1;
  const unit = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 4, 5, 10].map((k) => k * unit).find((x) => x >= n);
}

/** Splits rows where something is missing (off, asleep, runner away), so no line bridges a gap. */
export function runsOf(rows, col, step) {
  const out = [];
  let prev = null;
  for (const r of rows) {
    if (r[col] == null) { prev = null; continue; }
    if (prev == null || r[0] - prev > step * 1.5) out.push([]);
    out.at(-1).push(r);
    prev = r[0];
  }
  return out;
}

function ticks(from, to, range) {
  const out = [];
  const d = new Date(from);
  d.setMinutes(0, 0, 0);
  if (range === 'week') d.setHours(0);
  const next = () => (range === 'week' ? d.setDate(d.getDate() + 1) : d.setHours(d.getHours() + 1));
  for (next(); d.getTime() < to; next()) {
    if (range === 'week') out.push([d.getTime(), d.toLocaleDateString([], { weekday: 'short' })]);
    else if (d.getHours() % 6 === 0) out.push([d.getTime(), d.toLocaleTimeString([], { hour: 'numeric' })]);
  }
  return out;
}

const when = (t, range) => new Date(t).toLocaleString([], range === 'week' ? { weekday: 'short', hour: 'numeric', minute: '2-digit' } : { hour: 'numeric', minute: '2-digit' });

/** One measure over time. The number at its top right is the latest one, or the one pointed at. */
function drawChart(box, m, data, range) {
  const plot = $('.us-plot', box);
  const read = $('.us-read', box);
  // a measure that nothing is known of has no graph, only a line that says what it needs
  box.classList.toggle('us-none', !!m.none && !data.rows.some((r) => r[m.col] != null));
  const width = plot.clientWidth || box.clientWidth;
  if (!width) return;
  const known = data.rows.filter((r) => r[m.col] != null);
  const max = m.max || niceMax(Math.max(0, ...known.map((r) => m.value(r[m.col]))));
  const x = (t) => LEFT + ((t - data.from) / (data.to - data.from)) * (width - LEFT - RIGHT);
  const y = (v) => HEIGHT - BOTTOM - (Math.min(v, max) / max) * (HEIGHT - TOP - BOTTOM);
  const middle = (r) => Math.min(data.to, Math.max(data.from, r[0] + data.step / 2));
  const svg = svgEl('svg', { width, height: HEIGHT, 'aria-hidden': 'true' });
  for (const v of [0, max / 2, max]) {
    svg.append(svgEl('line', { x1: LEFT, x2: width - RIGHT, y1: y(v), y2: y(v), class: 'us-grid' }));
    svg.append(svgEl('text', { x: LEFT - 6, y: y(v) + 4, class: 'us-axis', 'text-anchor': 'end' }, `${gb(v)}${m.unit === '%' ? '%' : ''}`));
  }
  for (const [t, label] of ticks(data.from, data.to, range)) {
    const at = x(t);
    if (at > LEFT + 14 && at < width - RIGHT - 14) svg.append(svgEl('text', { x: at, y: HEIGHT - 4, class: 'us-axis', 'text-anchor': 'middle' }, label));
  }
  for (const run of runsOf(data.rows, m.col, data.step)) {
    const pts = run.map((r) => [x(middle(r)), y(m.value(r[m.col]))]);
    if (pts.length === 1) { svg.append(svgEl('circle', { cx: pts[0][0], cy: pts[0][1], r: 2, class: 'us-dot' })); continue; }
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    svg.append(svgEl('path', { d: `${line} L${pts.at(-1)[0].toFixed(1)},${y(0)} L${pts[0][0].toFixed(1)},${y(0)} Z`, class: 'us-area' }));
    svg.append(svgEl('path', { d: line, class: 'us-line' }));
  }
  const cross = svgEl('line', { y1: TOP, y2: HEIGHT - BOTTOM, class: 'us-cross', visibility: 'hidden' });
  const dot = svgEl('circle', { r: 4, class: 'us-dot us-ring', visibility: 'hidden' });
  svg.append(cross, dot);
  plot.replaceChildren(svg);

  const text = (r) => `${gb(m.value(r[m.col]))}${m.unit === '%' ? '%' : ` ${m.unit}`}`;
  let at = -1;
  const show = (i) => {
    at = i;
    const r = known[i];
    for (const el of [cross, dot]) el.setAttribute('visibility', r ? 'visible' : 'hidden');
    const last = data.rows.at(-1);
    if (!r) { read.textContent = !known.length ? m.none || '' : last[m.col] != null ? `${text(last)} now` : last[1] == null && last[2] == null ? 'off now' : ''; return; }
    cross.setAttribute('x1', x(middle(r)));
    cross.setAttribute('x2', x(middle(r)));
    dot.setAttribute('cx', x(middle(r)));
    dot.setAttribute('cy', y(m.value(r[m.col])));
    read.textContent = `${text(r)} at ${when(r[0], range)}`;
  };
  const nearest = (px) => known.reduce((best, r, i) => (best < 0 || Math.abs(x(middle(r)) - px) < Math.abs(x(middle(known[best])) - px) ? i : best), -1);
  plot.onpointermove = plot.onpointerdown = (e) => show(nearest(e.clientX - plot.getBoundingClientRect().left));
  plot.onpointerleave = plot.onblur = () => show(-1);
  plot.onkeydown = (e) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!by || !known.length) return;
    e.preventDefault();
    show(at < 0 ? known.length - 1 : Math.max(0, Math.min(known.length - 1, at + by)));
  };
  show(-1);
}

export function usageCard(intro) {
  return `<div class="card stack" id="usage-card">
    <div class="u-between u-gap8"><h2 class="u-h2">Usage</h2>
      <div class="seg" role="group" aria-label="Period"><button type="button" data-range="day" class="on" aria-pressed="true">24 hours</button><button type="button" data-range="week" aria-pressed="false">7 days</button></div></div>
    ${intro ? `<div class="hint">${intro}</div>` : ''}
    <div class="us-charts"></div>
    <div class="hint" id="usage-note"></div>
    <div class="stack u-gap8" id="vm-space"></div>
    <details id="usage-table"><summary>Show the numbers</summary><div class="us-scroll"></div></details>
  </div>`;
}

/** measures: [{ col, name, unit, value, max }] */
export function bindUsage(root, id, measures) {
  const card = $('#usage-card', root);
  if (!card) return;
  const charts = $('.us-charts', card);
  const blank = () => { charts.innerHTML = measures.map((m, i) => `<div class="us-chart" data-i="${i}"><div class="us-head"><b>${esc(m.name)}</b><span class="us-read" aria-live="polite"></span></div>
    <div class="us-plot" tabindex="0" role="img" aria-label="${esc(m.name)} over time. Use the left and right arrow keys to read it."></div></div>`).join(''); };
  blank();
  let range = 'day';
  let data = null;
  let shown = null; // the period that data is of
  const drawTable = () => {
    if (!data || !$('#usage-table', card).open) return;
    const cell = (r, m) => (r[m.col] == null ? '–' : `${gb(m.value(r[m.col]))}${m.unit === '%' ? '%' : ` ${m.unit}`}`);
    $('.us-scroll', card).innerHTML = `<table class="no-stack"><thead><tr><th>Time</th>${measures.map((m) => `<th>${esc(m.name)}</th>`).join('')}</tr></thead><tbody>${
      [...data.rows].reverse().map((r) => `<tr><td>${esc(when(r[0], range))}</td>${measures.map((m) => `<td>${esc(cell(r, m))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  };
  const draw = () => {
    if (!data) return;
    $$('.us-chart', charts).forEach((box) => drawChart(box, measures[box.dataset.i], data, range));
    $('#usage-note', card).textContent = data.rows.length < 2 ? 'StackMini has just started measuring. Come back in a few minutes.'
      : `Averages of ${data.step / 60000} minutes. A gap means it was off, or the Mac was asleep.`;
  };
  const load = async () => {
    const asked = range;
    charts.classList.add('us-old');
    const d = await api('GET', `/api/history/${id}?range=${asked}`).catch((e) => ({ error: e.message }));
    if (asked !== range || !card.isConnected) return;
    charts.classList.remove('us-old');
    if (d.error) {
      if (shown !== asked) { // the other period's graphs would pass for this one's
        data = null;
        blank();
        $('.us-scroll', card).textContent = '';
      }
      $('#usage-note', card).textContent = d.error;
      return;
    }
    data = d;
    shown = asked;
    draw();
    drawTable();
  };
  $$('[data-range]', card).forEach((b) => (b.onclick = () => {
    range = b.dataset.range;
    $$('[data-range]', card).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
    load();
  }));
  $('#usage-table', card).ontoggle = drawTable;
  let width = 0;
  const watch = new ResizeObserver(() => { if (charts.clientWidth !== width) { width = charts.clientWidth; draw(); } });
  watch.observe(charts);
  const timer = setInterval(() => {
    if (!card.isConnected) { clearInterval(timer); watch.disconnect(); return; }
    // not under someone's finger or pointer
    if (!document.hidden && !charts.matches(':hover, :focus-within')) load();
  }, 60_000);
  load();
}

export const CPU = { col: 1, name: 'CPU', unit: '%', value: (v) => v, max: 100 };
export const ram = (memoryMB) => ({ col: 2, name: 'RAM', unit: 'GB', value: (v) => v / 1024, max: memoryMB / 1024 });
export const DISK = { col: 3, name: 'Disk', unit: 'GB', value: (v) => v };
export const NET = { col: 4, name: 'Network', unit: 'Mbit/s', value: (v) => v, none: 'needs the guest agent' };

/** How full the drives inside the VM are, as its guest agent reports them. */
export function drawSpace(vm) {
  const box = $('#vm-space');
  if (!box) return;
  const drives = vm.status?.running && vm.status.space || [];
  const GB = 1024 ** 3;
  box.innerHTML = drives.length ? `<b>Space inside the VM</b>${drives.map((d) => `<div><div class="us-head"><span class="mono u-break-all">${esc(d.mount)}</span><span class="${d.low ? 'error' : 'hint'}">${d.low ? 'Nearly full: ' : ''}${gb(d.freeBytes / GB)} GB free of ${gb(d.totalBytes / GB)}</span></div>
    <div class="progress"><div data-pct="${Math.round((1 - d.freeBytes / d.totalBytes) * 100)}"></div></div></div>`).join('')}` : '';
}
