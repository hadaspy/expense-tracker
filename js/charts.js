// Charts for the Reports tab, drawn as plain HTML/SVG.
// Follows the data-viz rules: colour follows the category (fixed slots, validated for colour-blindness),
// thin marks, 2px gaps between parts, hairline grid, a legend for 2+ series, values never by colour alone
// (every value is also in the list or the table view).
import { compactNumber, niceMax } from './calc.js';
import { esc } from './ui.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Six months of income vs expenses as paired columns (one shared axis — never two).
 * The selected month is highlighted; tapping a month selects it. A readout line under the chart
 * shows the hovered/focused/selected month's numbers, and a table view lists them all.
 */
export function cashFlowChart(months, selected, money) {
  const W = 340, H = 186, left = 38, right = 6, top = 12, plotBottom = 148;
  const plotW = W - left - right;
  const plotH = plotBottom - top;
  const max = niceMax(Math.max(1, ...months.flatMap((m) => [m.income, m.expense])));
  const y = (v) => plotBottom - (v / max) * plotH;
  const groupW = plotW / months.length;
  const barW = Math.min(14, (groupW - 10) / 2); // thin columns, capped well below 24px
  const gap = 2;

  // Column with a 4px rounded top and a square base on the baseline
  const column = (x, value, cls) => {
    if (value <= 0) return '';
    const h = Math.max(2, plotBottom - y(value));
    const r = Math.min(4, h, barW / 2);
    const yTop = plotBottom - h;
    return `<path class="${cls}" d="M${x},${plotBottom} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${plotBottom} Z"/>`;
  };

  const ticks = [0, max / 2, max];
  const grid = ticks.map((t) => `
    <line class="grid${t === 0 ? ' base' : ''}" x1="${left}" x2="${W - right}" y1="${y(t)}" y2="${y(t)}"/>
    <text class="axis" x="${left - 6}" y="${y(t) + 4}" text-anchor="end">${compactNumber(t)}</text>`).join('');

  const groups = months.map((m, i) => {
    const gx = left + i * groupW;
    const x0 = gx + (groupW - (barW * 2 + gap)) / 2;
    const isSelected = m.year === selected.year && m.month === selected.month;
    const label = `${MONTHS[m.month]} ${m.year}: income ${money(m.income)}, expenses ${money(m.expense)}, net ${money(m.net)}`;
    return `
      <g class="cf-group${isSelected ? ' selected' : ''}">
        ${isSelected ? `<rect class="cf-highlight" x="${gx + 2}" y="${top - 6}" width="${groupW - 4}" height="${plotBottom - top + 6}" rx="8"/>` : ''}
        ${column(x0, m.income, 'cf-income')}
        ${column(x0 + barW + gap, m.expense, 'cf-expense')}
        <text class="axis month${isSelected ? ' strong' : ''}" x="${gx + groupW / 2}" y="${plotBottom + 18}" text-anchor="middle">${MONTHS[m.month]}</text>
        <rect class="cf-hit" x="${gx}" y="0" width="${groupW}" height="${H}" tabindex="0" role="button"
          data-action="cf-month" data-year="${m.year}" data-month="${m.month}"
          data-income="${m.income}" data-expense="${m.expense}" data-net="${m.net}" aria-label="${esc(label)}"><title>${esc(label)}</title></rect>
      </g>`;
  }).join('');

  const sel = months.find((m) => m.year === selected.year && m.month === selected.month) || months[months.length - 1];
  return `
    <div class="cf">
      <ul class="legend">
        <li><span class="swatch cf-income-swatch"></span>Income</li>
        <li><span class="swatch cf-expense-swatch"></span>Expenses</li>
      </ul>
      <svg class="cf-svg" viewBox="0 0 ${W} ${H}" role="group" aria-label="Income and expenses, last ${months.length} months">${grid}${groups}</svg>
      <p class="cf-readout" aria-live="polite">${readout(sel, money)}</p>
      <details class="table-view">
        <summary>Show as table</summary>
        <table>
          <thead><tr><th>Month</th><th>Income</th><th>Expenses</th><th>Net</th></tr></thead>
          <tbody>${months.map((m) => `<tr><td>${MONTHS[m.month]} ${m.year}</td><td>${esc(money(m.income))}</td><td>${esc(money(m.expense))}</td><td class="${m.net < 0 ? 'neg' : ''}">${esc(money(m.net))}</td></tr>`).join('')}</tbody>
        </table>
      </details>
    </div>`;
}

export function readout(m, money) {
  return `<strong>${MONTHS[m.month]} ${m.year}</strong> · in ${esc(money(m.income))} · out ${esc(money(m.expense))} · net <span class="${m.net < 0 ? 'neg' : ''}">${esc(money(m.net))}</span>`;
}

/**
 * Ring ("pie") chart: one whole split into parts, 2px surface gaps between them. A part is coloured by its
 * data-slot (Reports) or its own `colour` (Budgets, per category). `hatched` parts (money still to come) are
 * drawn as diagonal stripes of their colour. The legend under it carries the names, amounts and shares, so
 * colour is never the only way to tell parts apart.
 * @param {object} o
 * @param {Array<{name, value, slot?, colour?, hatched?}>} o.parts
 * @param {string} o.centre  HTML for the middle (already escaped)
 * @param {string} o.label   what the chart shows, for screen readers
 * @param {Function} o.money formats an amount
 * Shares in the legend are of the solid parts only (what was really spent), so they match the lists; a hatched
 * part says "to come" instead.
 */
