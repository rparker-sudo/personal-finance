'use strict';
/* Transactions: grouped by day, filterable, with a detail panel, splits, tags, a review queue and bulk edits. */
const TX_FILTERS = ['search', 'month', 'from', 'to', 'accountId', 'category', 'group', 'tagId', 'direction', 'min', 'max', 'review', 'showDuplicates'];
const accountLabel = a => `${a.institution_name} · ${a.name}${a.mask ? ` ••${a.mask}` : ''}`;

VIEWS.transactions = async (view, params, mount) => {
  const accounts = await api('GET', '/api/accounts');
  const f = Object.fromEntries(TX_FILTERS.map(k => [k, params.get(k) || '']));
  let limit = 100, txs = [], loadSeq = 0;
  const selected = new Set();
  let selecting = false, mounted = false;
  const opt = (v, l, cur) => `<option value="${esc(v)}" ${String(v) === cur ? 'selected' : ''}>${esc(l)}</option>`;
  view.innerHTML = `${pageHead('Transactions', `<button id="tx-select" aria-pressed="false">${icon('check', 16)} Select</button><button id="tx-tags">${icon('tag', 16)} Tags</button><a class="btn" href="/api/export/transactions.csv">Export CSV</a>`)}
    <div class="filters">
      <input type="search" data-f="search" value="${esc(f.search)}" placeholder="Search name or notes" aria-label="Search transactions">
      ${seg('tx-review', [['', 'All'], ['1', 'Needs review']], f.review, 'Review status')}
      <input type="month" data-f="month" value="${esc(f.month)}" aria-label="Month">
      <button id="tx-more" aria-expanded="false">${icon('list-filter', 16)} Filters <span class="count" id="tx-fcount" hidden></span></button>
      <button class="ghost" id="tx-clear" hidden>Clear</button>
    </div>
    <div class="card grid" id="tx-panel" hidden>
      <label><span>Account</span><select data-f="accountId">${opt('', 'All accounts', f.accountId)}${accounts.map(a => opt(a.id, accountLabel(a), f.accountId)).join('')}</select></label>
      <label><span>Category</span><select data-f="category">${categoryOptions(f.category, { includeBlank: true })}</select></label>
      <label><span>Group</span><select data-f="group">${opt('', 'All groups', f.group)}${[...new Set(CATEGORIES.map(c => c.group))].map(g => opt(g, g, f.group)).join('')}</select></label>
      <label><span>Tag</span><select data-f="tagId">${opt('', 'Any tag', f.tagId)}${TAGS.map(t => opt(t.id, t.name, f.tagId)).join('')}</select></label>
      <label><span>Direction</span><select data-f="direction">${opt('', 'Money in or out', f.direction)}${opt('out', 'Money out', f.direction)}${opt('in', 'Money in', f.direction)}</select></label>
      <label><span>From</span><input type="date" data-f="from" value="${esc(f.from)}"></label>
      <label><span>To</span><input type="date" data-f="to" value="${esc(f.to)}"></label>
      <label><span>At least ($)</span><input type="number" min="0" step="0.01" data-f="min" value="${esc(f.min)}"></label>
      <label><span>At most ($)</span><input type="number" min="0" step="0.01" data-f="max" value="${esc(f.max)}"></label>
      <label class="row"><input type="checkbox" data-f="showDuplicates" ${f.showDuplicates ? 'checked' : ''}> Show hidden duplicates</label>
    </div>
    <p class="muted small" id="tx-summary" aria-live="polite"></p>
    <div class="card flush" style="overflow:visible"><div class="bulk" id="tx-bulk" hidden></div><div id="tx-list"></div></div>`;
  const q = s => $(s, view);

  const row = t => `<div class="tx ${t.duplicate_of ? 'dup' : ''} ${selected.has(t.id) ? 'sel' : ''}">
    <span>${selecting ? `<input type="checkbox" data-pick="${t.id}" ${selected.has(t.id) ? 'checked' : ''} aria-label="Select ${esc(payee(t))}">` : ''}</span>
    ${avatar(payee(t))}
    <div style="min-width:0"><button class="who ell" data-open="${t.id}" title="${esc(t.description)}">${esc(payee(t))}</button>
      <div class="small muted ell">${t.pending ? '<span class="tag">pending</span> ' : ''}${t.split_parent_id ? '<span class="tag">split</span> ' : ''}${t.excluded ? '<span class="tag">not counted</span> ' : ''}${t.duplicate_of ? '<span class="tag">hidden duplicate</span> ' : ''}${t.tags.map(g => `<span class="tag accent">${esc(g.name)}</span> `).join('')}${esc(t.notes || '')}</div></div>
    <div class="cat"><select data-cat="${t.id}" aria-label="Category for ${esc(payee(t))}">${categoryOptions(t.category)}</select></div>
    <div class="where small muted ell" title="${esc(accountLabel({ ...t, name: t.account_name }))}">${esc(t.account_name)}${t.mask ? ` ••${esc(t.mask)}` : ''}</div>
    <div class="amt num ${t.amount > 0 ? 'pos' : ''}">${t.amount > 0 ? '+' : ''}${money(Math.abs(t.amount))}</div>
    <button class="rev" data-rev="${t.id}" aria-pressed="${Boolean(t.reviewed)}" aria-label="Reviewed" title="${t.reviewed ? 'Reviewed. Click to put it back in the queue' : 'Mark as reviewed'}">${icon('check', 16)}</button></div>`;

  function drawBulk() {
    const bar = q('#tx-bulk');
    bar.hidden = !selecting;
    if (!selecting) return;
    const none = selected.size ? '' : 'disabled';
    bar.innerHTML = `<label class="row" style="margin:0"><input type="checkbox" id="bk-all" ${selected.size && selected.size === txs.length ? 'checked' : ''}> <b>${selected.size} selected</b></label>
      <select id="bk-cat" aria-label="Set category" ${none}><option value="">Set category…</option>${categoryOptions('')}</select>
      <select id="bk-tag" aria-label="Add tag" ${none}><option value="">Add tag…</option>${TAGS.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>
      <button id="bk-rev" ${none}>Mark reviewed</button><button id="bk-exc" ${none}>Don't count</button><button id="bk-inc" ${none}>Count again</button>`;
    const run = async change => { try { const r = await api('POST', '/api/transactions/bulk', { ids: [...selected], ...change }); toast(`${r.changed} updated`); selected.clear(); await load(); refreshReviewCount(); } catch (e) { fail(e); } };
    q('#bk-all').onchange = e => { selected.clear(); if (e.target.checked) txs.forEach(t => selected.add(t.id)); drawList(); };
    q('#bk-cat').onchange = e => e.target.value && run({ category: e.target.value });
    q('#bk-tag').onchange = e => e.target.value && run({ addTag: e.target.value });
    q('#bk-rev').onclick = () => run({ reviewed: true });
    q('#bk-exc').onclick = () => run({ excluded: true });
    q('#bk-inc').onclick = () => run({ excluded: false });
  }
  function drawList() {
    const days = new Map();
    for (const t of txs) { if (!days.has(t.date)) days.set(t.date, []); days.get(t.date).push(t); }
    q('#tx-list').innerHTML = [...days].map(([d, list]) => `<div class="day"><span>${fmtDate(d)}, ${d.slice(0, 4)}</span><span class="num">${signed(list.filter(t => !t.duplicate_of).reduce((s, t) => s + t.amount, 0))}</span></div>${list.map(row).join('')}`).join('')
      + (txs.length >= limit ? '<div style="text-align:center;padding:14px"><button id="tx-next">Show more</button></div>' : '')
      || (f.review === '1' ? emptyState('All caught up', 'New transactions show up here until you mark them reviewed.') : emptyState('No transactions match', 'Try fewer filters or a wider date range.'));
    drawBulk();
    $$('[data-pick]', view).forEach(c => { c.onchange = () => { c.checked ? selected.add(+c.dataset.pick) : selected.delete(+c.dataset.pick); c.closest('.tx').classList.toggle('sel', c.checked); drawBulk(); }; });
    $$('[data-open]', view).forEach(b => { b.onclick = () => transactionPanel(+b.dataset.open, load); });
    $$('[data-cat]', view).forEach(s => { s.onchange = () => recategorize(txs.find(t => t.id === +s.dataset.cat), s.value, load); });
    $$('[data-rev]', view).forEach(b => { b.onclick = async () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      try { await api('PUT', `/api/transactions/${b.dataset.rev}`, { reviewed: on }); } catch (e) { return fail(e); }
      if (f.review === '1') await load(); else { b.setAttribute('aria-pressed', on); txs.find(t => t.id === +b.dataset.rev).reviewed = on ? 1 : 0; }
      refreshReviewCount();
    }; });
    if (q('#tx-next')) q('#tx-next').onclick = () => { limit += 200; load(); };
  }
  async function load() {
    if (mounted && !view.isConnected) return; // you've moved to another page
    const seq = ++loadSeq, active = Object.entries(f).filter(([, v]) => v), qs = new URLSearchParams(active);
    setQuery('transactions', f);
    const extra = active.filter(([k]) => !['search', 'month', 'review'].includes(k)).length;
    q('#tx-fcount').hidden = !extra; q('#tx-fcount').textContent = extra; q('#tx-clear').hidden = !active.length;
    try {
      const [list, sum] = await Promise.all([api('GET', `/api/transactions?${qs}&limit=${limit}`), api('GET', `/api/transactions/summary?${qs}`)]);
      if (seq !== loadSeq) return;
      txs = list;
      for (const id of selected) if (!txs.some(t => t.id === id)) selected.delete(id);
      q('#tx-summary').textContent = `${sum.count.toLocaleString()} transaction${sum.count === 1 ? '' : 's'} · ${money(sum.inflow)} in · ${money(sum.outflow)} out`;
      drawList();
    } catch (e) { q('#tx-list').innerHTML = `<div class="notice bad" style="margin:16px">${esc(e.message)}</div>`; }
  }

  let timer;
  $$('[data-f]', view).forEach(el => {
    const set = () => { f[el.dataset.f] = el.type === 'checkbox' ? (el.checked ? '1' : '') : el.value; limit = 100; load(); };
    if (el.type === 'search' || el.type === 'number') el.oninput = () => { clearTimeout(timer); timer = setTimeout(set, 250); }; else el.onchange = set;
  });
  onSeg(view, 'tx-review', v => { f.review = v; $$('#tx-review button', view).forEach(b => b.setAttribute('aria-pressed', b.dataset.v === v)); load(); });
  q('#tx-more').onclick = e => { const p = q('#tx-panel'); p.hidden = !p.hidden; e.currentTarget.setAttribute('aria-expanded', !p.hidden); };
  q('#tx-clear').onclick = () => { location.hash === '#transactions' ? route() : (location.hash = '#transactions'); };
  q('#tx-select').onclick = e => { selecting = !selecting; selected.clear(); e.currentTarget.setAttribute('aria-pressed', selecting); drawList(); };
  q('#tx-tags').onclick = () => tagsModal();
  await load();
  mount(); mounted = true;
};

