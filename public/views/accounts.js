'use strict';
/* Accounts: net worth over time, accounts by kind, and the Plaid connections behind them. */
function slotPanel(s) {
  const burned = (s.byStatus.duplicate_discarded || 0) + (s.byStatus.removed || 0) + s.usedElsewhere;
  let boxes = '';
  for (let i = 0; i < s.limit; i++) {
    const cls = i < s.used - burned ? 'used' : i < s.used ? 'burned' : '';
    boxes += `<div class="slot ${cls}" title="${cls === 'used' ? 'In use' : cls === 'burned' ? 'Used up (removed, duplicate, or used outside this app)' : 'Free'}">${i + 1}</div>`;
  }
  return `<div class="card">
    <div class="row" style="justify-content:space-between">
      <h2>Plaid slots (${esc(s.env)}): ${s.used} of ${s.limit} used · ${s.remaining} left</h2>
      ${STATUS.env === 'sandbox' && STATUS.plaidConfigured ? '<button id="sandbox-item" title="Creates a test Item without Plaid Link">+ Sandbox test bank</button>' : ''}
    </div>
    <div class="slots">${boxes}</div>
    <p class="muted small">Filled = active Item. Gray = slot used up (disconnected, discarded duplicate, or used outside this app). Removing an Item never gives a slot back.
    Churn accounts don't use slots. Add them with “Add CSV account”.
    ${s.env === 'sandbox' ? 'Sandbox has its own counter and its own database; Production slots are counted separately.' : ''}</p>
    ${s.remaining <= 2 && s.remaining > 0 ? `<div class="notice">Only ${s.remaining} slot(s) left. Save them for long-term accounts.</div>` : ''}
    ${!s.canLink ? '<div class="notice bad">All slots used. Linking is disabled; use CSV import.</div>' : ''}
  </div>`;
}

const ACCOUNT_KINDS = [
  ['Cash', a => a.type === 'depository', 1], ['Investments', a => a.type === 'investment', 3], ['Other assets', a => !['depository', 'investment', 'credit', 'loan'].includes(a.type), 7],
  ['Credit cards', a => a.type === 'credit', 2], ['Loans', a => a.type === 'loan', 4],
];
const RANGES = [['30', '1M'], ['90', '3M'], ['180', '6M'], ['365', '1Y'], ['', 'All']];

