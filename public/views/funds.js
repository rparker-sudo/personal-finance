'use strict';
/* Set-aside funds: monthly savings for a bill that comes once or twice a year. Shown on the Goals page. */
const fullDate = d => `${MONTHS[+d.slice(5, 7) - 1]} ${+d.slice(8)}, ${d.slice(0, 4)}`;

const depositText = f => { const d = f.lastDeposit;
  return d.status === 'received' ? `${money(d.received)} on ${fullDate(d.on)}` : d.status === 'waiting' ? `expected ${fullDate(d.date)}, not seen yet` : `<span class="tag warn">! none seen for ${fullDate(d.date)}</span>`; };

function fundCard(f) {
  const b = f.nextBill, pct = b && b.amount ? Math.max(0, Math.min(100, (f.available / b.amount) * 100)) : 0;
  const [cls, words] = f.shortfall || f.available < 0 ? ['warn', '! Will be short'] : b ? ['good', '✓ On track'] : ['', 'No bill yet'];
  const kv = (k, v) => `<div class="kv"><span class="muted">${k}</span><span class="num">${v}</span></div>`;
  return `<div class="card" data-fund="${f.id}"><div class="card-head"><h2>${esc(f.name)}</h2><span class="tag ${cls}">${words}</span></div>
    <div class="hero ${f.available < 0 ? 'neg-strong' : ''}">${f.available < 0 ? '−' : ''}${money(Math.abs(f.available))}</div>
    <div class="small muted">${b ? `of ${money(b.amount)} due ${fullDate(b.date)}` : 'saved so far'}</div>
    ${b ? `<div class="bar-track" style="margin-top:6px" role="img" aria-label="${Math.round(pct)}% saved"><div class="bar-fill ${pct >= 100 ? 'done' : ''}" style="width:${pct}%"></div></div>` : ''}
    ${f.toMove > 0 ? `<div class="notice small" style="margin-top:12px">The bill is paid. Move <b>${money(f.toMove)}</b> out of the vault${f.returnsToCash ? ' to checking' : ''}.${f.tracked ? ' This clears when the transfer shows up.' : ' <button data-fmoved>I moved it</button>'}</div>` : ''}
    ${f.shortfall ? `<div class="notice small" style="margin-top:12px">${money(f.shortfall.amount)} short on ${fullDate(f.shortfall.date)}. Add ${money(f.topUp)} to the vault once${f.tracked ? '' : ' (then update it under Edit)'}${f.suggestedMonthly
      ? `, or set aside more each month. <button data-fsuggest>Use ${money(f.suggestedMonthly, { whole: true })} a month</button>` : '.'}</div>` : ''}
    ${!f.hasBill ? '<div class="notice small" style="margin-top:12px">Add the bill to see whether you\'re on track. <button data-fbill>Add the bill</button></div>' : ''}
    <div style="margin:12px 0">${kv('You set aside', `${money(f.monthly_amount)} a month, day ${f.contribution_day}`)}${kv(f.tracked ? 'Vault holds' : 'Vault should hold', money(f.vault))}${f.lastDeposit ? kv('Latest deposit', depositText(f)) : ''}${f.account_name ? kv('Kept in', esc(f.account_name)) : ''}</div>
    <button data-fedit>Edit</button></div>`;
}

function wireFunds(view, funds, accounts) {
  const of = b => funds.find(f => f.id === +b.closest('[data-fund]').dataset.fund);
  const act = async (method, url, body) => { try { await api(method, url, body); route(); } catch (e) { fail(e); } };
  const on = (sel, fn) => $$(sel, view).forEach(b => { b.onclick = () => fn(of(b)); });
  on('[data-fedit]', f => fundModal(f, accounts));
  on('[data-fmoved]', f => act('POST', `/api/funds/${f.id}/release`, {}));
  on('[data-fbill]', f => recurringModal({ direction: 'out', name: f.name, category: f.category }, accounts));
  on('[data-fsuggest]', f => act('PUT', `/api/funds/${f.id}`, { monthly_amount: f.suggestedMonthly }));
}