let ringId = 0;
export function ringChart({ parts, centre, label, money }) {
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((sum, p) => sum + p.value, 0);
  if (!total) return '';
  const solid = shown.filter((p) => !p.hatched).reduce((sum, p) => sum + p.value, 0) || total;
  const uid = `rc${++ringId}`;
  const R = 70, C = 2 * Math.PI * R, GAP = shown.length > 1 ? 2.5 : 0;
  let at = 0;
  const pct = (v) => Math.round((v / solid) * 100);
  const paint = (p) => (p.colour ? `style="--slot:${esc(p.colour)}"` : `data-slot="${p.slot ?? 0}"`);
  const arcs = shown.map((p, i) => {
    const len = (p.value / total) * C;
    const dash = Math.max(0.01, len - GAP);
    const arc = `<circle class="rc-arc${p.hatched ? ' hatched' : ''}" ${paint(p)} cx="90" cy="90" r="${R}" stroke-dasharray="${dash.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}"${p.hatched ? ` style="stroke:url(#${uid}-${i})"` : ''}/>`;
    at += len;
    return arc;
  }).join('');
  const patterns = shown.map((p, i) => (p.hatched
    ? `<pattern id="${uid}-${i}" ${paint(p)} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect class="rc-hatch-bg" width="6" height="6"/><rect class="rc-hatch-line" width="2.5" height="6"/></pattern>`
    : '')).join('');
  const legend = shown.map((p) => `
    <li><span class="swatch${p.hatched ? ' hatched' : ''}" ${paint(p)}></span><span class="rc-name">${esc(p.name)}</span><span class="rc-amount">${esc(money(p.value))}</span><span class="rc-pct">${p.hatched ? 'to come' : `${pct(p.value)}%`}</span></li>`).join('');
  const described = shown.map((p) => `${p.name} ${money(p.value)}${p.hatched ? ' still to come' : ` (${pct(p.value)}%)`}`).join(', ');
  return `
    <div class="rc">
      <div class="rc-figure">
        <svg viewBox="0 0 180 180" role="img" aria-label="${esc(`${label}: ${described}`)}"><defs>${patterns}</defs><g transform="rotate(-90 90 90)">${arcs}</g></svg>
        <div class="rc-centre">${centre}</div>
      </div>
      <ul class="rc-legend">${legend}</ul>
    </div>`;
}

/**
 * Net worth over time as one line with a soft area under it (one axis, starting from the data, not from zero,
 * so small changes stay visible). Every point can be tapped or focused: the readout under the chart shows it.
 * @param {Array<{label, long, value}>} points oldest first
 * @param {Function} money formats an amount
 */
export function lineChart(points, money) {
  const W = 340, H = 170, left = 44, right = 10, top = 14, bottom = 136;
  if (!points.length) return '';
  const values = points.map((p) => p.value);
  let lo = Math.min(...values), hi = Math.max(...values);
  if (lo === hi) { lo -= Math.abs(lo) * 0.05 || 1; hi += Math.abs(hi) * 0.05 || 1; }
  const pad = (hi - lo) * 0.12;
  lo -= pad; hi += pad;
  const x = (i) => left + (points.length === 1 ? (W - left - right) / 2 : (i / (points.length - 1)) * (W - left - right));
  const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = `${line} L${x(points.length - 1).toFixed(1)},${bottom} L${x(0).toFixed(1)},${bottom} Z`;
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
  const grid = ticks.map((t) => `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="axis" x="${left - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${compactNumber(t)}</text>`).join('');
  const every = Math.ceil(points.length / 7); // at most 7 date labels
  const labels = points.map((p, i) => ((points.length - 1 - i) % every === 0 ? `<text class="axis${i === points.length - 1 ? ' strong' : ''}" x="${x(i).toFixed(1)}" y="${bottom + 18}" text-anchor="middle">${esc(p.label)}</text>` : '')).join('');
  const slot = (W - left - right) / Math.max(1, points.length - 1);
  const dots = points.map((p, i) => `
    <circle class="lc-dot${i === points.length - 1 ? ' on' : ''}" data-i="${i}" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="4.5"/>
    <rect class="lc-hit" x="${(x(i) - slot / 2).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${H}" tabindex="0" role="button" data-action="lc-point" data-i="${i}" data-text="${esc(`${p.long}: ${money(p.value)}`)}" aria-label="${esc(`${p.long}: ${money(p.value)}`)}"><title>${esc(`${p.long}: ${money(p.value)}`)}</title></rect>`).join('');
  const last = points[points.length - 1];
  return `
    <svg class="lc-svg" viewBox="0 0 ${W} ${H}" role="group" aria-label="Net worth over time">${grid}<path class="lc-area" d="${area}"/><path class="lc-line" d="${line}"/>${labels}${dots}</svg>
    <p class="lc-readout" aria-live="polite">${esc(`${last.long}: ${money(last.value)}`)}</p>`;
}