VIEWS.accounts = async (view, params, mount) => {
  await loadStatus();
  const range = sessionStorage.nwRange ?? '90';
  const [items, accounts, nw] = await Promise.all([api('GET', '/api/plaid/items'), api('GET', '/api/accounts'),
    api('GET', `/api/networth${range ? `?from=${addDaysStr(today(), -range)}` : ''}`)]);
  window.ACCOUNTS = accounts;
  const statusTag = st => ({ active: '<span class="tag">active</span>', login_required: '<span class="tag bad">needs re-login</span>',
    removed: '<span class="tag">disconnected</span>', duplicate_discarded: '<span class="tag warn">duplicate (discarded)</span>' }[st] || esc(st));
  const known = Object.fromEntries(nw.accounts.map(a => [a.id, a]));
  const row = a => { const n = known[a.id]; return `<div class="acct" style="${n ? '' : 'opacity:.6'}">${avatar(a.institution_name || a.name)}
    <div><div class="ell strong">${esc(a.name)}${a.mask ? ` <span class="muted">••${esc(a.mask)}</span>` : ''}</div>
      <div class="small muted">${[a.institution_name, a.owner, a.source === 'csv' ? 'CSV' : null, `${a.tx_count} transaction${a.tx_count === 1 ? '' : 's'}${a.last_tx_date ? `, latest ${a.last_tx_date}` : ''}`].filter(Boolean).map(esc).join(' · ')}
      ${a.is_churn ? '<span class="tag churn">churn</span>' : ''} ${a.hidden ? '<span class="tag">hidden</span>' : ''} ${a.item_status === 'login_required' ? '<span class="tag bad">needs re-login</span>' : ''} ${a.item_status === 'removed' ? '<span class="tag">disconnected</span>' : ''}</div></div>
    ${n && n.balance !== null ? sparkline(n.spark, `${a.name} balance trend`) : '<span class="spark"></span>'}
    <div class="num" style="text-align:right"><b>${money(a.current_balance)}</b>${a.balance_updated_at ? `<div class="small muted">${esc(a.balance_updated_at.slice(0, 10))}</div>` : ''}</div>
    <div class="row acts" style="flex-wrap:nowrap"><a class="btn" href="#transactions?accountId=${a.id}">View</a><button data-import="${a.id}">Import CSV</button><button data-edit="${a.id}" aria-label="Edit ${esc(a.name)}">Edit</button></div></div>`; };
  const shown = a => known[a.id];
  const kinds = ACCOUNT_KINDS.map(([label, is, slot]) => { const list = accounts.filter(a => shown(a) && is(a)); return { label, slot, list, total: list.reduce((s, a) => s + (a.current_balance || 0), 0) }; }).filter(k => k.list.length);
  const off = accounts.filter(a => !shown(a));
  const side = (title, total, list) => `<div class="row between"><h2 style="margin:0">${title}</h2><b class="num">${money(total)}</b></div>
    <div class="split-bar" aria-hidden="true">${list.filter(k => k.total > 0).map(k => `<div style="flex:${k.total};background:var(--c${k.slot})"></div>`).join('')}</div>
    ${list.map(k => `<div class="kv"><span class="row" style="gap:8px"><i class="swatch" style="background:var(--c${k.slot})"></i>${k.label}</span><span class="num">${money(k.total)}</span></div>`).join('') || '<p class="muted small">None</p>'}`;
  const debt = k => ['Credit cards', 'Loans'].includes(k.label);
  view.innerHTML = `${pageHead('Accounts', `<button id="sync-all" ${STATUS.plaidConfigured ? '' : 'disabled'}>${icon('refresh-cw', 16)} Sync all</button>
      <button id="add-csv-acct">Add CSV account</button><button class="primary" id="link-bank" ${STATUS.slots.canLink && STATUS.plaidConfigured ? '' : 'disabled'}>${icon('plus', 16)} Link a bank</button>`)}
    ${accounts.length ? `<div class="card"><div class="card-head"><div><div class="muted small">Net worth</div><div class="hero">${money(nw.net)}</div>
        <div class="small muted">${changeText(nw.change)} since ${fmtDate(nw.from)}, ${nw.from.slice(0, 4)}</div></div>${seg('nw-range', RANGES, range, 'Time range')}</div>
      ${netWorthChart(nw, 240)}
      <p class="muted small">${nw.exactSince > nw.from ? `Before ${nw.exactSince}, balances are worked out backwards from your transactions. Accounts without transactions (like investments) are held flat until then.` : ''} Hidden and disconnected accounts aren't counted.</p></div>
    <div class="cols"><div>
      ${kinds.map(k => `<div class="card flush"><div class="group-head"><span>${k.label}</span><span class="num">${money(k.total)}</span></div>${k.list.map(row).join('')}</div>`).join('')}
      ${off.length ? `<details class="card flush"><summary class="group-head">Hidden or disconnected (${off.length})</summary>${off.map(row).join('')}</details>` : ''}
    </div><div class="card">${side('What you have', nw.assets, kinds.filter(k => !debt(k)))}<div style="height:18px"></div>${side('What you owe', nw.debts, kinds.filter(debt))}</div></div>`
    : `<div class="card">${emptyState('No accounts yet', 'Link a long-term bank through Plaid, or add an account and import its CSV.')}</div>`}
    <div class="card"><h2>Plaid connections</h2>
      ${items.length ? `<table><tr><th>#</th><th>Bank</th><th>Status</th><th>Accounts</th><th>Last synced</th><th></th></tr>
      ${items.map(i => `<tr><td>${i.id}</td><td>${esc(i.institution_name)}</td><td>${statusTag(i.status)}${i.error ? `<div class="small muted">${esc(i.error)}</div>` : ''}</td>
        <td>${i.account_count}</td><td>${esc(i.last_synced_at || '—')}</td>
        <td><div class="row">${['active', 'login_required'].includes(i.status) ? `
          <button data-sync="${i.id}">Sync</button>
          ${i.status === 'login_required' ? `<button class="primary" data-reconnect="${i.id}">Reconnect</button>` : ''}
          <button class="danger" data-remove="${i.id}">Disconnect</button>` : ''}</div></td></tr>`).join('')}</table>`
        : '<p class="muted">No banks linked through Plaid yet.</p>'}
    </div>
    ${slotPanel(STATUS.slots)}`;
  mount();
  onSeg(view, 'nw-range', v => { sessionStorage.nwRange = v; route(); });
  $('#link-bank') && ($('#link-bank').onclick = () => startLinkFlow());
  $('#sandbox-item') && ($('#sandbox-item').onclick = async e => {
    e.target.disabled = true;
    try { const r = await api('POST', '/api/plaid/sandbox-item'); toast(`Sandbox Item created: ${r.sync ? r.sync.added : 0} transactions so far (sandbox data can take a moment; sync again)`); } catch (err) { fail(err); }
    route();
  });
  $('#sync-all').onclick = async e => {
    const b = e.currentTarget; b.disabled = true; b.textContent = 'Syncing…';
    try {
      const { results } = await api('POST', '/api/plaid/sync');
      toast(results.map(r => r.ok ? `${r.institution}: +${r.added} new, ${r.modified} updated, ${r.removed} removed` : `${r.institution}: ${r.error}`).join(' · ') || 'Nothing to sync', 8000);
    } catch (err) { fail(err); }
    route();
  };
  $$('[data-sync]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    try { const r = await api('POST', `/api/plaid/items/${b.dataset.sync}/sync`); toast(`+${r.added} new, ${r.modified} updated, ${r.removed} removed`); } catch (err) { fail(err); }
    route();
  });
  $$('[data-reconnect]').forEach(b => b.onclick = () => reconnect(+b.dataset.reconnect));
  $$('[data-remove]').forEach(b => b.onclick = async () => {
    if (!confirm('Disconnect this bank from Plaid?\n\nThis does NOT free the Trial slot. Re-linking later would use ANOTHER slot. Its transactions stay in the app.\n\nIf it just needs a new password, use Reconnect instead.')) return;
    try { await api('POST', `/api/plaid/items/${b.dataset.remove}/remove`); toast('Disconnected'); } catch (err) { fail(err); }
    route();
  });
  $('#add-csv-acct').onclick = () => editAccountModal(null);
  $$('[data-edit]').forEach(b => b.onclick = () => editAccountModal(accounts.find(a => a.id === +b.dataset.edit)));
  $$('[data-import]').forEach(b => b.onclick = () => csvImportModal(accounts.find(a => a.id === +b.dataset.import)));
};

