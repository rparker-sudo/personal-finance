'use strict';
/* Cash flow: income against spending by period, with a flow diagram. Reports: any date range, sliced your way. */
const periodLabel = p => (/^\d{4}-\d{2}$/.test(p.key) ? monthLabel(p.key) : p.key);
const txLink = (r, by, from, to, extra = {}) => `#transactions?${new URLSearchParams({ [by === 'merchant' ? 'search' : by]: r.name, from, to, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v)) })}`;
const BY = [['category', 'Category'], ['group', 'Group'], ['merchant', 'Merchant']];

VIEWS['cash-flow'] = async (view, params, mount) => {
  const interval = params.get('by') || 'month', mode = localStorage.flowView || 'flow';
  const periods = await api('GET', `/api/flow?interval=${interval}`);
  const p = periods.find(x => x.key === params.get('period')) || periods[periods.length - 1];
  const range = `from=${p.from}&to=${p.to}`;
  let detail;
  if (mode === 'flow') detail = `<div class="card"><h2>Where the money went</h2>${sankey(await api('GET', `/api/flow/detail?${range}`))}</div>`;
  else {
    const [i, e] = await Promise.all(['income', 'expense'].map(kind => api('GET', `/api/reports?${range}&kind=${kind}&by=${mode}`)));
    const list = (title, d) => `<div class="card"><div class="card-head"><h2>${title}</h2><b class="num">${money(d.total)}</b></div>${rankList(d.rows, { href: r => txLink(r, mode, p.from, p.to), colorBy: mode !== 'merchant' })}</div>`;
    detail = `<div class="cols" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))">${list('Income', i)}${list('Spending', e)}</div>`;
  }
  const tile = (label, value, cls = '') => `<div class="card stat"><div class="label">${label}</div><div class="value ${cls}">${value}</div></div>`;
  view.innerHTML = `${pageHead('Cash flow', seg('cf-int', [['month', 'Monthly'], ['quarter', 'Quarterly'], ['year', 'Yearly']], interval, 'Period length'))}
    <div class="card"><div class="legend" style="margin-bottom:8px"><span><i style="background:var(--c1)"></i>Income</span><span><i style="background:var(--c2)"></i>Spending</span><span><i class="l" style="background:var(--text)"></i>Net</span></div>
      ${flowBars(periods, p.key, periodLabel)}
      <details><summary class="small">Table</summary><div class="table-scroll"><table><tr><th>Period</th><th class="num">Income</th><th class="num">Spending</th><th class="num">Net</th><th class="num">Savings rate</th></tr>
        ${[...periods].reverse().map(x => `<tr><td>${periodLabel(x)}</td><td class="num">${money(x.income)}</td><td class="num">${money(x.expense)}</td><td class="num ${x.net < 0 ? 'neg-strong' : ''}">${money(x.net)}</td><td class="num">${x.rate === null ? '—' : `${(x.rate * 100).toFixed(1)}%`}</td></tr>`).join('')}</table></div></details></div>
    <div class="page-head" style="margin:22px 0 14px"><h2 style="margin:0;font-size:18px">${esc(periodLabel(p))}${p.current ? ' <span class="muted small">so far</span>' : ''}</h2>${seg('cf-mode', [['flow', 'Flow'], ...BY], mode, 'Breakdown')}</div>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">${tile('Income', money(p.income))}${tile('Spending', money(p.expense))}${tile('Net', money(p.net), p.net < 0 ? 'neg-strong' : '')}${tile('Savings rate', p.rate === null ? '—' : `${(p.rate * 100).toFixed(1)}%`)}</div>
    ${detail}
    <p class="muted small">Transfers and credit card payments are left out, so moving money between your own accounts isn't counted as income or spending.</p>`;
  mount();
  onSeg(view, 'cf-int', v => { location.hash = `#cash-flow?by=${v}`; });
  onSeg(view, 'cf-mode', v => { localStorage.flowView = v; route(); });
  const pick = e => { const g = e.target.closest('[data-period]'); if (g) location.hash = `#cash-flow?${new URLSearchParams({ by: interval, period: g.dataset.period })}`; };
  $('.plot', view).addEventListener('click', pick);
  $('.plot', view).addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(e); } });
};

function reportRanges() {
  const m = thisMonth(), end = ym => `${ym}-${new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate()}`, back = n => monthShift(m, -n);
  return { this: ['This month', `${m}-01`, today()], last: ['Last month', `${back(1)}-01`, end(back(1))], '3m': ['Last 3 months', `${back(3)}-01`, end(back(1))], '6m': ['Last 6 months', `${back(6)}-01`, end(back(1))],
    '12m': ['Last 12 months', `${back(12)}-01`, end(back(1))], ytd: ['Year to date', `${m.slice(0, 4)}-01-01`, today()], custom: ['Custom dates', null, null] };
}

