'use strict';
/* Charts as plain SVG. Each is drawn at its container's real width and redrawn when that changes. */
const PLOTS = new Map();
let plotSeq = 0;
/** Placeholder markup for a chart: draw(width) returns the SVG once it's on the page. */
function plot(draw, minHeight = 0) { const id = ++plotSeq; PLOTS.set(id, draw); return `<div class="plot" data-plot="${id}" style="min-height:${minHeight}px"></div>`; }
const plotSize = new ResizeObserver(entries => entries.forEach(({ target: el, contentRect }) => {
  const id = +el.dataset.plot, w = Math.round(contentRect.width);
  if (!el.isConnected) { PLOTS.delete(id); plotSize.unobserve(el); return; }
  if (w && w !== el._w) { el._w = w; el.innerHTML = PLOTS.get(id)(w); }
}));
new MutationObserver(() => {
  document.querySelectorAll('.plot:not([data-on])').forEach(el => { el.dataset.on = 1; plotSize.observe(el); });
}).observe(document.documentElement, { childList: true, subtree: true });

const axisMoney = v => {
  const a = Math.abs(v), sign = v < 0 ? '−' : '';
  if (a >= 1e6) return `${sign}$${+(a / 1e6).toFixed(4)}M`;
  return a >= 10000 ? `${sign}$${+(a / 1000).toFixed(2)}K` : money(v, { whole: true }).replace('-', '−');
};
/** Room on the left for the longest axis label. */
const labelRoom = ts => Math.max(54, 14 + 6.5 * Math.max(...ts.map(v => axisMoney(v).length)));
/** Round axis limits and a step that give about `n` gridlines and always include zero when asked. */
function ticks(lo, hi, n = 4) {
  if (hi - lo < 4) hi = lo + 4; // whole-dollar steps, so labels never repeat
  const raw = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(k => k * mag).find(s => s >= raw);
  const out = [];
  for (let v = Math.floor(lo / step) * step; v < hi + step * 0.999; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}
const svgOpen = (W, H, label) => `<svg class="chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">`;
function yAxis(ts, y, W, padL, padR) {
  return ts.map(v => `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 8}" y="${y(v) + 4}" text-anchor="end">${axisMoney(v)}</text>`).join('');
}
/** A column rounded at its data end only; grows down when `down`. */
function column(x, w, y0, y1, cls, down) {
  const h = Math.abs(y0 - y1), r = Math.min(4, w / 2, h);
  if (h < 0.5) return '';
  const s = down ? -1 : 1;
  return `<path class="bar ${cls || ''}" d="M${x},${y0} V${y1 + s * r} Q${x},${y1} ${x + r},${y1} H${x + w - r} Q${x + w},${y1} ${x + w},${y1 + s * r} V${y0} Z"/>`;
}

function barChart(points, { height = 220, label = 'Bar chart' } = {}) {
  return plot(W => {
    const H = height, padL = 54, padB = 26, padT = 10, padR = 4;
    const ts = ticks(0, Math.max(1, ...points.map(p => p.value))), top = ts[ts.length - 1];
    const y = v => padT + (H - padT - padB) * (1 - v / top);
    const band = (W - padL - padR) / points.length, w = Math.min(24, Math.max(2, band - 4)), every = Math.ceil(40 / band);
    return svgOpen(W, H, label) + yAxis(ts, y, W, padL, padR) + points.map((p, i) => {
      const x = padL + i * band + (band - w) / 2;
      return `<g data-tip="${esc(p.tip || `${p.label}: ${money(p.value)}`)}"><rect x="${padL + i * band}" y="${padT}" width="${band}" height="${H - padT - padB}" fill="transparent"/>
        ${column(x, w, y(0), y(Math.max(0, p.value)), p.cls)}</g>
        ${i % every === 0 ? `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>` : ''}`;
    }).join('') + '</svg>';
  }, height);
}

/**
 * Lines over an ordered x. lines: [{ values, cls, area }]; labels: { index: text }; tip(i) is the hover text.
 * A crosshair follows the pointer and the tooltip lists every line at that point.
 */
function lineTime({ n, lines, labels, tip, height = 220, label, zero = true, stepped = false, dots = [] }) {
  return plot(W => {
    const H = height, padR = 10, padT = 10, padB = 24;
    const all = lines.flatMap(l => l.values), ts = ticks(zero ? Math.min(0, ...all) : Math.min(...all), Math.max(...all, zero ? 1 : -Infinity));
    const lo = ts[0], hi = ts[ts.length - 1], padL = labelRoom(ts);
    const base = lo < 0 && hi > 0 ? 0 : lo; // shade to $0 only when $0 is on the chart
    const x = i => padL + (i / Math.max(1, n - 1)) * (W - padL - padR), y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));
    let svg = svgOpen(W, H, label) + yAxis(ts, y, W, padL, padR);
    if (lo < 0 && hi > 0) svg += `<line class="${zero ? 'zero-line' : 'axis'}" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"/>`;
    for (const l of lines) {
      const d = l.values.map((v, i) => (i === 0 ? `M${x(0)},${y(v)}` : stepped ? `H${x(i)} V${y(v)}` : `L${x(i)},${y(v)}`)).join(' ');
      if (l.area) svg += `<path class="area" d="${d} L${x(l.values.length - 1)},${y(base)} L${x(0)},${y(base)} Z"/>`;
      svg += `<path class="line ${l.cls || ''}" d="${d}"/>`;
      if (l.end !== false) svg += `<circle class="dot ${l.cls || ''}" cx="${x(l.values.length - 1)}" cy="${y(l.values[l.values.length - 1])}" r="4"/>`;
    }
    for (const i of dots) svg += `<circle class="dot" cx="${x(i)}" cy="${y(lines[0].values[i])}" r="4"/>`;
    // Thin out x labels that would touch.
    let last = -Infinity;
    for (const [i, text] of Object.entries(labels)) {
      const px = Math.min(W - padR - 14, Math.max(padL + 10, x(+i)));
      if (px - last < 52) continue;
      last = px; svg += `<text x="${px}" y="${H - 6}" text-anchor="middle">${esc(text)}</text>`;
    }
    const bw = (W - padL - padR) / n;
    for (let i = 0; i < n; i++) {
      svg += `<g class="hit" data-tip="${esc(tip(i))}"><line class="cross" x1="${x(i)}" x2="${x(i)}" y1="${padT}" y2="${H - padB}"/>
        ${lines.map(l => (l.values[i] === undefined ? '' : `<circle class="dot hover-dot ${l.cls || ''}" cx="${x(i)}" cy="${y(l.values[i])}" r="4"/>`)).join('')}
        <rect x="${x(i) - bw / 2}" y="${padT}" width="${bw + 0.5}" height="${H - padT - padB}" fill="transparent"/></g>`;
    }
    return svg + '</svg>';
  }, height);
}