function fundModal(f, accounts) {
  const isNew = !f.id;
  const KIND = { opening: 'Starting amount', contribution: 'Monthly deposit', adjust: 'Correction', release: 'Moved out' };
  const body = openModal(`
    <h2>${isNew ? 'Add a set-aside fund' : `Edit ${esc(f.name)} fund`}</h2>
    <div class="grid">
      <label><span>Name</span><input id="ff-name" value="${esc(f.name || '')}" placeholder="e.g. Property Tax"></label>
      ${isNew ? `<label><span>Spending category it pays for (a new name is created)</span><input id="ff-cat" list="ff-cats" placeholder="same as the name"><datalist id="ff-cats">${CATEGORIES.filter(c => c.kind === 'expense' && !c.archived).map(c => `<option>${esc(c.name)}</option>`).join('')}</datalist></label>` : ''}
      <label><span>Set aside each month</span><input id="ff-amt" type="number" min="0" step="0.01" value="${f.monthly_amount ?? ''}"></label>
      <label><span>On day of the month</span><input id="ff-day" type="number" min="1" max="31" value="${f.contribution_day || 1}"></label>
      <label><span>Savings account that holds the vault</span><select id="ff-acct"><option value="">—</option>${accounts.filter(a => a.type === 'depository' && !a.hidden)
        .map(a => `<option value="${a.id}" ${a.id === f.account_id ? 'selected' : ''}>${esc(a.institution_name)} · ${esc(a.name)}</option>`).join('')}</select></label>
      ${isNew ? `<label data-byhand><span>Amount in the vault</span><input id="ff-open" type="number" min="0" step="0.01" value="0"></label>
        <label><span id="ff-date-label"></span><input id="ff-date" type="date" max="${today()}" value="${today()}"></label>`
      : `<label data-byhand><span>What the vault actually holds (change it to correct the app)</span><input id="ff-vault" type="number" min="0" step="0.01" value="${f.vault}"></label>`}
    </div>
    <label class="row"><input type="checkbox" id="ff-track" ${f.track_account ? 'checked' : ''}> This account holds only this fund, so use its real balance and deposits</label>
    <label class="row"><input type="checkbox" id="ff-from" ${f.from_cash === 0 ? '' : 'checked'}> The monthly amount comes out of checking (uncheck if it only moves within savings)</label>
    <label class="row"><input type="checkbox" id="ff-to" ${f.to_cash === 0 ? '' : 'checked'}> After the bill is paid, the money goes back to checking to pay the card</label>
    ${f.tracked ? `<details><summary class="small">Account activity (${f.activity.length})</summary><table>${f.activity.map(a => `<tr><td class="nowrap">${esc(a.date)}</td><td>${{ deposit: 'Deposit', interest: 'Interest', moved: 'Moved out for the bill', out: 'Taken out', payment: 'Bill paid directly', other: 'Other' }[a.type]}<div class="small muted">${esc(a.description)}</div></td><td class="num">${signed(a.amount)}</td></tr>`).join('')}</table></details>` : ''}
    ${isNew || f.tracked ? '' : `<details><summary class="small">History (${f.entries.length})</summary><p class="small muted">Deposits are assumed to happen on schedule. If you skipped one, set it to 0.</p>
      <table>${f.entries.map(e => `<tr><td class="nowrap">${esc(e.date)}</td><td>${KIND[e.kind]}${e.transaction_id ? ' <span class="tag">matched transfer</span>' : ''}</td>
        <td class="num"><input type="number" step="0.01" style="width:110px" aria-label="${KIND[e.kind]} ${esc(e.date)}" data-entry="${e.id}" value="${e.amount}"></td></tr>`).join('')}</table></details>`}
    <div class="dialog-foot">
      <div>${isNew ? '' : '<button class="danger" id="ff-del">Delete</button>'}</div>
      <div><button id="ff-cancel">Cancel</button><button class="primary" id="ff-save">Save</button></div></div>`);
  const showByHand = () => { const track = $('#ff-track', body).checked;
    $$('[data-byhand]', body).forEach(x => { x.hidden = track; });
    if (isNew) $('#ff-date-label', body).textContent = track ? 'Count bills paid after this day' : 'As of the end of this day (if you paid the bill recently, use the day before)'; };
  $('#ff-track', body).onchange = showByHand; showByHand();
  $('#ff-cancel', body).onclick = closeModal;
  $('#ff-save', body).onclick = async () => {
    const data = { name: $('#ff-name', body).value.trim(), monthly_amount: $('#ff-amt', body).value, contribution_day: $('#ff-day', body).value,
      account_id: $('#ff-acct', body).value, from_cash: $('#ff-from', body).checked, to_cash: $('#ff-to', body).checked, track_account: $('#ff-track', body).checked };
    try {
      if (isNew) {
        await api('POST', '/api/funds', { ...data, category: $('#ff-cat', body).value.trim() || data.name, opening_amount: $('#ff-open', body).value, opening_date: $('#ff-date', body).value });
        await loadStatus();
      } else {
        await api('PUT', `/api/funds/${f.id}`, data);
        if (!data.track_account) for (const i of $$('[data-entry]', body)) if (i.value !== i.defaultValue) await api('PUT', `/api/funds/${f.id}/entries/${i.dataset.entry}`, { amount: i.value });
        const v = $('#ff-vault', body);
        if (!data.track_account && !f.tracked && v.value !== v.defaultValue) await api('POST', `/api/funds/${f.id}/balance`, { amount: v.value });
      }
      closeModal(); route();
    } catch (e) { fail(e); }
  };
  if (!isNew) $('#ff-del', body).onclick = async () => { if (confirm(`Delete the ${f.name} fund and its history? The bill and transactions stay.`)) { await api('DELETE', `/api/funds/${f.id}`).catch(fail); closeModal(); route(); } };
}