VIEWS.reports = async (view, params, mount) => {
  const ranges = reportRanges(), accounts = await api('GET', '/api/accounts');
  const o = { kind: params.get('kind') || 'expense', by: params.get('by') || 'category', range: params.get('range') || '6m', accountId: params.get('accountId') || '', tagId: params.get('tagId') || '', from: params.get('from') || '', to: params.get('to') || '' };
  if (o.range !== 'custom') [, o.from, o.to] = ranges[o.range] || ranges['6m'];
  const d = await api('GET', `/api/reports?${new URLSearchParams(Object.fromEntries(['kind', 'by', 'from', 'to', 'accountId', 'tagId'].filter(k => o[k]).map(k => [k, o[k]])))}`);
  const spend = o.kind === 'expense', word = spend ? 'spending' : 'income', diff = d.total - d.previous.total, shown = d.rows.slice(0, 50);
  const opt = (v, l, cur) => `<option value="${esc(v)}" ${String(v) === cur ? 'selected' : ''}>${esc(l)}</option>`;
  const change = r => { const x = r.total - r.previous; return !r.previous ? '<span class="muted">new</span>' : Math.abs(x) < 0.5 ? '<span class="muted">same</span>' : `${x > 0 ? '▲' : '▼'} ${money(Math.abs(x), { whole: true })}`; };
  view.innerHTML = `${pageHead('Reports', seg('rp-kind', [['expense', 'Spending'], ['income', 'Income']], o.kind, 'Report'))}
    <div class="filters"><select data-o="range" aria-label="Dates">${Object.entries(ranges).map(([k, [l]]) => opt(k, l, o.range)).join('')}</select>
      ${o.range === 'custom' ? `<input type="date" data-o="from" value="${esc(o.from)}" aria-label="From"><input type="date" data-o="to" value="${esc(o.to)}" aria-label="To">` : ''}
      <select data-o="accountId" aria-label="Account">${opt('', 'All accounts', o.accountId)}${accounts.map(a => opt(a.id, accountLabel(a), o.accountId)).join('')}</select>
      <select data-o="tagId" aria-label="Tag">${opt('', 'Any tag', o.tagId)}${TAGS.map(t => opt(t.id, t.name, o.tagId)).join('')}</select>
      ${seg('rp-by', BY, o.by, 'Group by')}</div>
    <div class="grid"><div class="card stat"><div class="label">Total ${word}</div><div class="value">${money(d.total)}</div><div class="small muted">${d.count} transaction${d.count === 1 ? '' : 's'}</div></div>
      <div class="card stat"><div class="label">Average per month</div><div class="value">${money(d.monthlyAverage)}</div><div class="small muted">over ${d.months.length} month${d.months.length === 1 ? '' : 's'}</div></div>
      <div class="card stat"><div class="label">Compared with ${fmtDate(d.previous.from).slice(4)} – ${fmtDate(d.previous.to).slice(4)}</div><div class="value">${d.previous.total ? `${diff >= 0 ? '▲' : '▼'} ${money(Math.abs(diff))}` : '—'}</div><div class="small muted">${d.previous.total ? `${Math.abs((diff / d.previous.total) * 100).toFixed(0)}% ${diff >= 0 ? 'more' : 'less'} ${word}` : 'nothing to compare with'}</div></div></div>
    ${d.months.length > 1 ? `<div class="card"><h2>${spend ? 'Spending' : 'Income'} by month</h2>${barChart(d.months.map(m => ({ label: monthLabel(m.month), value: m.total })), { label: `${word} by month` })}</div>` : ''}
    <div class="card table-scroll"><h2>By ${o.by}</h2>${shown.length ? `<table><tr><th>${BY.find(b => b[0] === o.by)[1]}</th><th style="width:30%"><span class="skip">Share</span></th><th class="num">Total</th><th class="num">Share</th><th class="num">Change</th><th class="num">Count</th></tr>
      ${shown.map(r => `<tr><td><a href="${esc(txLink(r, o.by, o.from, o.to, { accountId: o.accountId, tagId: o.tagId }))}">${esc(o.by === 'merchant' ? tidy(r.name) : r.name)}</a></td>
        <td style="vertical-align:middle"><div class="bar-track"><div class="bar-fill" style="width:${Math.max(0, (r.total / Math.max(1, d.rows[0].total)) * 100)}%;background:${o.by === 'merchant' || !spend ? 'var(--c1)' : `var(--c${GROUP_SLOT[r.group] ?? 0})`}"></div></div></td>
        <td class="num">${money(r.total)}</td><td class="num">${r.share === null ? '—' : `${(r.share * 100).toFixed(1)}%`}</td><td class="num">${change(r)}</td><td class="num">${r.count}</td></tr>`).join('')}</table>
      ${d.rows.length > shown.length ? `<p class="muted small">Showing the largest 50 of ${d.rows.length}.</p>` : ''}` : emptyState(`No ${word} here`, 'Try a longer date range or fewer filters.')}</div>`;
  mount();
  const go = ch => { const n = { ...o, ...ch }; if (n.range !== 'custom') { delete n.from; delete n.to; } location.hash = `#reports?${new URLSearchParams(Object.entries(n).filter(([, v]) => v))}`; };
  onSeg(view, 'rp-kind', v => go({ kind: v })); onSeg(view, 'rp-by', v => go({ by: v }));
  $$('[data-o]', view).forEach(el => { el.onchange = () => go({ [el.dataset.o]: el.value }); });
};
