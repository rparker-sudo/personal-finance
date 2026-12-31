'use strict';
/* Goals: save toward something, or pay a card or loan down. */
const GOAL_STATUS = { done: ['good', '✓ Done'], ahead: ['good', '▲ Ahead'], on_track: ['good', '✓ On track'], at_risk: ['warn', '! At risk'], no_plan: ['', 'No plan yet'] };
const goalBar = g => `<div class="bar-track" style="margin-top:6px" role="img" aria-label="${Math.round((g.progress || 0) * 100)}% there"><div class="bar-fill ${g.status === 'done' ? 'done' : ''}" style="width:${(g.progress || 0) * 100}%"></div></div>`;
const longMonth = ym => `${MONTHS[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;

VIEWS.goals = async (view, params, mount) => {
  const [{ goals, accounts: held }, accounts, funds] = await Promise.all([api('GET', '/api/goals'), api('GET', '/api/accounts'), api('GET', '/api/funds')]);
  const save = goals.filter(g => g.kind === 'save'), pay = goals.filter(g => g.kind === 'paydown');
  const top = g => `<div class="card-head"><h2>${esc(g.name)}</h2><span class="tag ${GOAL_STATUS[g.status][0]}">${GOAL_STATUS[g.status][1]}</span></div>`;
  const kv = (k, v) => `<div class="kv"><span class="muted">${k}</span><span class="num">${v}</span></div>`;
  const saveCard = g => `<div class="card">${top(g)}<div class="hero">${money(g.saved)}</div><div class="small muted">of ${money(g.target_amount)}${g.progress === null ? '' : `, ${Math.round(g.progress * 100)}%`}</div>${goalBar(g)}<div style="margin:12px 0">
      ${g.target_date ? kv('Target date', longMonth(g.target_date)) : ''}${g.monthly ? kv('You plan', `${money(g.monthly)} a month`) : ''}${g.neededPerMonth && g.left ? kv('Needed', `${money(g.neededPerMonth)} a month`) : ''}${g.doneBy ? kv('At your plan, done by', longMonth(g.doneBy)) : ''}
      ${g.account_name ? kv('Kept in', `${esc(g.account_name)}${g.use_balance ? ' (whole balance)' : ''}`) : ''}</div>
    <div class="row">${g.use_balance ? '' : `<button class="primary" data-add="${g.id}">Add or take out</button>`}<button data-gedit="${g.id}">Edit</button></div>
    ${g.contributions.length ? `<details style="margin-top:12px"><summary class="small">History (${g.contributions.length})</summary>${g.contributions.map(c => `<div class="kv small"><span>${fmtDate(c.date)}, ${c.date.slice(0, 4)}${c.note ? ` · ${esc(c.note)}` : ''}</span><span class="row" style="gap:6px"><span class="num ${c.amount > 0 ? 'pos' : ''}">${signed(c.amount)}</span><button class="ghost iconly" style="padding:2px" data-cdel="${c.id}" aria-label="Delete this entry">${icon('x', 14)}</button></span></div>`).join('')}</details>` : ''}</div>`;
  const payCard = g => `<div class="card">${top(g)}<div class="hero">${money(g.owed)}</div><div class="small muted">still owed. ${money(g.paid)} of ${money(g.start)} paid</div>${goalBar(g)}<div style="margin:12px 0">
      ${g.apr !== null ? kv('Interest rate', `${g.apr}%`) : ''}${g.monthly || g.min_payment ? kv('You plan', `${money(g.monthly || g.min_payment)} a month`) : ''}${g.doneBy ? kv('Paid off by', `${longMonth(g.doneBy)} (${g.months} month${g.months === 1 ? '' : 's'})`) : ''}${g.interest !== null && g.months ? kv('Interest until then', money(g.interest)) : ''}${g.interestSaved ? kv('Saved compared with the minimum', `<span class="pos">${money(g.interestSaved)}</span>`) : ''}</div>
    ${g.status === 'at_risk' ? '<div class="notice small">This payment doesn\'t cover the interest, so the balance would never reach zero.</div>' : ''}
    <button data-gedit="${g.id}">Edit</button></div>`;
  const over = held.filter(a => a.available < 0);
  view.innerHTML = `${pageHead('Goals', `<button id="g-fund">${icon('plus', 16)} Set aside for a bill</button><button id="g-pay">${icon('plus', 16)} Pay down a debt</button><button class="primary" id="g-save">${icon('plus', 16)} Save for something</button>`)}
    ${over.map(a => `<div class="notice">Your goals and set-aside funds count ${money(-a.available)} more than ${esc(a.name)} holds (${money(a.balance)}). Take some out of a goal, correct a fund, or move money in.</div>`).join('')}
    ${goals.length || funds.length ? '' : `<div class="card">${emptyState('No goals yet', 'Set a target like an emergency fund, set money aside for a bill like property tax, or plan when a card or loan will be paid off.')}</div>`}
    ${funds.length ? `<h2>Set aside for bills</h2><div class="goals" style="margin-bottom:22px">${funds.map(fundCard).join('')}</div>` : ''}
    ${save.length ? `<h2>Saving</h2><div class="goals">${save.map(saveCard).join('')}</div>` : ''}
    ${held.length ? `<div class="card" style="margin-top:16px"><h2>Where the money is</h2>${held.map(a => `<div class="kv"><span>${esc(a.name)}</span><span class="num"><span class="muted">${money(a.balance)}, minus ${money(a.allocated)} for goals and funds =</span> <b class="${a.available < 0 ? 'neg-strong' : ''}">${money(a.available)} free</b></span></div>`).join('')}</div>` : ''}
    ${pay.length ? `<h2 style="margin-top:22px">Paying down</h2><div class="goals">${pay.map(payCard).join('')}</div><p class="muted small">Payoff dates assume no new purchases and a rate that doesn't change.</p>` : ''}`;
  mount();
  $('#g-fund', view).onclick = () => fundModal({}, accounts);
  wireFunds(view, funds, accounts);
  $('#g-save', view).onclick = () => goalModal({ kind: 'save' }, accounts);
  $('#g-pay', view).onclick = () => goalModal({ kind: 'paydown' }, accounts);
  $$('[data-gedit]', view).forEach(b => { b.onclick = () => goalModal(goals.find(g => g.id === +b.dataset.gedit), accounts); });
  $$('[data-add]', view).forEach(b => { b.onclick = () => contributionModal(goals.find(g => g.id === +b.dataset.add)); });
  $$('[data-cdel]', view).forEach(b => { b.onclick = async () => { if (!confirm('Delete this entry?')) return; try { await api('DELETE', `/api/goals/contributions/${b.dataset.cdel}`); route(); } catch (e) { fail(e); } }; });
};

function goalModal(g, accounts) {
  const isSave = g.kind === 'save', debt = a => ['credit', 'loan'].includes(a.type), usable = accounts.filter(a => debt(a) !== isSave);
  if (!isSave && !usable.length) return toast('Add a credit card or loan account first');
  const num = (id, label, v, extra = '') => `<label><span>${label}</span><input type="number" min="0" step="0.01" id="${id}" value="${v ?? ''}" ${extra}></label>`;
  const body = openModal(`<h2>${g.id ? `Edit ${esc(g.name)}` : isSave ? 'Save for something' : 'Pay down a debt'}</h2>
    <label><span>Name</span><input id="gf-name" value="${esc(g.name || '')}" placeholder="${isSave ? 'e.g. Emergency fund' : 'e.g. Car loan'}"></label>
    ${isSave ? `${num('gf-target_amount', 'Target amount', g.target_amount)}<label><span>Target date (optional)</span><input type="date" id="gf-target_date" value="${esc(g.target_date || '')}"></label>` : ''}
    <label><span>${isSave ? 'Kept in (optional)' : 'Card or loan'}</span><select id="gf-account_id">${isSave ? '<option value="">Not tied to an account</option>' : ''}${usable.map(a => `<option value="${a.id}" ${a.id === g.account_id ? 'selected' : ''}>${esc(accountLabel(a))}, ${money(a.current_balance)}</option>`).join('')}</select></label>
    ${isSave ? `<label class="row"><input type="checkbox" id="gf-use_balance" ${g.use_balance ? 'checked' : ''}> The account's whole balance counts toward this goal</label>` : `${num('gf-apr', 'Interest rate (APR %)', g.apr)}${num('gf-min_payment', 'Minimum payment', g.min_payment)}`}
    ${num('gf-monthly', isSave ? 'You plan to add each month' : 'You plan to pay each month', g.monthly)}
    <div class="dialog-foot"><div>${g.id ? '<button class="danger" id="gf-del">Delete</button>' : ''}</div><div><button id="gf-cancel">Cancel</button><button class="primary" id="gf-save">Save</button></div></div>`, 'narrow');
  $('#gf-cancel', body).onclick = closeModal;
  $('#gf-save', body).onclick = async () => {
    const data = { kind: g.kind };
    for (const f of ['name', 'target_amount', 'target_date', 'account_id', 'apr', 'min_payment', 'monthly']) { const el = $(`#gf-${f}`, body); if (el) data[f] = el.value; }
    if (isSave) data.use_balance = $('#gf-use_balance', body).checked;
    try { await api(g.id ? 'PUT' : 'POST', `/api/goals${g.id ? `/${g.id}` : ''}`, data); closeModal(); route(); } catch (e) { fail(e); }
  };
  if (g.id) $('#gf-del', body).onclick = async () => { if (!confirm(`Delete ${g.name} and its history?`)) return; try { await api('DELETE', `/api/goals/${g.id}`); closeModal(); route(); } catch (e) { fail(e); } };
}

function contributionModal(g) {
  const body = openModal(`<h2>${esc(g.name)}</h2><p class="muted">This only keeps track. It doesn't move money between your accounts.</p>
    ${seg('gc-dir', [['1', 'Add'], ['-1', 'Take out']], '1', 'Direction')}
    <label><span>Amount</span><input type="number" min="0" step="0.01" id="gc-amt" value="${g.monthly || ''}"></label><label><span>Date</span><input type="date" id="gc-date" value="${today()}"></label><label><span>Note (optional)</span><input id="gc-note"></label>
    <div class="dialog-foot"><div><button id="gc-cancel">Cancel</button><button class="primary" id="gc-save">Save</button></div></div>`, 'narrow');
  let dir = 1;
  onSeg(body, 'gc-dir', v => { dir = +v; $$('#gc-dir button', body).forEach(b => b.setAttribute('aria-pressed', b.dataset.v === v)); });
  $('#gc-cancel', body).onclick = closeModal;
  $('#gc-save', body).onclick = async () => { try { await api('POST', `/api/goals/${g.id}/contributions`, { amount: dir * Number($('#gc-amt', body).value), date: $('#gc-date', body).value, note: $('#gc-note', body).value }); closeModal(); route(); } catch (e) { fail(e); } };
}
