'use strict';
/* Budget: plan by category, or with one flexible number. Categories sit in groups you can change. */
const BUCKET_INFO = { fixed: ['Fixed', 'The same every month, like rent and insurance'], nonmonthly: ['Non-monthly', 'Comes up now and then, like travel and taxes'], flex: ['Flexible', 'Everything you decide day to day'] };

VIEWS.budgets = async (view, params, mount) => {
  const month = params.get('month') || thisMonth(), mode = STATUS.settings.budget_mode === 'flex' ? 'flex' : 'category', now = month === thisMonth();
  const [d, ins] = await Promise.all([api('GET', `/api/budgets?month=${month}`), now ? api('GET', '/api/insights') : null]);
  const cat = Object.fromEntries(CATEGORIES.map(c => [c.name, c]));
  const b = d.buckets, planned = mode === 'flex' ? b.fixed.budget + b.nonmonthly.budget + b.flex.budget : d.totalBudget;
  const unplanned = CATEGORIES.filter(c => !c.archived && ((c.kind === 'expense' && !d.rows.some(r => r.category === c.name)) || (c.kind === 'income' && !d.income.rows.some(r => r.category === c.name))));
  const last = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate(), daysLeft = now ? last - +today().slice(8) + 1 : 0;

  // A set-aside fund: planned amount and balance come from the fund, which is edited on the Goals page.
  const fundRow = r => `<div class="bud"><div><a href="#goals">${esc(r.category)}</a> <span class="tag" title="The bill is paid from money set aside each month">set aside</span></div>
    <div class="r num">${money(r.budget)}</div>
    <div class="r num act"><a href="#transactions?${new URLSearchParams({ category: r.category, month })}" style="color:inherit" aria-label="${esc(r.category)} transactions, ${money(r.spent)}">${money(r.spent)}</a>${r.spent > 0 ? '<div class="small muted">from the fund</div>' : ''}</div>
    <div class="r num">${r.remaining < 0 ? `<span class="tag bad">${money(-r.remaining)} short</span>` : `${money(r.remaining)}<div class="small muted">saved</div>`}</div>${meter(r.spent, r.available, true)}</div>`;
  const expenseRow = r => r.fund ? fundRow(r) : `<div class="bud"><div><button class="name" data-edit="${esc(r.category)}">${esc(r.category)}</button>
      ${r.isOverride ? ' <span class="tag accent">this month only</span>' : ''}${r.rolloverOn ? ` <span class="tag" title="Carried in from earlier months">rollover ${r.rollover ? signed(r.rollover) : 'on'}</span>` : ''}</div>
    <div><input type="number" step="1" min="0" data-plan="${esc(r.category)}" value="${r.budget ?? ''}" placeholder="—" aria-label="Budget for ${esc(r.category)}"></div>
    <div class="r num act"><a href="#transactions?${new URLSearchParams({ category: r.category, month })}" style="color:inherit" aria-label="${esc(r.category)} transactions, ${money(r.spent)}">${money(r.spent)}</a></div>
    <div class="r num">${r.remaining === null ? '<span class="muted small">no budget</span>' : r.remaining < 0 ? `<span class="tag bad">${money(-r.remaining)} over</span>` : money(r.remaining)}</div>
    ${r.available !== null ? meter(r.spent, r.available, r.bucket === 'fixed') : ''}</div>`;
  const sum = (list, k) => list.reduce((s, r) => s + (r[k] || 0), 0);
  const section = (title, note, list, tot) => `<div class="card flush"><div class="bud sum"><div>${title}${note ? `<div class="small muted" style="font-weight:400">${note}</div>` : ''}</div><div class="r num">${tot.budgetHtml ?? money(tot.budget)}</div><div class="r num act">${money(tot.spent)}</div>
      <div class="r num ${tot.remaining < 0 ? 'neg-strong' : ''}">${money(tot.remaining)}</div>${meter(tot.spent, tot.spent + tot.remaining, true)}</div>${list.map(expenseRow).join('')}</div>`;
  const groups = [...new Set(d.rows.map(r => r.group))].sort((x, y) => (GROUP_SLOT[x] ?? 99) - (GROUP_SLOT[y] ?? 99) || x.localeCompare(y));
  const head = '<div class="bud head"><div>Category</div><div class="r">Budget</div><div class="r act">Actual</div><div class="r">Left</div></div>';
  const expenses = mode === 'flex'
    ? Object.entries(BUCKET_INFO).map(([k, [name, note]]) => section(name, note, d.rows.filter(r => r.bucket === k), { ...b[k],
      budgetHtml: k === 'flex' ? `<input type="number" min="0" step="10" id="flex-number" value="${b.flex.isCustom ? b.flex.budget : ''}" placeholder="${b.flex.categorySum}" aria-label="Flexible budget for the month">` : undefined })).join('')
    : groups.map(g => { const list = d.rows.filter(r => r.group === g); return section(`<span class="row" style="gap:8px"><i class="swatch" style="background:var(--c${GROUP_SLOT[g] ?? 0})"></i>${esc(g)}</span>`, '', list,
      { budget: sum(list, 'budget'), spent: sum(list, 'spent'), remaining: sum(list, 'available') - sum(list, 'spent') }); }).join('');
  const left = d.income.totalPlanned - planned, flexLeft = b.flex.remaining;
  const kv = (k, v, cls = '') => `<div class="kv ${cls}"><span>${k}</span><span class="num">${v}</span></div>`;
  const strong = n => `<span class="${n < 0 ? 'neg-strong' : 'pos'}">${n < 0 ? '−' : ''}${money(Math.abs(n))}</span>`;
  view.innerHTML = `${pageHead('Budget', `<button class="iconly" id="bm-prev" aria-label="Previous month">${icon('chevron-left')}</button><input type="month" id="bm" value="${month}" aria-label="Month"><button class="iconly" id="bm-next" aria-label="Next month">${icon('chevron-right')}</button>
      ${seg('bd-mode', [['category', 'By category'], ['flex', 'Flex']], mode, 'Budget style')}`)}
    <div class="cols"><div>
      <div class="card flush"><div class="bud head"><div>Income</div><div class="r">Planned</div><div class="r act">Received</div><div class="r">Difference</div></div>
        ${d.income.rows.map(r => `<div class="bud"><div><button class="name" data-edit="${esc(r.category)}">${esc(r.category)}</button>${r.isOverride ? ' <span class="tag accent">this month only</span>' : ''}
            ${r.expectedFromSchedule === null ? '' : `<div class="small muted">${r.paydays} payday${r.paydays === 1 ? '' : 's'}, about ${money(r.expectedFromSchedule, { whole: true })}</div>`}</div>
          <div><input type="number" step="1" min="0" data-plan="${esc(r.category)}" value="${r.budget ?? ''}" placeholder="—" aria-label="Planned ${esc(r.category)}"></div><div class="r num act">${money(r.received)}</div>
          <div class="r num">${r.diff === null ? '<span class="muted">—</span>' : `<span class="${r.diff >= 0 ? 'pos' : ''}">${signed(r.diff)}</span>`}</div></div>`).join('') || '<p class="muted" style="padding:0 18px 14px;margin:0">No income planned or received this month.</p>'}
        <div class="bud sum"><div>Total income</div><div class="r num">${money(d.income.totalPlanned)}</div><div class="r num act">${money(d.income.totalActual)}</div><div class="r num">${signed(d.income.totalActual - d.income.totalPlanned)}</div></div></div>
      ${d.rows.length ? head + expenses : `<div class="card">${emptyState('No spending budget yet', 'Fill it in from your recent averages, or add categories one at a time.')}</div>`}
      <div class="row">${unplanned.length ? `<select id="nb-cat" aria-label="Category to add">${unplanned.map(c => `<option>${esc(c.name)}</option>`).join('')}</select><input type="number" min="0" id="nb-amt" placeholder="Per month" aria-label="Amount per month" style="width:120px"><button id="nb-add">Add to budget</button>` : ''}
        <button id="bd-fill">Fill in from my averages</button></div>
      <p class="muted small">Amounts apply to every month. Choose a category's name to change just one month, turn on rollover, or move it to another group. Card purchases count when you make them, so paying the card isn't counted again.${d.rows.some(r => r.fund) ? ' For set-aside funds, the monthly deposit counts, not the bill it later pays.' : ''}</p>
    </div><div>
      ${mode === 'flex' ? `<div class="card"><div class="muted small">Flexible money left</div><div class="hero ${flexLeft < 0 ? 'neg-strong' : ''}">${money(flexLeft)}</div>${meter(b.flex.spent, b.flex.budget)}
        <p class="muted small" style="margin-bottom:0">${money(b.flex.spent)} of ${money(b.flex.budget)} spent.${now && flexLeft > 0 ? ` That's ${money(flexLeft / daysLeft)} a day for the ${daysLeft} day${daysLeft === 1 ? '' : 's'} left.` : ''}</p></div>`
      : `<div class="card"><div class="muted small">Left to budget</div><div class="hero ${left < 0 ? 'neg-strong' : ''}">${money(left)}</div><p class="muted small" style="margin-bottom:0">${left < 0 ? 'You plan to spend more than you expect to bring in.' : 'Planned income you haven\'t given a job. It becomes savings.'}</p></div>`}
      <div class="card"><h2>Plan</h2>${kv('Income', money(d.income.totalPlanned))}${mode === 'flex' ? Object.entries(BUCKET_INFO).map(([k, [n]]) => kv(n, money(b[k].budget))).join('') : kv('Spending', money(planned))}${kv('Planned savings', strong(left), 'top')}
        <h2 style="margin-top:20px">So far</h2>${kv('Income', money(d.income.totalActual))}${kv(d.rows.some(r => r.fund) ? 'Spending and set-asides' : 'Spending', money(d.totalSpent))}${kv(d.actualNet < 0 ? 'Short' : 'Saved', strong(d.actualNet), 'top')}</div>
      ${ins ? `<div class="card"><h2>Insights</h2>${insightList(ins)}</div>` : ''}
    </div></div>`;
  mount();
  const go = m => { if (m) location.hash = `#budgets?month=${m}`; };
  $('#bm', view).onchange = e => go(e.target.value);
  $('#bm-prev', view).onclick = () => go(monthShift(month, -1));
  $('#bm-next', view).onclick = () => go(monthShift(month, 1));
  onSeg(view, 'bd-mode', async v => { try { await api('PUT', '/api/settings', { budget_mode: v }); await loadStatus(); route(); } catch (e) { fail(e); } });
  const save = async (category, m, amount) => { try { await api('PUT', '/api/budgets', { category, month: m, amount: amount === '' ? null : amount }); await route(); } catch (e) { fail(e); } };
  const overridden = new Set([...d.rows, ...d.income.rows].filter(r => r.isOverride).map(r => r.category));
  $$('[data-plan]', view).forEach(i => { i.onchange = () => save(i.dataset.plan, overridden.has(i.dataset.plan) ? month : null, i.value); });
  $$('[data-edit]', view).forEach(x => { x.onclick = () => budgetCategoryModal(cat[x.dataset.edit], [...d.rows, ...d.income.rows].find(r => r.category === x.dataset.edit), month); });
  if ($('#nb-add', view)) $('#nb-add', view).onclick = () => { if ($('#nb-amt', view).value === '') return toast('Enter an amount'); save($('#nb-cat', view).value, null, $('#nb-amt', view).value); };
  if ($('#flex-number', view)) $('#flex-number', view).onchange = async e => { try { await api('PUT', '/api/settings', { flex_budget: e.target.value }); route(); } catch (err) { fail(err); } };
  $('#bd-fill', view).onclick = fillBudgetModal;
};

