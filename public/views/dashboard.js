'use strict';
/* Dashboard: a set of widgets you can hide and reorder. Each loads on its own, so one failing doesn't take the rest down. */
const WIDGETS = {
  networth: ['Net worth', async () => {
    const d = await api('GET', `/api/networth?from=${addDaysStr(today(), -90)}`);
    if (!d.accounts.length) return emptyState('No accounts yet', 'Link a bank or import a CSV to see what you have and owe.', '<a class="btn" href="#accounts">Add an account</a>');
    return `<div class="hero">${money(d.net)}</div>
      <div class="small muted" style="margin:4px 0 10px">${changeText(d.change)} in the last ${d.series.length - 1} days</div>${netWorthChart(d, 150)}`;
  }, 'accounts'],
  spending: ['Spending this month', async () => {
    const d = await api('GET', '/api/spending-pace'), diff = d.spent - d.lastMonthSameDay;
    const n = Math.max(d.daysInMonth, d.previous.length), m = MONTHS[+d.month.slice(5) - 1], pm = MONTHS[+d.previousMonth.slice(5) - 1];
    return `<div class="hero">${money(d.spent)}</div><div class="small muted" style="margin:4px 0 10px">${Math.abs(diff) < 1 ? `Even with ${pm} at this point` : `${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than ${pm} at this point`}</div>
      ${lineTime({ n, height: 170, label: `Running total of spending, ${m} against ${pm}`, lines: [{ values: d.previous, cls: 'prev', end: false }, { values: d.current, area: true }],
        labels: Object.fromEntries([0, 7, 14, 21, n - 1].map(i => [i, `Day ${i + 1}`])),
        tip: i => [`Day ${i + 1}`, d.current[i] === undefined ? '' : `${m} ${money(d.current[i])}`, d.previous[i] === undefined ? '' : `${pm} ${money(d.previous[i])}`].filter(Boolean).join('\n') })}
      <div class="legend"><span><i class="l" style="background:var(--c1)"></i>${m}</span><span><i class="l" style="background:var(--c0)"></i>${pm}</span></div>`;
  }, 'reports'],
  budget: ['Budget', async () => {
    const d = await api('GET', `/api/budgets?month=${thisMonth()}`);
    if (!d.rows.some(r => r.budget !== null)) return emptyState('No budget yet', 'Start from what you usually spend.', '<a class="btn" href="#budgets">Set up a budget</a>');
    const line = (name, spent, cap, calm) => `<div style="margin-bottom:12px"><div class="row between"><span>${esc(name)}</span><span class="num small"><b>${money(spent, { whole: true })}</b> <span class="muted">of ${money(cap, { whole: true })}</span></span></div>${meter(spent, cap, calm)}</div>`;
    const flexMode = STATUS.settings.budget_mode === 'flex', b = d.buckets;
    const rows = flexMode ? [line('Fixed', b.fixed.spent, b.fixed.budget + b.fixed.rollover, true), line('Non-monthly', b.nonmonthly.spent, b.nonmonthly.budget + b.nonmonthly.rollover), line('Flexible', b.flex.spent, b.flex.budget)]
      : [line('All spending', d.totalSpent, d.totalBudget, true), ...d.rows.filter(r => !r.fund && r.available > 0 && r.bucket !== 'fixed').sort((x, y) => y.spent / y.available - x.spent / x.available).slice(0, 4).map(r => line(r.category, r.spent, r.available))];
    return rows.join('');
  }, 'budgets'],
  cash: ['Cash until payday', async () => {
    const c = await api('GET', '/api/cashflow?days=45');
    return `<div class="hero">${money(c.safeToSpendBeforeNextIncome)}</div><div class="small muted" style="margin:4px 0 10px">safe to spend${c.nextIncome ? ` until ${fmtDate(c.nextIncome.date)}, after bills and card payments due before then` : ', after scheduled bills and card payments'}</div>
      <div class="kv"><span class="muted">Spending cash</span><span class="num">${money(c.cash.total)}</span></div>
      <div class="kv"><span class="muted">Owed on credit cards</span><span class="num">${money(c.cash.cardsOwed)}</span></div>
      ${c.cash.fundsToMove ? `<div class="kv"><span class="muted">To move from set-aside funds</span><span class="num">${money(c.cash.fundsToMove)}</span></div>` : ''}
      <div class="kv top"><span>Cash after cards</span><span class="num ${c.cash.afterCards < 0 ? 'neg-strong' : ''}">${money(c.cash.afterCards)}</span></div>`;
  }, 'forecast'],
  transactions: ['Latest transactions', async () => {
    const txs = await api('GET', '/api/transactions?limit=6');
    if (!txs.length) return emptyState('No transactions yet', 'They appear here after a sync or CSV import.');
    return `<div class="lines">${txs.map(t => `<div class="line-item">${avatar(payee(t))}<div class="grow"><div class="ell strong">${esc(payee(t))}</div><div class="small muted ell">${esc(t.category)} · ${fmtDate(t.date)}</div></div>
      <span class="num ${t.amount > 0 ? 'pos' : ''}">${t.amount > 0 ? '+' : ''}${money(t.amount > 0 ? t.amount : -t.amount)}</span></div>`).join('')}</div>`;
  }, 'transactions'],
  recurring: ['Coming up', async () => {
    const cal = await api('GET', `/api/calendar?from=${today()}&to=${addDaysStr(today(), 14)}`);
    return calendarList(cal.filter(c => c.status !== 'paid' && c.status !== 'received').slice(0, 6));
  }, 'recurring'],
  goals: ['Goals', async () => {
    const [{ goals }, funds] = await Promise.all([api('GET', '/api/goals'), api('GET', '/api/funds')]);
    if (!goals.length && !funds.length) return emptyState('No goals yet', 'Save for something, or plan a debt payoff.', '<a class="btn" href="#goals">Add a goal</a>');
    const fundLine = f => `<div style="margin-bottom:12px"><div class="row between"><span>${esc(f.name)}</span><span class="num small"><b>${money(f.available, { whole: true })}</b>${f.nextBill ? ` <span class="muted">of ${money(f.nextBill.amount, { whole: true })}</span>` : ' <span class="muted">set aside</span>'}</span></div>${goalBar({ progress: f.nextBill && f.nextBill.amount ? Math.min(1, Math.max(0, f.available / f.nextBill.amount)) : 0 })}</div>`;
    return funds.slice(0, 2).map(fundLine).join('') + goals.slice(0, 4).map(g => `<div style="margin-bottom:12px"><div class="row between"><span>${esc(g.name)}</span><span class="num small"><b>${money(g.kind === 'save' ? g.saved : g.paid, { whole: true })}</b> <span class="muted">${g.kind === 'save' ? 'of' : 'paid of'} ${money(g.kind === 'save' ? g.target_amount : g.start, { whole: true })}</span></span></div>${goalBar(g)}</div>`).join('');
  }, 'goals'],
  insights: ['Insights', async () => insightList(await api('GET', '/api/insights'), 6), 'budgets'],
};
const emptyState = (title, text, action = '') => `<div class="empty"><b>${esc(title)}</b>${esc(text)}${action ? `<div>${action}</div>` : ''}</div>`;
/** Spent against a cap. `calm` skips the "nearly there" colour, for costs that are meant to use the whole amount. */
const meter = (spent, cap, calm = false) => { const pct = cap > 0 ? (spent / cap) * 100 : spent > 0 ? 100 : 0, over = spent > cap + 0.004;
  return `<div class="bar-track" style="margin-top:5px" role="img" aria-label="${Math.round(pct)}% used${over ? ', over budget' : ''}" title="${Math.round(pct)}% used"><div class="bar-fill ${over ? 'over' : pct >= 85 && !calm ? 'near' : ''}" style="width:${Math.min(100, Math.max(0, pct))}%"></div></div>`; };
const changeText = n => (Math.abs(n) < 0.005 ? 'No change' : `<span class="${n > 0 ? 'pos' : 'neg-strong'}">${n > 0 ? '▲' : '▼'} ${money(Math.abs(n))}</span>`);

function netWorthChart(d, height = 220) {
  // Up to about 120 points: enough for the shape, light enough to hover.
  const step = Math.max(1, Math.ceil(d.series.length / 120)), pts = d.series.filter((_, i) => (d.series.length - 1 - i) % step === 0);
  const every = Math.max(1, Math.floor(pts.length / 6));
  return lineTime({ n: pts.length, height, zero: false, label: 'Net worth over time', lines: [{ values: pts.map(p => p.net), area: true }],
    labels: Object.fromEntries(pts.map((p, i) => [i, `${MONTHS[+p.date.slice(5, 7) - 1]} ${d.series.length > 300 ? p.date.slice(2, 4) : +p.date.slice(8)}`]).filter(([i]) => i % every === 0)),
    tip: i => `${fmtDate(pts[i].date)}, ${pts[i].date.slice(0, 4)}\nNet worth ${money(pts[i].net)}\nHave ${money(pts[i].assets)}\nOwe ${money(pts[i].debts)}` });
}

function dashboardLayout() {
  let saved = [];
  try { saved = JSON.parse(STATUS.settings.dashboard || '[]'); } catch { /* fall back to the default order */ }
  const known = saved.filter(w => WIDGETS[w.id]);
  return [...known, ...Object.keys(WIDGETS).filter(id => !known.some(w => w.id === id)).map(id => ({ id, on: true }))];
}

VIEWS.dashboard = async (view, params, mount) => {
  const layout = dashboardLayout().filter(w => w.on);
  const status = await api('GET', '/api/overview');
  view.innerHTML = `${pageHead('Dashboard', `<button id="customize">${icon('sliders-horizontal', 16)} Customize</button>`)}
    ${status.needsLogin.length ? `<div class="notice bad">${status.needsLogin.map(i => esc(i.institution_name)).join(', ')} needs you to log in again. Go to <a href="#accounts">Accounts</a> and choose Reconnect (this reuses the same slot).</div>` : ''}
    <div class="widgets">${layout.map(({ id }) => `<section class="card" data-widget="${id}"><div class="card-head"><h2>${WIDGETS[id][0]}</h2>${WIDGETS[id][2] ? `<a class="small" href="#${WIDGETS[id][2]}" aria-label="Open ${NAV.find(n => n && n[0] === WIDGETS[id][2])[1]}">Open</a>` : ''}</div><div class="w-body"><div class="skeleton"></div></div></section>`).join('')
      || emptyState('Every widget is hidden', 'Choose Customize to bring some back.')}</div>`;
  $('#customize', view).onclick = customizeDashboard;
  const fill = Promise.all(layout.map(async ({ id }) => {
    const body = $(`[data-widget="${id}"] .w-body`, view);
    try { body.innerHTML = await WIDGETS[id][1](); } catch (e) { body.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
  }));
  // Show the page as soon as everything local is in, or after a moment if something is slow.
  await Promise.race([fill, new Promise(r => setTimeout(r, 400))]);
  mount();
};

function customizeDashboard() {
  const layout = dashboardLayout();
  const body = openModal(`<h2>Customize dashboard</h2><p class="muted">Choose what to show and in what order.</p><div id="cz"></div>
    <div class="dialog-foot"><div><button id="cz-cancel">Cancel</button><button class="primary" id="cz-save">Save</button></div></div>`, 'narrow');
  const draw = focus => {
    $('#cz', body).innerHTML = layout.map((w, i) => `<div class="line-item"><label class="row grow" style="margin:0"><input type="checkbox" data-i="${i}" ${w.on ? 'checked' : ''}> ${WIDGETS[w.id][0]}</label>
      <button class="ghost iconly" data-up="${i}" aria-label="Move ${WIDGETS[w.id][0]} up" ${i ? '' : 'disabled'}>${icon('arrow-up', 16)}</button><button class="ghost iconly" data-down="${i}" aria-label="Move ${WIDGETS[w.id][0]} down" ${i < layout.length - 1 ? '' : 'disabled'}>${icon('arrow-down', 16)}</button></div>`).join('');
    $$('[data-i]', body).forEach(c => { c.onchange = () => { layout[+c.dataset.i].on = c.checked; }; });
    const move = (i, to, key) => { layout.splice(to, 0, layout.splice(i, 1)[0]); draw(`[data-${key}="${to}"]`); };
    $$('[data-up]', body).forEach(b => { b.onclick = () => move(+b.dataset.up, +b.dataset.up - 1, 'up'); });
    $$('[data-down]', body).forEach(b => { b.onclick = () => move(+b.dataset.down, +b.dataset.down + 1, 'down'); });
    if (focus) $(focus, body)?.focus();
  };
  draw();
  $('#cz-cancel', body).onclick = closeModal;
  $('#cz-save', body).onclick = async () => { try { await api('PUT', '/api/settings', { dashboard: JSON.stringify(layout) }); await loadStatus(); closeModal(); route(); } catch (e) { fail(e); } };
}