/** Everything about one transaction, in a panel on the right. */
async function transactionPanel(id, reload) {
  let t;
  try { t = await api('GET', `/api/transactions/${id}`); } catch (e) { return fail(e); }
  const body = openModal(`<div class="row between"><h2 style="margin:0">Transaction</h2><button class="ghost iconly" id="td-x" aria-label="Close">${icon('x')}</button></div>
    <div class="row" style="margin:18px 0;flex-wrap:nowrap">${avatar(payee(t))}<div style="min-width:0"><div class="strong" style="font-size:16px">${esc(payee(t))}</div><div class="small muted">${fmtDate(t.date)}, ${t.date.slice(0, 4)}${t.pending ? ' · pending' : ''}</div></div>
      <div class="hero num ${t.amount > 0 ? 'pos' : ''}" style="margin-left:auto;font-size:22px">${t.amount > 0 ? '+' : ''}${money(Math.abs(t.amount))}</div></div>
    ${t.duplicate_of ? '<div class="notice">Hidden because the same transaction came in from the bank connection. <button class="link" id="td-notdup">Not a duplicate</button></div>' : ''}
    <div class="field"><div class="lab">Category</div><select id="td-cat" aria-label="Category" style="width:100%">${categoryOptions(t.category)}</select>
      ${t.category_locked && !t.split_parent_id ? '<div class="small muted" style="margin-top:6px">Set by hand, so rules leave it alone. <button class="link" id="td-unlock">Let rules decide</button></div>' : ''}</div>
    <div class="field"><div class="lab">Tags</div><div class="chipset">${TAGS.map(g => `<button data-tag="${g.id}" aria-pressed="${t.tags.some(x => x.id === g.id)}">${esc(g.name)}</button>`).join('')}<button id="td-newtag">${icon('plus', 14)} New tag</button></div></div>
    <div class="field"><label style="margin:0"><span>Notes</span><textarea id="td-notes" rows="2" style="width:100%">${esc(t.notes || '')}</textarea></label></div>
    <div class="field"><label class="row"><input type="checkbox" id="td-rev" ${t.reviewed ? 'checked' : ''}> Reviewed</label>
      <label class="row"><input type="checkbox" id="td-count" ${t.excluded ? '' : 'checked'}> Count in budgets and reports</label></div>
    ${t.duplicate_of ? '' : `<div class="field"><div class="row between"><span>${t.original ? `Part of a ${t.parts.length}-way split of ${money(Math.abs(t.original.amount))}` : 'Covers more than one category?'}</span><button id="td-split">${icon('split', 16)} ${t.original ? 'Edit split' : 'Split'}</button></div>
      ${t.parts.map(p => `<div class="kv small"><span>${esc(p.category)}${p.notes ? ` <span class="muted">${esc(p.notes)}</span>` : ''}</span><span class="num">${money(Math.abs(p.amount))}</span></div>`).join('')}</div>`}
    <div class="field small muted">${esc(accountLabel({ ...t, name: t.account_name }))}<br>${esc(t.description)}<br>From ${t.source === 'plaid' ? 'the bank connection' : 'a CSV import'}</div>`, 'drawer');
  const put = async (change, again) => { try { await api('PUT', `/api/transactions/${t.id}`, change); await reload(); refreshReviewCount(); if (again) transactionPanel(t.id, reload); return true; } catch (e) { fail(e); return false; } };
  $('#td-x', body).onclick = closeModal;
  $('#td-cat', body).onchange = e => (t.split_parent_id ? put({ category: e.target.value }, true) : recategorize(t, e.target.value, reload));
  $('#td-notes', body).onchange = e => put({ notes: e.target.value.trim() });
  $('#td-rev', body).onchange = e => put({ reviewed: e.target.checked });
  $('#td-count', body).onchange = e => put({ excluded: !e.target.checked });
  if ($('#td-unlock', body)) $('#td-unlock', body).onclick = () => put({ unlock: true }, true);
  if ($('#td-notdup', body)) $('#td-notdup', body).onclick = () => put({ notDuplicate: true }, true);
  $$('[data-tag]', body).forEach(b => { b.onclick = async () => {
    b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true');
    await put({ tagIds: $$('[data-tag][aria-pressed="true"]', body).map(x => +x.dataset.tag) });
  }; });
  $('#td-newtag', body).onclick = async () => {
    const name = prompt('Name the tag, for example "Summer trip"');
    if (!name || !name.trim()) return;
    try { const g = await api('POST', '/api/tags', { name }); await loadStatus(); await put({ tagIds: [...$$('[data-tag][aria-pressed="true"]', body).map(x => +x.dataset.tag), g.id] }, true); } catch (e) { fail(e); }
  };
  if ($('#td-split', body)) $('#td-split', body).onclick = () => splitModal(t.original || t, t.parts, reload);
}

