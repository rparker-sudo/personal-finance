'use strict';
/* Recurring: the month's bills and income as a calendar or list, plus setup. Forecast: where checking is heading. */
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** How an occurrence turned out: [class, symbol, words]. */
function occurrenceState(r) {
  if (r.status === 'paid' || r.status === 'received') {
    const off = r.transaction && Math.abs(Math.abs(r.transaction.amount) - r.amount) > Math.max(1, r.amount * 0.05);
    return off ? ['warn', '≠', `${r.status}, but ${money(Math.abs(r.transaction.amount))} instead of ${money(r.amount)}`] : ['good', '✓', r.status];
  }
  return { late: ['warn', '!', 'not seen yet'], missed: ['bad', '✕', 'missed?'] }[r.status] || ['', '', 'upcoming'];
}
const occurrenceAmount = r => (r.transaction ? Math.abs(r.transaction.amount) : r.amount);

VIEWS.recurring = async (view, params, mount) => {
  const tab = params.get('view') || localStorage.recurringView || (innerWidth < 700 ? 'list' : 'calendar'), month = params.get('month') || thisMonth();
  const last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate();
  const [rec, sugg, cal, accounts] = await Promise.all([api('GET', '/api/recurring'), api('GET', '/api/recurring/suggestions'),
    api('GET', `/api/calendar?from=${month}-01&to=${month}-${last}`), api('GET', '/api/accounts')]);
  window.ACCOUNTS = accounts;
  const sum = (dir, done) => cal.filter(r => r.direction === dir && !r.card && (['paid', 'received'].includes(r.status) === done)).reduce((s, r) => s + occurrenceAmount(r), 0);
  const tile = (label, done, left, words) => `<div class="card stat"><div class="label">${label}</div><div class="value">${money(done + left)}</div>${meter(done, done + left, true)}<div class="row between small muted" style="margin-top:6px"><span>${money(done)} ${words[0]}</span><span>${money(left)} ${words[1]}</span></div></div>`;
  const nav = `<div class="row"><button class="iconly" id="rc-prev" aria-label="Previous month">${icon('chevron-left')}</button><b style="min-width:120px;text-align:center">${MONTHS[+month.slice(5) - 1]} ${month.slice(0, 4)}</b><button class="iconly" id="rc-next" aria-label="Next month">${icon('chevron-right')}</button></div>`;
  const lead = new Date(`${month}-01T00:00:00Z`).getUTCDay(), cells = [];
  for (let i = 0; i < lead; i++) cells.push('<div class="off"></div>');
  for (let d = 1; d <= last; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    cells.push(`<div><span class="d ${date === today() ? 'today' : ''}">${d}</span>${cal.map((r, i) => { if (r.date !== date) return ''; const [cls, mark, words] = occurrenceState(r);
      return `<button class="ev ${cls}" data-ev="${i}" title="${esc(`${r.name}, ${money(r.amount)}, ${words}`)}"><span class="ell">${mark ? `${mark} ` : ''}${esc(r.name)}</span> <b>${r.direction === 'in' ? '+' : ''}${money(occurrenceAmount(r), { whole: true })}</b></button>`; }).join('')}</div>`);
  }
  while (cells.length % 7) cells.push('<div class="off"></div>');
  const line = r => { const [cls, , words] = occurrenceState(r); return `<div class="line-item">${avatar(r.name)}<div class="grow"><div class="ell strong">${esc(r.name)}</div><div class="small muted ell">${fmtDate(r.date)}${r.account ? ` · ${esc(r.account)}` : ''}${r.autopay ? ' · autopay' : ''}</div></div>
    ${words === 'upcoming' ? '' : `<span class="tag ${cls}">${esc(words)}</span>`}<span class="num nowrap ${r.direction === 'in' ? 'pos' : ''}">${r.direction === 'in' ? '+' : ''}${money(occurrenceAmount(r))}</span></div>`; };
  const done = cal.filter(r => ['paid', 'received'].includes(r.status)), todo = cal.filter(r => !done.includes(r));
  const calendar = cal.length ? `<div class="card flush cal-wrap"><div class="cal">${WEEKDAYS.map(d => `<div class="dow">${d}</div>`).join('')}${cells.join('')}</div></div>
      <p class="legend"><span><span class="tag good">✓</span> paid or received</span><span><span class="tag warn">≠</span> different amount</span><span><span class="tag warn">!</span> not seen yet</span><span><span class="tag bad">✕</span> missed</span><span><span class="tag">no mark</span> upcoming</span></p>` : '';
  const list = cal.length ? `<div class="cols" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))"><div class="card"><h2>Still to come</h2><div class="lines">${todo.map(line).join('') || '<p class="muted">Nothing left this month.</p>'}</div></div>
      <div class="card"><h2>Done</h2><div class="lines">${done.map(line).join('') || '<p class="muted">Nothing yet.</p>'}</div></div></div>` : '';
  const bills = rec.filter(r => r.direction === 'out'), incomes = rec.filter(r => r.direction === 'in');
  const recRow = r => `<tr style="${r.active ? '' : 'opacity:.5'}"><td><b>${esc(r.name)}</b>${r.autopay ? ' <span class="tag">autopay</span>' : ''}${r.category ? `<div class="small muted">${esc(r.category)}</div>` : ''}</td>
    <td class="small">${FREQ_LABEL[r.frequency]}${r.active_months && r.active_months.split(',').length < 12 ? `<div class="muted">only ${r.active_months.split(',').map(m => MONTHS[m - 1]).join(', ')}</div>` : ''}</td>
    <td class="num">${money(r.amount)}${r.amount_mode === 'average' ? '<div class="small muted">≈ recent average</div>' : ''}</td>
    <td class="small">${r.account_name ? `${esc(r.institution_name)} · ${esc(r.account_name)}` : '—'}${r.direction === 'out' ? `<div class="muted">${r.pay_method === 'card' ? 'charged to card' : 'from bank'}</div>` : ''}</td>
    <td class="nowrap">${r.next ? fmtDate(r.next.date) : '—'}</td>
    <td class="small">${r.last ? `${esc(r.last.transaction.date)} · ${money(Math.abs(r.last.transaction.amount))}` : '<span class="muted">not matched yet</span>'}</td>
    <td><button data-redit="${r.id}">Edit</button></td></tr>`;
  const recTable = (list, empty) => list.length ? `<div class="table-scroll"><table><tr><th>Name</th><th>How often</th><th class="num">Amount</th><th>Account</th><th>Next</th><th>Last seen</th><th></th></tr>${list.map(recRow).join('')}</table></div>` : `<p class="muted">${empty}</p>`;
  const manage = `<div class="card"><div class="row" style="justify-content:space-between"><h2>Bills</h2><button class="primary" id="add-bill">+ Add bill</button></div>
      ${recTable(bills, 'No bills yet. Add them, or use the suggestions below.')}</div>
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Income sources</h2><button class="primary" id="add-income">+ Add income source</button></div>
      ${recTable(incomes, 'No income sources yet.')}
      <p class="small muted">Each source is tracked on its own: its own schedule, expected amount and category. A teacher paycheck can skip July and August; a biweekly paycheck picks up its 3-payday months automatically.</p></div>
    ${sugg.length ? `<div class="card"><h2>Found in your transactions</h2><p class="small muted">These repeat on a schedule but aren't set up yet.</p><table>
      ${sugg.map((g, i) => `<tr><td><b>${esc(g.name)}</b><div class="small muted">${g.occurrences}× · last ${esc(g.lastDate)}</div></td><td>${g.direction === 'in' ? 'income' : 'bill'} · ${FREQ_LABEL[g.frequency]}</td>
        <td class="num">${money(g.amount)}</td><td><button data-sugg="${i}">Add…</button></td></tr>`).join('')}</table></div>` : ''}`;
  view.innerHTML = `${pageHead('Recurring', seg('rc-tab', [['calendar', 'Calendar'], ['list', 'List'], ['manage', 'Manage']], tab, 'View'))}
    ${tab === 'manage' ? manage : `<div class="row" style="margin-bottom:14px">${nav}</div>
      <div class="grid">${tile('Income', sum('in', true), sum('in', false), ['received', 'to come'])}${tile('Bills', sum('out', true), sum('out', false), ['paid', 'left to pay'])}</div>
      ${sugg.length ? `<div class="notice">${sugg.length} repeating charge${sugg.length === 1 ? '' : 's'} or deposit${sugg.length === 1 ? '' : 's'} found that ${sugg.length === 1 ? "isn't" : "aren't"} set up yet. <a href="#recurring?view=manage">Review</a></div>` : ''}
      ${(tab === 'list' ? list : calendar) || `<div class="card">${emptyState('Nothing scheduled this month', 'Add your bills and paychecks to see when money moves.', '<a class="btn" href="#recurring?view=manage">Set up recurring items</a>')}</div>`}
      <p class="muted small">Credit card payments are shown on the calendar but left out of the Bills total, because the purchases already count as spending.</p>`}`;
  mount();
  const go = p => { location.hash = `#recurring?${new URLSearchParams({ view: tab, month, ...p })}`; };
  onSeg(view, 'rc-tab', v => { if (v !== 'manage') localStorage.recurringView = v; go({ view: v }); });
  if (tab !== 'manage') {
    $('#rc-prev', view).onclick = () => go({ month: monthShift(month, -1) });
    $('#rc-next', view).onclick = () => go({ month: monthShift(month, 1) });
    $$('[data-ev]', view).forEach(b => { b.onclick = () => { const r = cal[+b.dataset.ev]; r.card ? (location.hash = '#forecast') : recurringModal(rec.find(x => x.id === r.recurringId), accounts); }; });
    return;
  }
  $('#add-bill').onclick = () => recurringModal({ direction: 'out' }, accounts);
  $('#add-income').onclick = () => recurringModal({ direction: 'in' }, accounts);
  $$('[data-redit]').forEach(b => b.onclick = () => recurringModal(rec.find(r => r.id === +b.dataset.redit), accounts));
  $$('[data-sugg]').forEach(b => b.onclick = () => recurringModal({ ...sugg[+b.dataset.sugg], name: sugg[+b.dataset.sugg].name.replace(/\b\w/g, ch => ch.toUpperCase()).replace(/\B\w/g, ch => ch.toLowerCase()) }, accounts));
};