function sparkline(values, label) {
  const W = 90, H = 28, lo = Math.min(...values), hi = Math.max(...values);
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * (W - 4) + 2},${hi === lo ? H / 2 : 3 + (H - 6) * (1 - (v - lo) / (hi - lo))}`).join(' ');
  return `<svg class="chart spark" viewBox="0 0 ${W} ${H}" style="width:${W}px" role="img" aria-label="${esc(label)}"><polyline class="line" points="${pts}"/></svg>`;
}

/** Income above the line, spending below it, and what was kept as a line. Periods are clickable. */
function flowBars(periods, selected, label) {
  return plot(W => {
    const H = 280, padL = 54, padR = 4, padT = 10, padB = 26;
    const ts = ticks(-Math.max(1, ...periods.map(p => p.expense)), Math.max(1, ...periods.map(p => p.income)), 5);
    const lo = ts[0], hi = ts[ts.length - 1], y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));
    const band = (W - padL - padR) / periods.length, w = Math.min(24, band * 0.6), mid = i => padL + (i + 0.5) * band, every = Math.ceil(46 / band);
    let svg = svgOpen(W, H, 'Income, spending and net by period').replace('role="img"', 'role="group"');
    periods.forEach((p, i) => { if (p.key === selected) svg += `<rect class="sel" x="${padL + i * band}" y="${padT}" width="${band}" height="${H - padT}" rx="6"/>`; });
    svg += yAxis(ts, y, W, padL, padR);
    periods.forEach((p, i) => {
      svg += `<g class="pick" role="button" tabindex="0" data-period="${esc(p.key)}" aria-pressed="${p.key === selected}" aria-label="${esc(label(p))}: income ${money(p.income)}, spending ${money(p.expense)}"
        data-tip="${esc(`${label(p)}${p.current ? ' (so far)' : ''}\nIncome ${money(p.income)}\nSpending ${money(p.expense)}\nNet ${money(p.net)}`)}">
        <rect x="${padL + i * band}" y="${padT}" width="${band}" height="${H - padT}" fill="transparent"/>
        ${column(mid(i) - w / 2, w, y(0) - 1, y(Math.max(0, p.income)), '', false)}${column(mid(i) - w / 2, w, y(0) + 1, y(-Math.max(0, p.expense)), 'out', true)}</g>`;
      if (i % every === 0) svg += `<text x="${mid(i)}" y="${H - 8}" text-anchor="middle" pointer-events="none">${esc(label(p))}</text>`;
    });
    svg += `<line class="axis" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}" pointer-events="none"/><g pointer-events="none"><path class="line net" d="${periods.map((p, i) => `${i ? 'L' : 'M'}${mid(i)},${y(p.net)}`).join(' ')}"/>
      ${periods.map((p, i) => `<circle class="dot net" cx="${mid(i)}" cy="${y(p.net)}" r="4"/>`).join('')}</g>`;
    return svg + '</svg>';
  }, 280);
}

/** Where the money came from and went. Income sources → all income → groups → categories. */
function sankey(d) {
  const inc = d.income.rows.filter(r => r.total > 0), exp = d.expense.rows.filter(r => r.total > 0);
  const inSum = inc.reduce((s, r) => s + r.total, 0), outSum = exp.reduce((s, r) => s + r.total, 0);
  if (inSum + outSum === 0) return '<div class="empty"><b>Nothing to show</b>No income or spending in this period.</div>';
  return plot(W => {
    const wide = W >= 700, gap = wide ? 16 : 30, nodeW = 12, total = Math.max(inSum, outSum);
    const colorOf = g => `var(--c${GROUP_SLOT[g] ?? 0})`;
    const sources = inc.map(r => ({ name: r.name, value: r.total, color: 'var(--c1)' }));
    if (outSum > inSum) sources.push({ name: 'From savings', value: outSum - inSum, color: 'var(--c0)' });
    const names = [...new Set(exp.map(r => r.group))].sort((a, b) => (GROUP_SLOT[a] ?? 99) - (GROUP_SLOT[b] ?? 99));
    const groups = names.map(g => ({ name: g, value: exp.filter(r => r.group === g).reduce((s, r) => s + r.total, 0), color: colorOf(g),
      cats: exp.filter(r => r.group === g) }));
    if (inSum > outSum) groups.push({ name: 'Kept', value: inSum - outSum, color: 'var(--good)', cats: [] });
    // Small categories in a group fold into one line, so every label has room.
    for (const g of groups) {
      const keep = g.cats.filter((c, i) => i < 5 && c.total >= total * 0.008), rest = g.cats.filter(c => !keep.includes(c));
      g.cats = [...keep.map(c => ({ name: c.name, value: c.total })), ...(rest.length ? [{ name: rest.length === 1 ? rest[0].name : `${rest.length} more`, value: rest.reduce((s, c) => s + c.total, 0) }] : [])];
    }
    const leaves = wide ? groups.reduce((s, g) => s + Math.max(1, g.cats.length), 0) : groups.length;
    const H = Math.max(300, leaves * (wide ? 26 : 44) + 60), k = (H - Math.max(leaves, sources.length, groups.length) * gap) / total;
    const stack = list => { let at = 0; const h = list.reduce((s, n) => s + n.value * k + gap, -gap); at = (H - h) / 2; for (const n of list) { n.y = at; n.h = Math.max(1.5, n.value * k); at += n.value * k + gap; } };
    stack(sources); stack(groups);
    const cats = groups.flatMap(g => g.cats.map(c => ({ ...c, color: g.color, parent: g })));
    stack(cats);
    const hub = { y: (H - total * k) / 2, h: total * k };
    const X = wide ? [0, W * 0.25, W * 0.52, W - 210] : [0, W * 0.36, W - 128];
    const link = (x0, y0, x1, y1, h, color, tip) => { const m = (x0 + x1) / 2; h = Math.max(1.5, h);
      return `<path class="flow" fill="${color.replace(/"/g, '')}" data-tip="${esc(tip)}" d="M${x0},${y0} C${m},${y0} ${m},${y1} ${x1},${y1} V${y1 + h} C${m},${y1 + h} ${m},${y0 + h} ${x0},${y0 + h} Z"/>`; };
    const node = (x, n, tip) => `<rect x="${x}" y="${n.y}" width="${nodeW}" height="${n.h}" rx="3" fill="${n.color}" data-tip="${esc(tip)}"/>`;
    const pct = (n, base) => { const p = (n.value / base) * 100; return p < 1 ? '<1%' : `${Math.round(p)}%`; };
    const maxChars = wide ? 24 : 13, cut = s => (s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s);
    const text = (x, n, base) => { const y = n.y + n.h / 2 + 4; const amt = money(n.value, { whole: true });
      return wide ? `<text class="ink" x="${x}" y="${y}">${esc(cut(n.name))} <tspan fill="var(--text-2)">${amt} · ${esc(pct(n, base))}</tspan></text>`
        : `<text class="ink" x="${x}" y="${y - 6}">${esc(cut(n.name))}</text><text x="${x}" y="${y + 7}">${amt}</text>`; };
    const tipOf = (n, base) => `${n.name}\n${money(n.value)} · ${pct(n, base)}`;
    let links = '', nodes = '', at = hub.y;
    for (const s of sources) { links += link(X[0] + nodeW, s.y, X[1], at, s.value * k, s.color, tipOf(s, total)); at += s.value * k; nodes += node(X[0], s, tipOf(s, total)) + text(X[0] + nodeW + 6, s, total); }
    at = hub.y;
    for (const g of groups) { links += link(X[1] + nodeW, at, X[2], g.y, g.value * k, g.color, tipOf(g, total)); at += g.value * k; nodes += node(X[2], g, tipOf(g, total)) + text(X[2] + nodeW + 6, g, total); g.at = g.y; }
    if (wide) for (const c of cats) { links += link(X[2] + nodeW, c.parent.at, X[3], c.y, c.value * k, c.color, tipOf(c, total)); c.parent.at += c.value * k; nodes += node(X[3], c, tipOf(c, total)) + text(X[3] + nodeW + 6, c, total); }
    nodes += `<rect x="${X[1]}" y="${hub.y}" width="${nodeW}" height="${hub.h}" rx="3" fill="var(--c1)" data-tip="${esc(`Income\n${money(inSum)}`)}"/><text class="ink" x="${X[1] + nodeW / 2}" y="${hub.y - 8}" text-anchor="middle">${outSum > inSum ? 'Available' : 'Income'}</text>`;
    return svgOpen(W, H, `Money flow: ${money(inSum)} in, ${money(outSum)} out`) + links + nodes + '</svg>';
  });
}