function splitModal(t, parts, reload) {
  // Amounts are typed as plain positive numbers; the sign follows the original.
  const sign = t.amount < 0 ? -1 : 1, whole = Math.round(Math.abs(t.amount) * 100);
  const list = parts.length ? parts.map(p => ({ amount: (p.amount * sign).toFixed(2), category: p.category, notes: p.notes })) : [{ amount: (whole / 100).toFixed(2), category: t.category, notes: t.notes }, { amount: '', category: t.category }];
  const body = openModal(`<h2>Split ${esc(payee(t))}, ${money(Math.abs(t.amount))}</h2><p class="muted">Each part gets its own category in budgets and reports.</p><div id="sp"></div>
    <div class="row between"><button id="sp-add">${icon('plus', 16)} Add a part</button><span id="sp-left" aria-live="polite"></span></div>
    <div class="dialog-foot"><div>${parts.length ? '<button class="danger" id="sp-undo">Remove split</button>' : ''}</div><div><button id="sp-cancel">Cancel</button><button class="primary" id="sp-save">Save split</button></div></div>`, 'narrow');
  const cents = v => Math.round((Number(v) || 0) * 100);
  const check = () => {
    const left = whole - list.reduce((s, p) => s + cents(p.amount), 0);
    $('#sp-left', body).innerHTML = left === 0 ? '<span class="pos">Adds up</span>' : `<span class="neg-strong">${money(Math.abs(left) / 100)} ${left > 0 ? 'left to assign' : 'too much'}</span>`;
    $('#sp-save', body).disabled = left !== 0 || list.some(p => !cents(p.amount));
  };
  const draw = () => {
    $('#sp', body).innerHTML = list.map((p, i) => `<div class="split-part"><input type="number" step="0.01" data-a="${i}" value="${esc(p.amount)}" aria-label="Amount of part ${i + 1}" placeholder="0.00"><select data-c="${i}" aria-label="Category of part ${i + 1}">${categoryOptions(p.category)}</select>
      <button class="ghost iconly" data-d="${i}" aria-label="Remove part ${i + 1}" ${list.length > 2 ? '' : 'disabled'}>${icon('x', 16)}</button></div>`).join('');
    $$('[data-a]', body).forEach(x => { x.oninput = () => {
      list[+x.dataset.a].amount = x.value;
      // With two parts, the other one takes whatever is left.
      if (list.length === 2) { const o = 1 - +x.dataset.a, rest = whole - cents(x.value); list[o].amount = (rest / 100).toFixed(2); $(`[data-a="${o}"]`, body).value = list[o].amount; }
      check();
    }; });
    $$('[data-c]', body).forEach(x => { x.onchange = () => { list[+x.dataset.c].category = x.value; }; });
    $$('[data-d]', body).forEach(x => { x.onclick = () => { list.splice(+x.dataset.d, 1); draw(); }; });
    check();
  };
  draw();
  $('#sp-add', body).onclick = () => { const left = whole - list.reduce((s, p) => s + cents(p.amount), 0); list.push({ amount: left > 0 ? (left / 100).toFixed(2) : '', category: t.category }); draw(); };
  $('#sp-cancel', body).onclick = closeModal;
  const done = async (method, data, msg) => { try { await api(method, `/api/transactions/${t.id}/split`, data); closeModal(); toast(msg); await reload(); refreshReviewCount(); } catch (e) { fail(e); } };
  $('#sp-save', body).onclick = () => done('PUT', { parts: list.map(p => ({ amount: (sign * cents(p.amount)) / 100, category: p.category, notes: p.notes })) }, 'Split saved');
  if ($('#sp-undo', body)) $('#sp-undo', body).onclick = () => done('DELETE', undefined, 'Split removed');
}