VIEWS.forecast = async (view, params, mount) => {
  const [c, accounts] = await Promise.all([api('GET', '/api/cashflow?days=60'), api('GET', '/api/accounts')]);
  window.ACCOUNTS = accounts;
  const onDay = i => c.events.filter(e => e.date === c.series[i].date);
  view.innerHTML = `${pageHead('Forecast')}
    ${cashTiles(c)}
    <div class="card"><div class="card-head"><h2>Spending cash, next 60 days</h2>
      <span class="small muted">Lowest: <b>${money(c.lowest.balance)}</b> on ${fmtDate(c.lowest.date)}</span></div>
      ${lineTime({ n: c.series.length, stepped: true, label: 'Projected spending cash by day', lines: [{ values: c.series.map(s => s.balance), end: false }], dots: c.series.map((s, i) => i).filter(i => onDay(i).length),
        labels: Object.fromEntries(c.series.map((s, i) => [i, `${MONTHS[+s.date.slice(5, 7) - 1]} ${+s.date.slice(8)}`]).filter(([i]) => i % 7 === 0)),
        tip: i => [`${fmtDate(c.series[i].date)}: ${money(c.series[i].balance)}`, ...onDay(i).map(e => `${e.label} ${signed(e.amount)}`)].join('\n') })}
      <details><summary class="small">Every scheduled move (${c.events.length})</summary><table><tr><th>Date</th><th>What</th><th class="num">Amount</th><th class="num">Balance after</th></tr>
        ${c.events.map(e => `<tr><td class="nowrap">${fmtDate(e.date)}</td><td>${esc(e.label)}${e.late ? ' <span class="tag warn">late</span>' : ''}${e.estimate ? ' <span class="small muted">(estimate)</span>' : ''}</td>
          <td class="num ${e.amount > 0 ? 'pos' : ''}">${e.amount > 0 ? '+' : '−'}${money(Math.abs(e.amount))}</td><td class="num">${money(e.balanceAfter)}</td></tr>`).join('')}</table></details>
      <p class="small muted">Starts from today's balances in your spending-cash accounts. Adds income on each source's paydays; subtracts bills paid from the bank and each card's payment on its due date. Card purchases don't move this line until the card is paid, but they already count in “Cash after cards”. <a href="#goals">Set-aside funds</a> move out as you save and come back when their bill is paid.</p>
    </div>
      <div class="card"><h2>Credit cards</h2>
        ${c.cards.length ? c.cards.map(k => `<div class="cardrow"><div class="row" style="justify-content:space-between"><b>${esc(k.institution)} · ${esc(k.name)}${k.mask ? ` ••${esc(k.mask)}` : ''}</b>
          <button data-cardedit="${k.accountId}">Set days</button></div>
          ${k.needsSetup ? '<div class="notice small">Add the statement closing day and payment due day (they\'re on your statement) to see when this card hits checking.</div>'
            : `<table class="small"><tr><td>Balance now</td><td class="num">${money(k.currentBalance)}</td></tr>
              ${k.statementBalance !== undefined ? `<tr><td>Statement closed ${esc(k.statementCloseDate)} (est.)</td><td class="num">${money(k.statementBalance)}</td></tr>
              <tr><td>Paid since</td><td class="num">${money(k.paidSinceStatement)}</td></tr>` : ''}
              <tr><td><b>Due ${fmtDate(k.nextDueDate)}</b></td><td class="num"><b>${money(k.amountDue)}</b></td></tr>
              ${k.chargesSinceClose !== undefined ? `<tr><td>New charges since close → due ${fmtDate(k.followingDueDate)}</td><td class="num">${money(k.chargesSinceClose)}</td></tr>` : ''}</table>
              ${k.estimateNote ? `<div class="small muted">${esc(k.estimateNote)}</div>` : ''}`}</div>`).join('') : '<p class="muted">No credit cards linked.</p>'}
        <p class="small muted">Statement amounts are estimated from your balance and transactions; check the card's app for the exact number.</p>
      </div>`;
  mount();
  $$('[data-cardedit]').forEach(b => b.onclick = () => editAccountModal(accounts.find(a => a.id === +b.dataset.cardedit)));
};