/** Ranked horizontal bars with the exact numbers beside them (this is also the table view). */
function rankList(rows, { href, colorBy = true } = {}) {
  if (!rows.length) return '<p class="muted">Nothing in this period.</p>';
  const max = Math.max(...rows.map(r => r.total));
  return `<div class="lines">${rows.map(r => `<div class="line-item"><div class="grow"><div class="row between" style="flex-wrap:nowrap"><span class="ell">${href ? `<a href="${esc(href(r))}" style="color:inherit">${esc(r.name)}</a>` : esc(r.name)}</span>
    <span class="num nowrap"><b>${money(r.total)}</b> <span class="muted small">${r.share === null ? '' : `${(r.share * 100).toFixed(1)}%`}</span></span></div>
    <div class="bar-track" style="margin-top:5px"><div class="bar-fill" style="width:${Math.max(0, (r.total / max) * 100)}%;background:${colorBy ? `var(--c${GROUP_SLOT[r.group || r.name] ?? 0})` : 'var(--c1)'}"></div></div></div></div>`).join('')}</div>`;
}

// One tooltip for everything with data-tip, on hover and on keyboard focus.
let tipEl;
function showTip(g, x, y) {
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.id = 'chart-tip'; document.body.appendChild(tipEl); }
  if (!g) { tipEl.style.display = 'none'; return; }
  tipEl.textContent = g.dataset.tip;
  tipEl.style.display = 'block';
  tipEl.style.left = `${Math.max(4, Math.min(x + 12, innerWidth - tipEl.offsetWidth - 8))}px`;
  tipEl.style.top = `${Math.min(y + 12, innerHeight - tipEl.offsetHeight - 8)}px`;
}
document.addEventListener('mousemove', e => showTip(e.target.closest && e.target.closest('[data-tip]'), e.clientX, e.clientY));
document.addEventListener('focusin', e => { const g = e.target.closest('.chart [data-tip]'); if (g) { const r = g.getBoundingClientRect(); showTip(g, r.left + r.width / 2, r.top + 20); } });
document.addEventListener('focusout', () => showTip(null));