function tagsModal() {
  const body = openModal(`<h2>Tags</h2><p class="muted">Tags group spending across categories, like everything from one trip.</p>
    <div class="lines">${TAGS.map(t => `<div class="line-item"><span class="grow">${esc(t.name)} <span class="muted small">${t.tx_count} transaction${t.tx_count === 1 ? '' : 's'}</span></span><a class="btn" href="#reports?tagId=${t.id}">Report</a><button class="danger" data-del="${t.id}">Delete</button></div>`).join('')}</div>
    <form class="row" id="tg-form" style="margin-top:14px;flex-wrap:nowrap"><input id="tg-name" placeholder="New tag" aria-label="New tag" required><button class="primary">Add</button></form>
    <div class="dialog-foot"><div><button id="tg-done">Done</button></div></div>`, 'narrow');
  const again = async () => { await loadStatus(); tagsModal(); };
  $('#tg-form', body).onsubmit = async e => { e.preventDefault(); try { await api('POST', '/api/tags', { name: $('#tg-name', body).value }); await again(); } catch (err) { fail(err); } };
  $$('[data-del]', body).forEach(b => { b.onclick = async () => { if (!confirm('Delete this tag? Its transactions stay.')) return; try { await api('DELETE', `/api/tags/${b.dataset.del}`); await again(); } catch (e) { fail(e); } }; });
  $$('a.btn', body).forEach(a => { a.onclick = closeModal; });
  $('#tg-done', body).onclick = () => { closeModal(); route(); };
}