async function budgetCategoryModal(c, r, month) {
  const isExp = c.kind === 'expense', groups = isExp ? await api('GET', '/api/groups').catch(() => []) : [];
  const body = openModal(`<h2>${esc(c.name)}</h2>
    <label><span>Every month</span><input type="number" min="0" step="1" id="bc-def" value="${r.defaultBudget ?? ''}" placeholder="No budget"></label>
    <label><span>Only ${MONTHS[+month.slice(5) - 1]} ${month.slice(0, 4)}</span><input type="number" min="0" step="1" id="bc-ovr" value="${r.isOverride ? r.budget : ''}" placeholder="Same as every month"></label>
    ${isExp ? `<label><span>Group</span><input id="bc-group" list="bc-groups" value="${esc(c.group)}"><datalist id="bc-groups">${groups.map(g => `<option>${esc(g)}</option>`).join('')}</datalist></label>
      <label><span>In a flex budget, this is</span><select id="bc-bucket">${Object.entries(BUCKET_INFO).map(([k, [n, note]]) => `<option value="${k}" ${c.bucket === k ? 'selected' : ''}>${n}: ${note.toLowerCase()}</option>`).join('')}</select></label>
      <label class="row"><input type="checkbox" id="bc-roll" ${c.rollover_from ? 'checked' : ''}> Roll over what's left (or overspent) to the next month</label>
      <p class="muted small" style="margin:0">${c.rollover_from ? `On since ${monthLabel(c.rollover_from)}. Turning it off clears what has built up. Changing the every-month amount also changes what earlier months carried.` : 'Starts with this month. Good for costs that come up a few times a year.'}</p>` : ''}
    <div class="dialog-foot"><div><button id="bc-cancel">Cancel</button><button class="primary" id="bc-save">Save</button></div></div>`, 'narrow');
  $('#bc-cancel', body).onclick = closeModal;
  $('#bc-save', body).onclick = async () => {
    const v = s => { const x = $(s, body).value; return x === '' ? null : x; };
    try {
      await api('PUT', '/api/budgets', { category: c.name, month: null, amount: v('#bc-def') });
      await api('PUT', '/api/budgets', { category: c.name, month, amount: v('#bc-ovr') });
      if (isExp) {
        const ch = { rollover: $('#bc-roll', body).checked }, g = $('#bc-group', body).value.trim(), k = $('#bc-bucket', body).value;
        if (g !== c.group) ch.group = g;
        if (k !== c.bucket) ch.bucket = k;
        await api('PUT', `/api/categories/${encodeURIComponent(c.name)}`, ch);
      }
      await loadStatus(); closeModal(); route();
    } catch (e) { fail(e); }
  };
}

async function fillBudgetModal() {
  let s;
  try { s = await api('GET', '/api/budgets/suggestions'); } catch (e) { return fail(e); }
  if (!s.rows.length) return toast(s.months ? 'Every category you spend in already has a budget' : 'This needs at least one full month of transactions');
  const body = openModal(`<h2>Fill in from your averages</h2><p class="muted">Based on your last ${s.months === 1 ? 'full month' : `${s.months} full months`}. Only categories without a budget are listed.</p>
    <div class="lines">${s.rows.map((r, i) => `<div class="line-item"><label class="row grow" style="margin:0"><input type="checkbox" data-s="${i}" checked> <span style="font-size:14px;color:var(--text)">${esc(r.category)}</span></label><span class="muted small num">averages ${money(r.average)}</span><input type="number" min="0" data-m="${i}" value="${r.amount}" style="width:100px" aria-label="Budget for ${esc(r.category)}"></div>`).join('')}</div>
    <div class="dialog-foot"><div><button id="fb-cancel">Cancel</button><button class="primary" id="fb-save">Add budgets</button></div></div>`, 'narrow');
  $('#fb-cancel', body).onclick = closeModal;
  $('#fb-save', body).onclick = async () => {
    try {
      for (const [i, r] of s.rows.entries()) if ($(`[data-s="${i}"]`, body).checked && $(`[data-m="${i}"]`, body).value !== '') await api('PUT', '/api/budgets', { category: r.category, month: null, amount: $(`[data-m="${i}"]`, body).value });
      closeModal(); toast('Budgets added'); route();
    } catch (e) { fail(e); }
  };
}
