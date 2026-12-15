'use strict';
/* Personal Budget: single-page UI. No build step, no external libraries except Plaid Link. */

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, opts = {}) => n === null || n === undefined || n === '' ? '—'
  : Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: opts.whole ? 0 : 2 });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = ym => `${MONTHS[+ym.slice(5) - 1]} ${ym.slice(2, 4)}`;
const thisMonth = () => new Date().toISOString().slice(0, 7);
const today = () => new Date().toISOString().slice(0, 10);

let STATUS = null;
let CATEGORIES = [];

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Budget-App': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, ms = 3500) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), ms);
}
const fail = e => toast(`⚠ ${e.message}`, 6000);

function openModal(html) { $('#modal-body').innerHTML = html; $('#modal').showModal(); return $('#modal-body'); }
function closeModal() { $('#modal').close(); }

// ---------- Chart (single-series bars, hover tooltip, table fallback) ----------
let tipEl;
function barChart(points, { height = 220 } = {}) {
  const W = 760, H = height, padL = 56, padB = 26, padT = 10, padR = 8;
  const max = Math.max(1, ...points.map(p => p.value));
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const nice = Math.ceil(max / step) * step;
  const bw = (W - padL - padR) / points.length;
  const y = v => padT + (H - padT - padB) * (1 - v / nice);
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart">`;
  for (let i = 0; i <= 4; i++) {
    const v = (nice / 4) * i;
    svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>`;
    svg += `<text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${money(v, { whole: true })}</text>`;
  }
  points.forEach((p, i) => {
    const x = padL + i * bw + 2, w = Math.max(2, bw - 4); // 2px gap between bars
    const top = y(Math.max(0, p.value)), h = Math.max(0, y(0) - top);
    const r = Math.min(4, w / 2, h);
    const path = h > 0
      ? `M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${y(0)} Z`
      : '';
    svg += `<g data-tip="${esc(p.tip || `${p.label}: ${money(p.value)}`)}">
      <rect x="${x - 1}" y="${padT}" width="${w + 2}" height="${H - padT - padB}" fill="transparent"/>
      ${path ? `<path class="bar ${p.cls || ''}" d="${path}"/>` : ''}
      ${p.cls === 'summer' && !path ? `<text x="${x + w / 2}" y="${y(0) - 4}" text-anchor="middle">—</text>` : ''}
    </g>`;
    svg += `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>`;
  });
  return svg + '</svg>';
}
document.addEventListener('mousemove', e => {
  const g = e.target.closest && e.target.closest('[data-tip]');
  if (!tipEl) { tipEl = document.createElement('div'); tipEl.id = 'chart-tip'; document.body.appendChild(tipEl); }
  if (!g) { tipEl.style.display = 'none'; return; }
  tipEl.textContent = g.dataset.tip;
  tipEl.style.display = 'block';
  tipEl.style.left = `${Math.min(e.clientX + 12, innerWidth - 220)}px`;
  tipEl.style.top = `${e.clientY + 12}px`;
});

// ---------- Shell ----------
async function loadStatus() {
  STATUS = await api('GET', '/api/status');
  CATEGORIES = await api('GET', '/api/categories');
  const b = $('#env-badge');
  b.textContent = STATUS.env === 'production' ? 'PRODUCTION (Trial): real data' : 'SANDBOX: test data';
  b.className = `badge ${STATUS.env}`;
  $('#banner').innerHTML = STATUS.plaidConfigured ? ''
    : `<div class="notice">Plaid keys for <b>${esc(STATUS.env)}</b> aren't set in <code>.env</code>, so the app is in CSV-only mode. Fill in .env yourself and restart.</div>`;
}

const VIEWS = {};
async function route() {
  const [name, query] = (location.hash || '#overview').slice(1).split('?');
  const params = new URLSearchParams(query || '');
  if (name === 'transactions' && params.get('category')) sessionStorage.txCat = params.get('category');
  $$('#nav a').forEach(a => a.classList.toggle('active', a.getAttribute('href') === `#${name}`));
  const view = $('#view');
  try { await (VIEWS[name] || VIEWS.overview)(view); } catch (e) { view.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
}
window.addEventListener('hashchange', route);

function categoryOptions(selected, { includeBlank = false } = {}) {
  const groups = { expense: 'Spending', income: 'Income', transfer: 'Transfers (not counted)' };
  let html = includeBlank ? '<option value="">All categories</option>' : '';
  for (const [kind, label] of Object.entries(groups)) {
    html += `<optgroup label="${label}">` + CATEGORIES.filter(c => c.kind === kind && (!c.archived || c.name === selected))
      .map(c => `<option ${c.name === selected ? 'selected' : ''}>${esc(c.name)}</option>`).join('') + '</optgroup>';
  }
  return html;
}

// ---------- Overview ----------
const LEVEL = { alert: ['bad', '▲'], warn: ['warn', '!'], good: ['good', '✓'], info: ['', 'i'] };
function insightList(list, limit = 99) {
  if (!list.length) return '<p class="muted">Nothing needs attention right now.</p>';
  return `<ul class="insights">${list.slice(0, limit).map(i => `<li class="ins ${LEVEL[i.level][0]}"><span class="ins-ico" aria-label="${i.level}">${LEVEL[i.level][1]}</span>
    <div><b>${i.link ? `<a href="${esc(i.link)}">${esc(i.title)}</a>` : esc(i.title)}</b><div class="small muted">${esc(i.detail)}</div></div></li>`).join('')}</ul>`;
}

VIEWS.overview = async view => {
  const [d, ins, cash, cal] = await Promise.all([api('GET', '/api/overview'), api('GET', '/api/insights'), api('GET', '/api/cashflow?days=45'),
    api('GET', `/api/calendar?from=${today()}&to=${addDaysStr(today(), 10)}`)]);
  const trend = d.trend.map(m => ({ label: monthLabel(m.month), value: Math.max(0, m.spending),
    tip: `${monthLabel(m.month)}: spent ${money(m.spending)}${m.month === d.thisMonth ? ' (month to date)' : ''}` }));
  view.innerHTML = `
    <h1>Overview</h1>
    ${d.needsLogin.length ? `<div class="notice bad">Needs re-login: ${d.needsLogin.map(i => esc(i.institution_name)).join(', ')}. Go to <a href="#accounts">Accounts</a> → Reconnect (this reuses the same slot).</div>` : ''}
    ${d.uncategorized ? `<div class="notice">${d.uncategorized} uncategorized transaction(s). <a href="#transactions" onclick="sessionStorage.txCat='Uncategorized'">Review them</a>.</div>` : ''}
    ${cashTiles(cash)}
    <div class="grid">
      <div class="card"><h2>Insights</h2>${insightList(ins, 6)}${ins.length > 6 ? `<a href="#budgets" class="small">All ${ins.length} insights →</a>` : ''}</div>
      <div class="card"><h2>Next 10 days</h2>${calendarList(cal.filter(c => c.status !== 'paid' && c.status !== 'received'))}<a href="#cashflow" class="small">Cash &amp; bills →</a></div>
    </div>
    <div class="grid">
      <div class="card stat"><div class="label">Net worth (tracked accounts)</div><div class="value">${money(d.totals.netWorth)}</div></div>
      <div class="card stat"><div class="label">Avg monthly spending (last 11 full months)</div><div class="value">${money(d.avgMonthlySpending)}</div></div>
    </div>
    <div class="card">
      <div class="row" style="justify-content:space-between"><h2>Spending by month</h2><button id="tbl-toggle">Show table</button></div>
      <div id="trend-chart">${barChart(trend)}</div>
      <div id="trend-table" hidden><table><tr><th>Month</th><th class="num">Spending</th><th class="num">Paychecks</th><th class="num">Bank bonuses</th><th class="num">Other income</th></tr>
        ${d.trend.map(m => `<tr><td>${monthLabel(m.month)}</td><td class="num">${money(m.spending)}</td><td class="num">${money(m.paycheck)}</td><td class="num">${money(m.bonus)}</td><td class="num">${money(m.otherIncome)}</td></tr>`).join('')}</table></div>
      <p class="muted small">Transfers and credit card payments are excluded so moving money between your own accounts doesn't count as spending.</p>
    </div>
    <div class="grid">
      <div class="card"><h2>Top categories this month</h2>
        ${d.topCategories.length ? `<table>${d.topCategories.map(c => `<tr><td>${esc(c.category)}</td><td class="num">${money(c.spent)}</td></tr>`).join('')}</table>` : '<p class="muted">No spending yet this month.</p>'}
      </div>
      <div class="card"><h2>Balances</h2>
        <table>${d.accounts.map(a => `<tr><td>${esc(a.institution_name)} · ${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ''}
          ${a.is_churn ? '<span class="tag churn">churn</span>' : ''}<div class="muted small">${esc(a.type || '')}${a.source === 'csv' ? ' · CSV' : ''}${a.balance_updated_at ? ` · as of ${esc(a.balance_updated_at.slice(0, 10))}` : ''}</div></td>
          <td class="num">${money(a.current_balance)}</td></tr>`).join('') || '<tr><td class="muted">No accounts yet. Start on the Accounts page.</td></tr>'}</table>
      </div>
    </div>`;
  $('#tbl-toggle').onclick = e => {
    const t = $('#trend-table'), c = $('#trend-chart');
    t.hidden = !t.hidden; c.hidden = !t.hidden;
    e.target.textContent = t.hidden ? 'Show table' : 'Show chart';
  };
};

// ---------- Accounts ----------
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
      <div class="row">
        ${STATUS.env === 'sandbox' && STATUS.plaidConfigured ? '<button id="sandbox-item" title="Creates a test Item without Plaid Link">+ Sandbox test bank</button>' : ''}
        <button id="sync-all" ${STATUS.plaidConfigured ? '' : 'disabled'}>Sync all</button>
        <button class="primary" id="link-bank" ${s.canLink && STATUS.plaidConfigured ? '' : 'disabled'}>Link a long-term bank…</button>
      </div>
    </div>
    <div class="slots">${boxes}</div>
    <p class="muted small">Blue = active Item. Gray = slot used up (disconnected, discarded duplicate, or used outside this app). Removing an Item never gives a slot back.
    Churn accounts don't use slots. Add them below as CSV accounts.
    ${s.env === 'sandbox' ? 'Sandbox has its own counter and its own database; Production slots are counted separately.' : ''}</p>
    ${s.remaining <= 2 && s.remaining > 0 ? `<div class="notice">Only ${s.remaining} slot(s) left. Save them for long-term accounts.</div>` : ''}
    ${!s.canLink ? '<div class="notice bad">All slots used. Linking is disabled; use CSV import.</div>' : ''}
  </div>`;
}

VIEWS.accounts = async view => {
  await loadStatus();
  const [items, accounts] = await Promise.all([api('GET', '/api/plaid/items'), api('GET', '/api/accounts')]);
  window.ACCOUNTS = accounts;
  const statusTag = st => ({ active: '<span class="tag">active</span>', login_required: '<span class="tag bad">needs re-login</span>',
    removed: '<span class="tag">disconnected</span>', duplicate_discarded: '<span class="tag warn">duplicate (discarded)</span>' }[st] || esc(st));
  view.innerHTML = `
    <h1>Accounts</h1>
    ${slotPanel(STATUS.slots)}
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
    <div class="card"><div class="row" style="justify-content:space-between"><h2>All accounts</h2><button class="primary" id="add-csv-acct">+ Add CSV account (churn / no Plaid)</button></div>
      <div class="table-scroll"><table><tr><th>Account</th><th>Source</th><th>Owner</th><th class="num">Balance</th><th class="num">Transactions</th><th>Latest</th><th></th></tr>
      ${accounts.map(a => `<tr style="${a.hidden ? 'opacity:.5' : ''}"><td><b>${esc(a.institution_name)}</b> · ${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ''}
          ${a.is_churn ? '<span class="tag churn">churn</span>' : ''} ${a.hidden ? '<span class="tag">hidden</span>' : ''}<div class="small muted">${esc(a.type || '')}</div></td>
        <td>${a.source === 'plaid' ? 'Plaid' : 'CSV'}${a.source === 'csv' && a.has_csv_profile ? '<div class="small muted">mapping saved</div>' : ''}</td>
        <td>${esc(a.owner || '')}</td><td class="num">${money(a.current_balance)}</td><td class="num">${a.tx_count}</td><td>${esc(a.last_tx_date || '—')}</td>
        <td><div class="row" style="flex-wrap:nowrap"><button data-import="${a.id}">Import CSV</button><button data-edit="${a.id}">Edit</button></div></td></tr>`).join('')
        || '<tr><td colspan="7" class="muted">No accounts yet.</td></tr>'}</table></div>
      <p class="muted small">CSV import also works for Plaid-linked accounts (e.g. to load older history). Matching transactions are detected and hidden, so nothing is counted twice.</p>
    </div>`;

  $('#link-bank') && ($('#link-bank').onclick = () => startLinkFlow());
  $('#sandbox-item') && ($('#sandbox-item').onclick = async e => {
    e.target.disabled = true;
    try { const r = await api('POST', '/api/plaid/sandbox-item'); toast(`Sandbox Item created: ${r.sync ? r.sync.added : 0} transactions so far (sandbox data can take a moment; sync again)`); } catch (err) { fail(err); }
    route();
  });
  $('#sync-all').onclick = async e => {
    e.target.disabled = true; e.target.textContent = 'Syncing…';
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

let linkInProgress = false;
async function startLinkFlow() {
  if (linkInProgress) return toast('A Plaid Link session is already open');
  const s = STATUS.slots;
  const body = openModal(`
    <h2>Link a long-term bank through Plaid</h2>
    <p>This uses <b>1 of your ${s.limit}</b> Trial slots (${s.remaining} left), permanently. Disconnecting later does not return it.</p>
    <label><span>Which bank are you about to link?</span><input id="lk-name" placeholder="e.g. Chase" autofocus></label>
    <label class="row"><input type="checkbox" id="lk-longterm"> This is a long-term account, not a churn bonus account (churn accounts go in as CSV).</label>
    <label class="row"><input type="checkbox" id="lk-once"> I'll log in once and finish. If Link shows an error, I won't immediately retry another bank.</label>
    <div id="lk-matches"></div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button id="lk-cancel">Cancel</button><button class="primary" id="lk-go">Check & continue</button></div>`);
  $('#lk-cancel', body).onclick = closeModal;
  let confirmedDifferentLogin = false;
  $('#lk-go', body).onclick = async () => {
    const name = $('#lk-name', body).value.trim();
    if (!name) return toast('Type the bank name first');
    if (!$('#lk-longterm', body).checked || !$('#lk-once', body).checked) return toast('Tick both boxes to continue');
    try {
      const pre = await api('POST', '/api/plaid/precheck', { institutionName: name });
      if (!pre.slots.canLink) { closeModal(); return toast('No Plaid slots left'); }
      if (pre.matches.length && !confirmedDifferentLogin) {
        $('#lk-matches', body).innerHTML = `<div class="notice bad"><b>You already have a connection to this bank:</b>
          <ul>${pre.matches.map(m => `<li>#${m.id} ${esc(m.institution_name)} (${esc(m.status)}): ${esc(m.accounts || 'no accounts')}</li>`).join('')}</ul>
          If it stopped working, close this and use <b>Reconnect</b>, which repairs it without using a slot. Need a new account at the same bank?
          Plaid usually picks it up on the existing connection after a sync.<br><br>
          <label class="row"><input type="checkbox" id="lk-diff"> This is a <b>different login</b> (e.g. my wife's own username), not the one above.</label></div>`;
        $('#lk-diff', body).onchange = e => { confirmedDifferentLogin = e.target.checked; };
        return;
      }
      closeModal();
      await openPlaidLink();
    } catch (err) { fail(err); }
  };
}

async function openPlaidLink({ itemId } = {}) {
  if (typeof Plaid === 'undefined') return toast('Plaid Link script failed to load (check your internet connection)');
  linkInProgress = true;
  try {
    const { linkToken } = await api('POST', '/api/plaid/link-token', itemId ? { itemId } : {});
    const handler = Plaid.create({
      token: linkToken,
      onSuccess: async (publicToken, metadata) => {
        linkInProgress = false;
        try {
          if (itemId) {
            await api('POST', `/api/plaid/repaired/${itemId}`);
            toast('Reconnected and synced');
          } else {
            const r = await api('POST', '/api/plaid/exchange', {
              publicToken,
              metadata: {
                institution: metadata.institution, link_session_id: metadata.link_session_id,
                accounts: (metadata.accounts || []).map(a => ({ id: a.id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype })),
              },
            });
            if (r.duplicate) {
              alert(`Duplicate detected: this login is already connected as Item #${r.existingItemId} (${r.overlappingAccounts.map(a => `${a.name} ••${a.mask}`).join(', ')}).\n\nThe new connection was NOT saved. Plaid still counts it, so it's shown as a used slot.`);
            } else toast(`Linked! Imported ${r.sync.added} transactions. Plaid may send more history over the next few minutes; press Sync later.`, 8000);
          }
        } catch (err) { fail(err); }
        route();
      },
      onExit: (err) => {
        linkInProgress = false;
        if (err) toast(`Plaid Link closed: ${err.display_message || err.error_message || err.error_code}`, 8000);
      },
    });
    handler.open();
  } catch (err) { linkInProgress = false; fail(err); }
}
const reconnect = itemId => openPlaidLink({ itemId });

function editAccountModal(a) {
  const isNew = !a, csv = isNew || a.source === 'csv';
  const body = openModal(`
    <h2>${isNew ? 'Add a CSV account' : `Edit ${esc(a.institution_name)} · ${esc(a.name)}`}</h2>
    ${csv ? `
      <div class="grid">
        <label><span>Bank (CSV column mapping is remembered per bank)</span><input id="ea-inst" value="${esc(a?.institution_name || '')}" placeholder="e.g. Huntington"></label>
        <label><span>Account name</span><input id="ea-name" value="${esc(a?.name || '')}" placeholder="e.g. Perks Checking"></label>
        <label><span>Last 4 digits</span><input id="ea-mask" value="${esc(a?.mask || '')}" maxlength="4"></label>
        <label><span>Type</span><select id="ea-type">${['depository', 'credit', 'investment', 'loan', 'other'].map(t => `<option ${a?.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <label><span>Current balance (optional; updates from CSV if it has a balance column)</span><input id="ea-bal" type="number" step="0.01" value="${a?.current_balance ?? ''}"></label>
      </div>` : '<p class="muted">Plaid accounts get their name and balance from the bank.</p>'}
    <div class="grid">
      <label><span>Owner</span><input id="ea-owner" value="${esc(a?.owner || '')}" placeholder="me / wife / joint" list="owners"><datalist id="owners"><option>me</option><option>wife</option><option>joint</option></datalist></label>
    </div>
    ${!isNew && a.type === 'credit' ? `<h3>Statement & payment</h3><div class="grid">
      <label><span>Statement closes on day (of the month)</span><input id="ea-close" type="number" min="1" max="31" value="${a.statement_close_day ?? ''}" placeholder="e.g. 20"></label>
      <p class="muted" style="grid-column:1/-1;margin:0">Example: a period of Oct 20–Nov 20 paid on Dec 14 → closes on <b>20</b>, due on <b>14</b>. The app works out which month each payment lands in.</p>
      <label><span>Payment due / autopay on day (of the month)</span><input id="ea-due" type="number" min="1" max="31" value="${a.payment_due_day ?? ''}" placeholder="e.g. 14"></label>
      <label><span>Paid from</span><select id="ea-payfrom"><option value="">—</option>${(window.ACCOUNTS || []).filter(x => x.type === 'depository').map(x => `<option value="${x.id}" ${a.pay_from_account_id === x.id ? 'selected' : ''}>${esc(x.institution_name)} · ${esc(x.name)}</option>`).join('')}</select></label>
      </div><p class="small muted">Both days are on your card statement. They let the app estimate each statement and show the payment on its due date.</p>` : ''}
    ${!isNew && a.type === 'depository' ? `<label><span>Counts as spending cash?</span><select id="ea-cash">
      <option value="auto" ${a.counts_as_cash === null ? 'selected' : ''}>Automatic (checking yes; savings and churn no)</option>
      <option value="1" ${a.counts_as_cash === 1 ? 'selected' : ''}>Yes</option><option value="0" ${a.counts_as_cash === 0 ? 'selected' : ''}>No</option></select></label>` : ''}
    <label class="row"><input type="checkbox" id="ea-churn" ${isNew || a.is_churn ? 'checked' : ''}> Churn (bonus) account</label>
    ${!isNew ? `<label class="row"><input type="checkbox" id="ea-hidden" ${a.hidden ? 'checked' : ''}> Hide from overview balances</label>` : ''}
    <div class="row" style="justify-content:space-between;margin-top:12px">
      <div>${!isNew && csv ? '<button class="danger" id="ea-del">Delete account & its transactions</button>' : ''}</div>
      <div class="row"><button id="ea-cancel">Cancel</button><button class="primary" id="ea-save">Save</button></div>
    </div>`);
  $('#ea-cancel', body).onclick = closeModal;
  $('#ea-save', body).onclick = async () => {
    const payload = { owner: $('#ea-owner', body).value, is_churn: $('#ea-churn', body).checked };
    if (!isNew) payload.hidden = $('#ea-hidden', body).checked;
    if ($('#ea-close', body)) Object.assign(payload, { statement_close_day: $('#ea-close', body).value, payment_due_day: $('#ea-due', body).value, pay_from_account_id: $('#ea-payfrom', body).value || null });
    if ($('#ea-cash', body)) payload.counts_as_cash = $('#ea-cash', body).value === 'auto' ? 'auto' : $('#ea-cash', body).value === '1';
    if (csv) Object.assign(payload, { institution_name: $('#ea-inst', body).value.trim(), name: $('#ea-name', body).value.trim(),
      mask: $('#ea-mask', body).value.trim(), type: $('#ea-type', body).value, current_balance: $('#ea-bal', body).value === '' ? null : Number($('#ea-bal', body).value) });
    try { isNew ? await api('POST', '/api/accounts', payload) : await api('PUT', `/api/accounts/${a.id}`, payload); closeModal(); route(); } catch (e) { fail(e); }
  };
  if ($('#ea-del', body)) $('#ea-del', body).onclick = async () => {
    if (!confirm(`Delete ${a.name} and all ${a.tx_count} of its transactions?`)) return;
    try { await api('DELETE', `/api/accounts/${a.id}`); closeModal(); route(); } catch (e) { fail(e); }
  };
}

function csvImportModal(account) {
  const body = openModal(`
    <h2>Import CSV → ${esc(account.institution_name)} · ${esc(account.name)}</h2>
    <p class="muted small">Download transactions from the bank's website as CSV, then choose the file. Re-importing an overlapping date range is safe: rows already imported are skipped.</p>
    <input type="file" id="ci-file" accept=".csv,text/csv">
    <div id="ci-map"></div>`);
  $('#ci-file', body).onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    try {
      const p = await api('POST', '/api/csv/preview', { accountId: account.id, text });
      renderMapping(body, account, text, p);
    } catch (err) { fail(err); }
  };
}

function renderMapping(body, account, text, p) {
  const m = { ...p.mapping };
  const colSel = (key, allowNone) => `<select data-k="${key}">${allowNone ? '<option value="-1">(none)</option>' : ''}
    ${p.headers.map((h, i) => `<option value="${i}" ${m[key] === i ? 'selected' : ''}>${esc(h || `Column ${i + 1}`)}</option>`).join('')}</select>`;
  $('#ci-map', body).innerHTML = `
    ${p.savedFrom ? `<div class="notice">Using the saved column mapping (${p.savedFrom === 'bank' ? `saved for ${esc(account.institution_name)}` : esc(p.savedFrom)}). Check the preview below.</div>` : ''}
    <div class="grid">
      <label><span>Date column</span>${colSel('date')}</label>
      <label><span>Description column</span>${colSel('description')}</label>
      <label><span>Date format</span><select data-k="dateFormat">${['auto', 'MDY', 'DMY'].map(f => `<option ${m.dateFormat === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
      <label><span>Amounts are in…</span><select data-k="amountMode"><option value="single" ${m.amountMode === 'single' ? 'selected' : ''}>One column</option><option value="split" ${m.amountMode === 'split' ? 'selected' : ''}>Separate debit/credit columns</option></select></label>
    </div>
    <div class="grid" id="ci-single" ${m.amountMode === 'split' ? 'hidden' : ''}>
      <label><span>Amount column</span>${colSel('amount', true)}</label>
      <label><span>Positive numbers mean…</span><select data-k="positiveMeans"><option value="inflow" ${m.positiveMeans === 'inflow' ? 'selected' : ''}>Money in (most bank accounts)</option><option value="outflow" ${m.positiveMeans === 'outflow' ? 'selected' : ''}>Money out / charges (many credit cards)</option></select></label>
    </div>
    <div class="grid" id="ci-split" ${m.amountMode === 'split' ? '' : 'hidden'}>
      <label><span>Debit (money out) column</span>${colSel('debit', true)}</label>
      <label><span>Credit (money in) column</span>${colSel('credit', true)}</label>
    </div>
    <label><span>Running balance column (optional; updates the account balance)</span>${colSel('balance', true)}</label>
    <h3>Preview <span class="muted small">(green = money in)</span></h3>
    <div id="ci-preview" class="table-scroll"></div>
    <label class="row"><input type="checkbox" id="ci-remember" checked> Remember this mapping for ${esc(account.institution_name)}</label>
    <div class="row" style="justify-content:flex-end"><button id="ci-cancel">Cancel</button><button class="primary" id="ci-import">Import</button></div>`;

  const refresh = async () => {
    $('#ci-single', body).hidden = m.amountMode === 'split';
    $('#ci-split', body).hidden = m.amountMode !== 'split';
    try {
      const r = await api('POST', '/api/csv/import', { accountId: account.id, text, mapping: m, dryRun: true });
      $('#ci-preview', body).innerHTML = `<p class="small muted">${r.count} transactions read${r.errors.length ? `, ${r.errors.length} line(s) skipped` : ''}.</p>
        <table><tr><th>Date</th><th>Description</th><th class="num">Amount</th></tr>
        ${r.preview.map(t => `<tr><td>${t.date}</td><td>${esc(t.description)}</td><td class="num ${t.amount > 0 ? 'pos' : ''}">${money(t.amount)}</td></tr>`).join('')}</table>
        ${r.errors.length ? `<details><summary class="small">Skipped lines</summary><pre class="small">${esc(r.errors.join('\n'))}</pre></details>` : ''}`;
    } catch (err) { $('#ci-preview', body).innerHTML = `<div class="notice">${esc(err.message)}</div>`; }
  };
  $$('#ci-map select[data-k]', body).forEach(s => s.onchange = () => {
    const k = s.dataset.k;
    m[k] = ['dateFormat', 'amountMode', 'positiveMeans'].includes(k) ? s.value : +s.value;
    refresh();
  });
  $('#ci-cancel', body).onclick = closeModal;
  $('#ci-import', body).onclick = async () => {
    try {
      const r = await api('POST', '/api/csv/import', { accountId: account.id, text, mapping: m, remember: $('#ci-remember', body).checked });
      closeModal();
      toast(`Imported ${r.added} new · ${r.alreadyImported} already imported · ${r.matchedPlaid} matched Plaid transactions${r.skippedLines ? ` · ${r.skippedLines} lines skipped` : ''}`, 8000);
      route();
    } catch (err) { fail(err); }
  };
  refresh();
}

// ---------- Transactions ----------
VIEWS.transactions = async view => {
  const accounts = await api('GET', '/api/accounts');
  const f = { month: sessionStorage.txCat ? '' : (sessionStorage.txMonth ?? thisMonth()), accountId: '', category: sessionStorage.txCat || '', search: '', showDuplicates: '' };
  delete sessionStorage.txCat;
  view.innerHTML = `
    <h1>Transactions</h1>
    <div class="card row">
      <input type="month" id="tf-month" value="${f.month}" title="Leave empty for all months">
      <select id="tf-account"><option value="">All accounts</option>${accounts.map(a => `<option value="${a.id}">${esc(a.institution_name)} · ${esc(a.name)}${a.mask ? ` ••${esc(a.mask)}` : ''}</option>`).join('')}</select>
      <select id="tf-category">${categoryOptions(f.category, { includeBlank: true })}</select>
      <input id="tf-search" placeholder="Search description" type="search">
      <label class="row small"><input type="checkbox" id="tf-dups"> Show hidden duplicates</label>
      <a class="btn" href="/api/export/transactions.csv">Export all (CSV)</a>
    </div>
    <div class="card"><div id="tx-summary" class="muted small"></div><div class="table-scroll" id="tx-table"></div></div>`;
  if (!f.category) $('#tf-category').value = '';
  const load = async () => {
    const qs = new URLSearchParams({ month: f.month, accountId: f.accountId, category: f.category, search: f.search, showDuplicates: f.showDuplicates });
    const txs = await api('GET', `/api/transactions?${qs}`);
    const inflow = txs.filter(t => !t.duplicate_of && t.amount > 0).reduce((s, t) => s + t.amount, 0);
    const outflow = txs.filter(t => !t.duplicate_of && t.amount < 0).reduce((s, t) => s + t.amount, 0);
    $('#tx-summary').textContent = `${txs.length} transactions · in ${money(inflow)} · out ${money(-outflow)}${txs.length >= 500 ? ' (showing the newest 500)' : ''}`;
    $('#tx-table').innerHTML = `<table><tr><th>Date</th><th>Description</th><th>Account</th><th>Category</th><th class="num">Amount</th></tr>
      ${txs.map(t => `<tr class="${t.duplicate_of ? 'dup' : ''}"><td>${t.date}${t.pending ? ' <span class="tag">pending</span>' : ''}</td>
        <td>${esc(t.merchant || t.description)}${t.merchant && t.merchant !== t.description ? `<div class="small muted">${esc(t.description)}</div>` : ''}
          ${t.duplicate_of ? `<div class="small muted">Duplicate of #${t.duplicate_of} (hidden) <button data-notdup="${t.id}">Not a duplicate</button></div>` : ''}</td>
        <td class="small">${esc(t.institution_name)} · ${esc(t.account_name)} <span class="tag">${t.source}</span></td>
        <td><select data-cat="${t.id}">${categoryOptions(t.category)}</select>${t.category_locked ? ` <span class="small muted" title="Set by hand">✎</span> <button class="small" data-unlock="${t.id}" title="Let rules decide again">↺</button>` : ''}</td>
        <td class="num ${t.amount > 0 ? 'pos' : ''}">${money(t.amount)}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No transactions match.</td></tr>'}</table>`;
    $$('[data-cat]').forEach(s => s.onchange = () => recategorize(txs.find(t => t.id === +s.dataset.cat), s.value, load));
    $$('[data-unlock]').forEach(b => b.onclick = async () => { await api('PUT', `/api/transactions/${b.dataset.unlock}`, { unlock: true }).catch(fail); load(); });
    $$('[data-notdup]').forEach(b => b.onclick = async () => { await api('PUT', `/api/transactions/${b.dataset.notdup}`, { notDuplicate: true }).catch(fail); load(); });
  };
  $('#tf-month').onchange = e => { f.month = sessionStorage.txMonth = e.target.value; load(); };
  $('#tf-account').onchange = e => { f.accountId = e.target.value; load(); };
  $('#tf-category').onchange = e => { f.category = e.target.value; load(); };
  $('#tf-dups').onchange = e => { f.showDuplicates = e.target.checked ? '1' : ''; load(); };
  let tmr; $('#tf-search').oninput = e => { clearTimeout(tmr); tmr = setTimeout(() => { f.search = e.target.value; load(); }, 250); };
  load();
};

function suggestPattern(t) {
  if (t.merchant) return t.merchant;
  // Strip digits / dates / reference numbers from the bank description.
  return t.description.replace(/\b(\d[\d\-\/#*x]*)\b/gi, ' ').replace(/\s{2,}/g, ' ').trim().split(' ').slice(0, 3).join(' ');
}

function recategorize(t, category, reload) {
  const body = openModal(`
    <h2>Categorize as “${esc(category)}”</h2>
    <p>${esc(t.date)} · ${esc(t.merchant || t.description)} · ${money(t.amount)}</p>
    <label class="row"><input type="checkbox" id="rc-rule" checked> Also create a rule: descriptions containing</label>
    <input id="rc-pattern" value="${esc(suggestPattern(t))}" style="width:100%">
    <p class="muted small">The rule applies to past and future transactions you haven't categorized by hand.</p>
    <div class="row" style="justify-content:flex-end"><button id="rc-cancel">Cancel</button><button class="primary" id="rc-save">Save</button></div>`);
  $('#rc-cancel', body).onclick = () => { closeModal(); reload(); };
  $('#rc-save', body).onclick = async () => {
    try {
      await api('PUT', `/api/transactions/${t.id}`, { category, createRule: $('#rc-rule', body).checked, rulePattern: $('#rc-pattern', body).value });
      closeModal(); toast('Saved'); reload();
    } catch (e) { fail(e); }
  };
}

// ---------- Budgets ----------
VIEWS.budgets = async view => {
  const month = sessionStorage.budgetMonth || thisMonth();
  const [d, ins] = await Promise.all([api('GET', `/api/budgets?month=${month}`), month === thisMonth() ? api('GET', '/api/insights') : Promise.resolve(null)]);
  const live = CATEGORIES.filter(c => !c.archived);
  const missingExp = live.filter(c => c.kind === 'expense' && !d.rows.some(r => r.category === c.name)).map(c => c.name);
  const missingInc = live.filter(c => c.kind === 'income' && !d.income.rows.some(r => r.category === c.name)).map(c => c.name);
  const planInputs = r => `<td class="num"><input type="number" step="1" style="width:90px" data-def="${esc(r.category)}" value="${r.defaultBudget ?? ''}" placeholder="—"></td>
    <td class="num"><input type="number" step="1" style="width:90px" data-ovr="${esc(r.category)}" value="${r.isOverride ? r.budget : ''}" placeholder="same"></td>`;
  const net = (n, label) => `<span class="${n >= 0 ? 'pos' : 'neg-strong'}">${n >= 0 ? `${label} ${money(n)}` : `Short ${money(-n)}`}</span>`;
  view.innerHTML = `
    <h1>Budget</h1>
    <div class="card row" style="justify-content:space-between">
      <div class="row"><button id="bm-prev" aria-label="Previous month">‹</button><input type="month" id="bm" value="${month}"><button id="bm-next" aria-label="Next month">›</button></div>
      <div class="row">
        <span>Planned: income ${money(d.income.totalPlanned)} − spending ${money(d.totalBudget)} = <b>${net(d.plannedNet, 'save')}</b></span>
        <span>Actual: ${money(d.income.totalActual)} − ${money(d.totalSpent)} = <b>${net(d.actualNet, 'saved')}</b></span>
      </div>
    </div>
    ${ins ? `<div class="card"><h2>Insights</h2>${insightList(ins)}</div>` : ''}
    <div class="card table-scroll"><h2>Income</h2><table>
      <tr><th>Source</th><th class="num">Planned / month</th><th class="num">Just ${monthLabel(month)}</th><th class="num">Expected (schedule)</th><th class="num">Received</th><th class="num">Diff.</th></tr>
      ${d.income.rows.map(r => `<tr><td>${esc(r.category)}${r.role === 'paycheck' ? ' <span class="tag">paycheck</span>' : r.role === 'reimbursement' ? ' <span class="tag">reimbursement</span>' : ''}</td>${planInputs(r)}
        <td class="num">${r.expectedFromSchedule === null ? '<span class="muted">—</span>' : `${money(r.expectedFromSchedule)}<div class="small muted">${r.paydays} payday${r.paydays === 1 ? '' : 's'}</div>`}</td>
        <td class="num">${money(r.received)}</td><td class="num">${r.diff === null ? '' : `<span class="${r.diff >= 0 ? 'pos' : ''}">${r.diff >= 0 ? '+' : ''}${money(r.diff)}</span>`}</td></tr>`).join('')
        || '<tr><td colspan="6" class="muted">No income sources yet.</td></tr>'}
      <tr class="total"><td>Total</td><td class="num">${money(d.income.totalPlanned)}</td><td></td><td></td><td class="num">${money(d.income.totalActual)}</td><td class="num">${money(d.income.totalActual - d.income.totalPlanned)}</td></tr>
    </table>
    ${missingInc.length ? `<div class="row" style="margin-top:10px"><select id="ni-cat">${missingInc.map(c => `<option>${esc(c)}</option>`).join('')}</select>
      <input type="number" id="ni-amt" placeholder="Planned per month" style="width:150px"><button id="ni-add">Add to plan</button></div>` : ''}
    </div>
    <div class="card table-scroll"><h2>Expenses</h2><table>
      <tr><th>Category</th><th class="num">Planned / month</th><th class="num">Just ${monthLabel(month)}</th><th class="num">Actual</th><th class="num">Diff.</th><th style="width:24%">Progress</th></tr>
      ${d.rows.map(r => {
        const pct = r.budget ? Math.min(100, (r.spent / r.budget) * 100) : 0, over = r.budget !== null && r.spent > r.budget;
        return `<tr><td><a href="#transactions?category=${encodeURIComponent(r.category)}" onclick="sessionStorage.txMonth='${month}'">${esc(r.category)}</a></td>${planInputs(r)}
          <td class="num">${money(r.spent)}</td>
          <td class="num">${r.remaining === null ? '<span class="muted">no budget</span>' : over ? `<span class="tag bad">▲ over ${money(-r.remaining)}</span>` : money(r.remaining)}</td>
          <td>${r.budget !== null ? `<div class="bar-track" title="${Math.round((r.spent / (r.budget || 1)) * 100)}% used"><div class="bar-fill ${over ? 'over' : ''}" style="width:${pct}%"></div></div>` : ''}</td></tr>`;
      }).join('') || '<tr><td colspan="6" class="muted">No budgets or spending this month.</td></tr>'}
      <tr class="total"><td>Total</td><td class="num">${money(d.totalBudget)}</td><td></td><td class="num">${money(d.totalSpent)}</td><td class="num">${money(d.totalBudget - d.totalSpent)}</td><td></td></tr>
    </table>
    ${missingExp.length ? `<div class="row" style="margin-top:10px"><select id="nb-cat">${missingExp.map(c => `<option>${esc(c)}</option>`).join('')}</select>
      <input type="number" id="nb-amt" placeholder="Planned per month" style="width:150px"><button id="nb-add">Add to plan</button></div>` : ''}
    <p class="muted small">See where this plan takes your cash over the next year on <a href="#projection">12-month projection</a>. “Planned / month” applies to every month. “Just ${monthLabel(month)}” overrides it for this month only (a 3-paycheck month, holiday spending, a yearly bill). Credit card charges count when you make them; the card payment itself is a transfer, so nothing is counted twice. Add, rename or archive categories in <a href="#settings">Settings</a>.</p></div>`;
  const go = ym => { sessionStorage.budgetMonth = ym; route(); };
  $('#bm').onchange = e => go(e.target.value);
  $('#bm-prev').onclick = () => go(monthShift(month, -1));
  $('#bm-next').onclick = () => go(monthShift(month, 1));
  const save = async (category, m, amount) => { try { await api('PUT', '/api/budgets', { category, month: m, amount: amount === '' ? null : amount }); route(); } catch (e) { fail(e); } };
  $$('[data-def]').forEach(i => i.onchange = () => save(i.dataset.def, null, i.value));
  $$('[data-ovr]').forEach(i => i.onchange = () => save(i.dataset.ovr, month, i.value));
  if ($('#nb-add')) $('#nb-add').onclick = () => $('#nb-amt').value && save($('#nb-cat').value, null, $('#nb-amt').value);
  if ($('#ni-add')) $('#ni-add').onclick = () => $('#ni-amt').value && save($('#ni-cat').value, null, $('#ni-amt').value);
};
function monthShift(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return `${y}-${String(m).padStart(2, '0')}`; }
function addDaysStr(d, n) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
const fmtDate = d => { const x = new Date(`${d}T00:00:00Z`); return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][x.getUTCDay()]} ${MONTHS[x.getUTCMonth()]} ${x.getUTCDate()}`; };

// ---------- Cash & bills ----------
function cashTiles(c) {
  return `<div class="grid">
    <div class="card stat"><div class="label">Spending cash</div><div class="value">${money(c.cash.total)}</div>
      <div class="small muted">${c.cash.accounts.map(a => esc(a.name)).join(', ') || 'No checking accounts'}</div></div>
    <div class="card stat"><div class="label">Owed on credit cards</div><div class="value">${money(c.cash.cardsOwed)}</div><div class="small muted">already spent, paid later</div></div>
    <div class="card stat"><div class="label">Cash after cards</div><div class="value ${c.cash.afterCards < 0 ? 'neg-strong' : ''}">${money(c.cash.afterCards)}</div><div class="small muted">what's really yours today</div></div>
    <div class="card stat"><div class="label">Safe to spend${c.nextIncome ? ` until ${fmtDate(c.nextIncome.date)}` : ''}</div><div class="value">${money(c.safeToSpendBeforeNextIncome)}</div>
      <div class="small muted">after bills and card payments due before the next paycheck</div></div>
  </div>`;
}
function calendarList(rows) {
  if (!rows.length) return '<p class="muted">Nothing scheduled.</p>';
  const pill = r => ({ paid: '<span class="tag good">paid ✓</span>', received: '<span class="tag good">received ✓</span>', late: '<span class="tag warn">not seen yet</span>',
    missed: '<span class="tag bad">missed?</span>', upcoming: '' }[r.status] || '');
  return `<table>${rows.map(r => `<tr><td class="nowrap">${fmtDate(r.date)}</td>
    <td>${esc(r.name)} ${r.autopay ? '<span class="tag">autopay</span>' : ''}${r.payMethod === 'card' && !r.card ? '<span class="tag">on card</span>' : ''} ${pill(r)}
      ${r.account ? `<div class="small muted">${esc(r.account)}${r.estimate ? ' · estimated' : ''}</div>` : ''}</td>
    <td class="num ${r.direction === 'in' ? 'pos' : ''}">${r.direction === 'in' ? '+' : '−'}${money(r.amount)}</td></tr>`).join('')}</table>`;
}
function lineChart(series, events) {
  const W = 760, H = 220, padL = 64, padR = 10, padT = 12, padB = 26;
  const vals = series.map(s => s.balance);
  let lo = Math.min(0, ...vals), hi = Math.max(...vals, 1);
  const step = Math.pow(10, Math.floor(Math.log10(Math.max(1, hi - lo)))) / 2;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = i => padL + (i / Math.max(1, series.length - 1)) * (W - padL - padR);
  const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo || 1));
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Projected spending cash by day">`;
  for (let k = 0; k <= 4; k++) { const v = lo + ((hi - lo) / 4) * k; svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${money(v, { whole: true })}</text>`; }
  if (lo < 0) svg += `<line class="zero-line" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"/>`;
  // Step line: the balance holds all day and changes when money moves.
  let d = `M${x(0)},${y(series[0].balance)}`;
  series.forEach((s, i) => { if (i) d += ` H${x(i)} V${y(s.balance)}`; });
  svg += `<path class="line" d="${d}"/>`;
  const bw = (W - padL - padR) / series.length;
  series.forEach((s, i) => {
    const ev = events.filter(e => e.date === s.date);
    if (ev.length) svg += `<circle class="dot" cx="${x(i)}" cy="${y(s.balance)}" r="4"/>`;
    const tip = `${fmtDate(s.date)}: ${money(s.balance)}${ev.length ? ' · ' + ev.map(e => `${e.label} ${e.amount > 0 ? '+' : '−'}${money(Math.abs(e.amount))}`).join('; ') : ''}`;
    svg += `<rect data-tip="${esc(tip)}" x="${x(i) - bw / 2}" y="${padT}" width="${bw}" height="${H - padT - padB}" fill="transparent"/>`;
    if (i % 7 === 0) svg += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${MONTHS[+s.date.slice(5, 7) - 1]} ${+s.date.slice(8)}</text>`;
  });
  return svg + '</svg>';
}

const FREQ_LABEL = { weekly: 'Weekly', biweekly: 'Every 2 weeks', semimonthly: 'Twice a month', monthly: 'Monthly', quarterly: 'Quarterly', semiannual: 'Every 6 months', yearly: 'Yearly', irregular: 'Irregular (no fixed dates)' };

VIEWS.cashflow = async view => {
  const [c, rec, sugg, cal, accounts] = await Promise.all([api('GET', '/api/cashflow?days=60'), api('GET', '/api/recurring'), api('GET', '/api/recurring/suggestions'),
    api('GET', `/api/calendar?from=${addDaysStr(today(), -10)}&to=${addDaysStr(today(), 45)}`), api('GET', '/api/accounts')]);
  window.ACCOUNTS = accounts;
  const bills = rec.filter(r => r.direction === 'out'), incomes = rec.filter(r => r.direction === 'in');
  const recRow = r => `<tr style="${r.active ? '' : 'opacity:.5'}"><td><b>${esc(r.name)}</b>${r.autopay ? ' <span class="tag">autopay</span>' : ''}${r.category ? `<div class="small muted">${esc(r.category)}</div>` : ''}</td>
    <td class="small">${FREQ_LABEL[r.frequency]}${r.active_months && r.active_months.split(',').length < 12 ? `<div class="muted">only ${r.active_months.split(',').map(m => MONTHS[m - 1]).join(', ')}</div>` : ''}</td>
    <td class="num">${money(r.amount)}${r.amount_mode === 'average' ? '<div class="small muted">≈ recent average</div>' : ''}</td>
    <td class="small">${r.account_name ? `${esc(r.institution_name)} · ${esc(r.account_name)}` : '—'}${r.direction === 'out' ? `<div class="muted">${r.pay_method === 'card' ? 'charged to card' : 'from bank'}</div>` : ''}</td>
    <td class="nowrap">${r.next ? fmtDate(r.next.date) : '—'}</td>
    <td class="small">${r.last ? `${esc(r.last.transaction.date)} · ${money(Math.abs(r.last.transaction.amount))}` : '<span class="muted">not matched yet</span>'}</td>
    <td><button data-redit="${r.id}">Edit</button></td></tr>`;
  const recTable = (list, empty) => list.length ? `<div class="table-scroll"><table><tr><th>Name</th><th>How often</th><th class="num">Amount</th><th>Account</th><th>Next</th><th>Last seen</th><th></th></tr>${list.map(recRow).join('')}</table></div>` : `<p class="muted">${empty}</p>`;
  view.innerHTML = `
    <h1>Cash &amp; bills</h1>
    ${cashTiles(c)}
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Spending cash, next 60 days</h2>
      <span class="small muted">Lowest: <b>${money(c.lowest.balance)}</b> on ${fmtDate(c.lowest.date)}</span></div>
      ${lineChart(c.series, c.events)}
      <details><summary class="small">Every scheduled move (${c.events.length})</summary><table><tr><th>Date</th><th>What</th><th class="num">Amount</th><th class="num">Balance after</th></tr>
        ${c.events.map(e => `<tr><td class="nowrap">${fmtDate(e.date)}</td><td>${esc(e.label)}${e.late ? ' <span class="tag warn">late</span>' : ''}${e.estimate ? ' <span class="small muted">(estimate)</span>' : ''}</td>
          <td class="num ${e.amount > 0 ? 'pos' : ''}">${e.amount > 0 ? '+' : '−'}${money(Math.abs(e.amount))}</td><td class="num">${money(e.balanceAfter)}</td></tr>`).join('')}</table></details>
      <p class="small muted">Starts from today's balances in your spending-cash accounts. Adds income on each source's paydays; subtracts bills paid from the bank and each card's payment on its due date. Card purchases don't move this line until the card is paid, but they already count in “Cash after cards”.</p>
    </div>
    <div class="grid">
      <div class="card"><h2>Coming up (next 45 days)</h2>${calendarList(cal.filter(r => r.date >= today() || r.status === 'late' || r.status === 'missed'))}</div>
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
      </div>
    </div>
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Bills</h2><button class="primary" id="add-bill">+ Add bill</button></div>
      ${recTable(bills, 'No bills yet. Add them, or use the suggestions below.')}</div>
    <div class="card"><div class="row" style="justify-content:space-between"><h2>Income sources</h2><button class="primary" id="add-income">+ Add income source</button></div>
      ${recTable(incomes, 'No income sources yet.')}
      <p class="small muted">Each source is tracked on its own: its own schedule, expected amount and category. A teacher paycheck can skip July and August; a biweekly paycheck picks up its 3-payday months automatically.</p></div>
    ${sugg.length ? `<div class="card"><h2>Found in your transactions</h2><p class="small muted">These repeat on a schedule but aren't set up yet.</p><table>
      ${sugg.map((g, i) => `<tr><td><b>${esc(g.name)}</b><div class="small muted">${g.occurrences}× · last ${esc(g.lastDate)}</div></td><td>${g.direction === 'in' ? 'income' : 'bill'} · ${FREQ_LABEL[g.frequency]}</td>
        <td class="num">${money(g.amount)}</td><td><button data-sugg="${i}">Add…</button></td></tr>`).join('')}</table></div>` : ''}`;

  $('#add-bill').onclick = () => recurringModal({ direction: 'out' }, accounts);
  $('#add-income').onclick = () => recurringModal({ direction: 'in' }, accounts);
  $$('[data-redit]').forEach(b => b.onclick = () => recurringModal(rec.find(r => r.id === +b.dataset.redit), accounts));
  $$('[data-sugg]').forEach(b => b.onclick = () => recurringModal({ ...sugg[+b.dataset.sugg], name: sugg[+b.dataset.sugg].name.replace(/\b\w/g, ch => ch.toUpperCase()).replace(/\B\w/g, ch => ch.toLowerCase()) }, accounts));
  $$('[data-cardedit]').forEach(b => b.onclick = () => editAccountModal(accounts.find(a => a.id === +b.dataset.cardedit)));
};

function recurringModal(r, accounts) {
  const isNew = !r.id, isIn = r.direction === 'in';
  const months = new Set(String(r.active_months || '1,2,3,4,5,6,7,8,9,10,11,12').split(',').map(Number));
  const cats = CATEGORIES.filter(c => !c.archived && c.kind === (isIn ? 'income' : 'expense'));
  const body = openModal(`
    <h2>${isNew ? (isIn ? 'Add an income source' : 'Add a bill') : `Edit ${esc(r.name)}`}</h2>
    <div class="grid">
      <label><span>Name</span><input id="rf-name" value="${esc(r.name || '')}" placeholder="${isIn ? 'e.g. Teaching paycheck' : 'e.g. Electric bill'}"></label>
      <label><span>${isIn ? 'Usual amount' : 'Amount'}</span><input id="rf-amount" type="number" step="0.01" value="${r.amount ?? ''}"></label>
      <label><span>Amount is</span><select id="rf-mode"><option value="fixed" ${r.amount_mode !== 'average' ? 'selected' : ''}>Fixed</option><option value="average" ${r.amount_mode === 'average' ? 'selected' : ''}>Varies: use the average of the last 3</option></select></label>
      <label><span>How often</span><select id="rf-freq">${Object.entries(FREQ_LABEL).filter(([k]) => isIn || k !== 'irregular').map(([k, l]) => `<option value="${k}" ${(r.frequency || 'monthly') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label><span>A date it happens (any real ${isIn ? 'payday' : 'due date'}; a month's last day means “last day of every month”)</span><input id="rf-anchor" type="date" value="${esc(r.anchor_date || '')}"></label>
      <label id="rf-second-wrap"><span>Second day each month</span><input id="rf-second" type="number" min="1" max="31" value="${r.second_day ?? ''}" placeholder="e.g. 15"></label>
      <label><span>Category</span><select id="rf-cat"><option value="">—</option>${cats.map(c => `<option ${c.name === r.category ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label><span>${isIn ? 'Deposited into' : 'Paid from'}</span><select id="rf-account"><option value="">—</option>${accounts.filter(a => isIn ? a.type === 'depository' : true)
        .map(a => `<option value="${a.id}" ${a.id === r.account_id ? 'selected' : ''}>${esc(a.institution_name)} · ${esc(a.name)}${a.type === 'credit' ? ' (card)' : ''}</option>`).join('')}</select></label>
      <label><span>${isIn ? 'Match deposits whose description contains (optional; otherwise matched by category)' : 'Match payments whose description contains'}</span><input id="rf-pattern" value="${esc(r.match_pattern || '')}" placeholder="e.g. ${isIn ? 'PAYROLL' : 'SCE'}"></label>
      <label><span>Owner</span><input id="rf-owner" value="${esc(r.owner || '')}" list="owners2"><datalist id="owners2"><option>me</option><option>wife</option><option>joint</option></datalist></label>
    </div>
    <div><span class="small muted">Happens in these months</span>
      <div class="row">${MONTHS.map((m, i) => `<label class="row small"><input type="checkbox" data-am="${i + 1}" ${months.has(i + 1) ? 'checked' : ''}>${m}</label>`).join('')}</div></div>
    ${!isIn ? `<label class="row"><input type="checkbox" id="rf-autopay" ${r.autopay ? 'checked' : ''}> Autopay</label>` : ''}
    ${!isNew ? `<label class="row"><input type="checkbox" id="rf-active" ${r.active ? 'checked' : ''}> Active</label>` : ''}
    <label><span>Notes</span><input id="rf-notes" value="${esc(r.notes || '')}" style="width:100%"></label>
    <div class="row" style="justify-content:space-between;margin-top:12px">
      <div>${!isNew ? '<button class="danger" id="rf-del">Delete</button>' : ''}</div>
      <div class="row"><button id="rf-cancel">Cancel</button><button class="primary" id="rf-save">Save</button></div></div>`);
  const showSecond = () => { $('#rf-second-wrap', body).hidden = $('#rf-freq', body).value !== 'semimonthly'; };
  $('#rf-freq', body).onchange = showSecond; showSecond();
  $('#rf-cancel', body).onclick = closeModal;
  $('#rf-save', body).onclick = async () => {
    const accountId = $('#rf-account', body).value;
    const acct = accounts.find(a => a.id === +accountId);
    const data = {
      direction: r.direction, name: $('#rf-name', body).value.trim(), amount: $('#rf-amount', body).value, amount_mode: $('#rf-mode', body).value,
      frequency: $('#rf-freq', body).value, anchor_date: $('#rf-anchor', body).value, second_day: $('#rf-second', body).value,
      category: $('#rf-cat', body).value, account_id: accountId, pay_method: acct && acct.type === 'credit' ? 'card' : 'cash',
      match_pattern: $('#rf-pattern', body).value.trim(), owner: $('#rf-owner', body).value, notes: $('#rf-notes', body).value,
      active_months: $$('[data-am]', body).filter(c => c.checked).map(c => c.dataset.am).join(',') || '1,2,3,4,5,6,7,8,9,10,11,12',
    };
    if ($('#rf-autopay', body)) data.autopay = $('#rf-autopay', body).checked;
    if ($('#rf-active', body)) data.active = $('#rf-active', body).checked;
    try { isNew ? await api('POST', '/api/recurring', data) : await api('PUT', `/api/recurring/${r.id}`, data); closeModal(); route(); } catch (e) { fail(e); }
  };
  if ($('#rf-del', body)) $('#rf-del', body).onclick = async () => { if (confirm(`Delete ${r.name}?`)) { await api('DELETE', `/api/recurring/${r.id}`).catch(fail); closeModal(); route(); } };
}

// ---------- 12-month projection ----------
// Same arithmetic as src/projection.js (resolve + summarize), so what-if edits recompute instantly.
const pjResolve = (cell, def) => cell.override !== null && cell.override !== undefined ? { amount: cell.override, basis: 'override' }
  : cell.schedule !== null && cell.schedule !== undefined ? { amount: cell.schedule, basis: 'schedule' }
  : def !== null && def !== undefined ? { amount: def, basis: 'default' } : { amount: 0, basis: 'none' };
const r2c = n => Math.round((n || 0) * 100) / 100;

function pjApply(base, pending) {
  // Copy of the server rows with unsaved edits applied. pending: Map "category|YYYY-MM" or "category|" → number | null.
  const rows = base.rows.map(r => ({ ...r, cells: r.cells.map(c => ({ ...c })) }));
  for (const [key, val] of pending) {
    const [cat, month] = key.split('|');
    let row = rows.find(r => r.category === cat);
    if (!row) {
      const c = CATEGORIES.find(x => x.name === cat);
      row = { category: cat, kind: c.kind, role: c.role, defaultAmount: null, schedule: null, actualThisMonth: 0, added: true,
        cells: base.months.map(m => ({ month: m, override: null, schedule: null })) };
      rows.push(row);
    }
    if (month) row.cells.find(c => c.month === month).override = val;
    else row.defaultAmount = val;
  }
  return rows;
}
function pjSummarize(months, rows, start, unbudgeted = 0, unbSpent = 0) {
  let bal = start;
  return months.map((m, i) => {
    let income = 0, spending = 0;
    for (const r of rows) {
      let amt = pjResolve(r.cells[i], r.defaultAmount).amount;
      if (i === 0) amt = Math.max(0, amt - r.actualThisMonth);
      if (r.kind === 'income') income += amt; else spending += amt;
    }
    if (unbudgeted) spending += i === 0 ? Math.max(0, unbudgeted - unbSpent) : unbudgeted;
    bal = r2c(bal + income - spending);
    return { month: m, income: r2c(income), spending: r2c(spending), net: r2c(income - spending), endBalance: bal };
  });
}

/** Month-end cash: one series of bars from a zero baseline (negative months hang below it). */
function projectionChart(totals) {
  const W = 760, H = 240, padL = 64, padR = 8, padT = 12, padB = 26;
  const vals = totals.map(t => t.endBalance);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals, 1);
  const step = Math.pow(10, Math.floor(Math.log10(Math.max(1, hi - lo)))) / 2;
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo || 1));
  const bw = (W - padL - padR) / totals.length;
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Projected cash at the end of each month">`;
  for (let k = 0; k <= 4; k++) { const v = lo + ((hi - lo) / 4) * k; svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${money(v, { whole: true })}</text>`; }
  totals.forEach((t, i) => {
    const x = padL + i * bw + 2, w = Math.max(2, bw - 4), r = Math.min(4, w / 2);
    const y0 = y(0), yv = y(t.endBalance), h = Math.abs(yv - y0), rr = Math.min(r, h);
    // 4px rounded data end, square at the baseline.
    const path = h < 0.5 ? '' : t.endBalance >= 0
      ? `M${x},${y0} V${yv + rr} Q${x},${yv} ${x + rr},${yv} H${x + w - rr} Q${x + w},${yv} ${x + w},${yv + rr} V${y0} Z`
      : `M${x},${y0} V${yv - rr} Q${x},${yv} ${x + rr},${yv} H${x + w - rr} Q${x + w},${yv} ${x + w},${yv - rr} V${y0} Z`;
    const tip = `${monthLabel(t.month)}${i === 0 ? ' (rest of month)' : ''}: in ${money(t.income, { whole: true })} − out ${money(t.spending, { whole: true })} = ${t.net >= 0 ? '+' : '−'}${money(Math.abs(t.net), { whole: true })} · month-end cash ${money(t.endBalance, { whole: true })}`;
    svg += `<g data-tip="${esc(tip)}"><rect x="${x - 2}" y="${padT}" width="${w + 4}" height="${H - padT - padB}" fill="transparent"/>${path ? `<path class="bar" d="${path}"/>` : ''}</g>`;
    svg += `<text x="${x + w / 2}" y="${H - 8}" text-anchor="middle">${MONTHS[+t.month.slice(5) - 1]}</text>`;
  });
  if (lo < 0) svg += `<line class="zero-line" x1="${padL}" x2="${W - padR}" y1="${y(0)}" y2="${y(0)}"/>`;
  return svg + '</svg>';
}

VIEWS.projection = async view => {
  const base = await api('GET', '/api/projection');
  const pending = new Map();
  const useUnb = () => localStorage.pjUnbudgeted !== '0';
  const months = base.months;
  const amtInput = (attrs, value, cls, title) => `<input type="number" step="1" class="pj-in ${cls}" ${attrs} value="${value === null || value === undefined ? '' : Math.round(value * 100) / 100}" title="${esc(title)}">`;

  const rowHtml = r => {
    const cells = r.cells.map((c, i) => {
      const { amount, basis } = pjResolve(c, r.defaultAmount);
      const title = basis === 'override' ? `Just ${monthLabel(c.month)} (clear to go back to the plan)` : basis === 'schedule' ? `From the ${r.schedule.name} schedule; type to override` : basis === 'default' ? 'Planned / month; type to change just this month' : 'Nothing planned';
      const left = i === 0 ? ` · ${r.kind === 'income' ? 'received' : 'spent'} so far ${money(r.actualThisMonth)}, still to come ${money(Math.max(0, amount - r.actualThisMonth))}` : '';
      return `<td class="num">${amtInput(`data-pjc="${esc(r.category)}" data-m="${c.month}"`, basis === 'none' ? null : amount, `b-${basis}`, title + left)}</td>`;
    }).join('');
    const def = r.schedule
      ? `<span class="small muted" title="Comes from the income source's schedule on Cash &amp; bills">schedule</span>`
      : amtInput(`data-pjd="${esc(r.category)}"`, r.defaultAmount, 'b-default', 'Planned / month (every month without an override)');
    return `<tr data-row="${esc(r.category)}"><td class="nowrap">${esc(r.category)}${r.added ? ' <span class="tag">new</span>' : ''}</td><td class="num">${def}</td>${cells}<td class="num" data-yt="${esc(r.category)}"></td></tr>`;
  };

  function render() {
    const rows = pjApply(base, pending);
    const inc = rows.filter(r => r.kind === 'income'), exp = rows.filter(r => r.kind === 'expense');
    const missing = CATEGORIES.filter(c => !c.archived && (c.kind === 'income' || c.kind === 'expense') && !rows.some(r => r.category === c.name));
    view.innerHTML = `
      <h1>12-month projection</h1>
      <div id="pj-pending"></div>
      <div class="grid" id="pj-stats"></div>
      <div class="card"><div class="row" style="justify-content:space-between"><h2>Cash at the end of each month</h2><span class="small muted" id="pj-low"></span></div>
        <div id="pj-chart"></div>
        <p class="small muted">Starts from <b>cash after cards</b> today: ${money(base.start.cash)} spending cash − ${money(base.start.cardsOwed)} owed on cards = <b>${money(base.start.balance)}</b>.
          The budget counts a card purchase when you make it, so card balances are money already spent. ${monthLabel(months[0])} counts only what's still to come this month.</p>
      </div>
      <div class="card"><div class="row" style="justify-content:space-between"><h2>Plan</h2>
        <label class="row small" style="margin:0"><input type="checkbox" id="pj-unb" ${useUnb() ? 'checked' : ''}> Include spending with no budget (${money(base.unbudgeted.monthlyAverage, { whole: true })}/mo, 3-month average)</label></div>
        <p class="small muted">Type in any cell to try a what-if. A month cell changes just that month; the “Per month” column changes every month without its own amount. Clear a month cell to go back to the plan.
          Nothing is saved until you press <b>Save to budget</b>. Cell shading: <span class="pj-key b-default">planned / month</span> <span class="pj-key b-schedule">from income schedule</span> <span class="pj-key b-override">just this month</span> <span class="pj-key b-edited">unsaved</span></p>
        <div class="table-scroll"><table class="pj-table">
          <thead><tr><th>Category</th><th class="num">Per month</th>${months.map((m, i) => `<th class="num">${monthLabel(m)}${i === 0 ? '<div class="small muted">rest of month</div>' : ''}</th>`).join('')}<th class="num">12-month total</th></tr></thead>
          <tbody><tr class="pj-sec"><td colspan="${months.length + 3}">Income</td></tr>${inc.map(rowHtml).join('') || `<tr><td colspan="${months.length + 3}" class="muted">No income planned. Add an income source on <a href="#cashflow">Cash &amp; bills</a> or a category below.</td></tr>`}
          <tr class="pj-sec"><td colspan="${months.length + 3}">Spending</td></tr>${exp.map(rowHtml).join('') || `<tr><td colspan="${months.length + 3}" class="muted">No spending planned yet.</td></tr>`}
          <tr id="pj-unb-row"><td class="nowrap muted">No budget (3-mo avg)</td><td class="num muted">${money(base.unbudgeted.monthlyAverage, { whole: true })}</td>${months.map(() => '<td class="num muted" data-unb></td>').join('')}<td class="num muted" data-unb-total></td></tr></tbody>
          <tbody id="pj-totals"></tbody>
        </table></div>
        ${missing.length ? `<div class="row" style="margin-top:10px"><select id="pj-add-cat">${['income', 'expense'].map(k => `<optgroup label="${k === 'income' ? 'Income' : 'Spending'}">${missing.filter(c => c.kind === k).map(c => `<option>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select>
          <input type="number" id="pj-add-amt" placeholder="Per month" style="width:120px"><button id="pj-add">Add to plan</button></div>` : ''}
        ${base.unbudgeted.categories.length ? `<details style="margin-top:8px"><summary class="small">What's in “No budget”</summary><table class="small">${base.unbudgeted.categories.map(c => `<tr><td>${esc(c.category)}</td><td class="num">${money(c.monthlyAverage)}/mo</td></tr>`).join('')}</table></details>` : ''}
      </div>`;
    wire();
    recompute();
  }

  function recompute() {
    const rows = pjApply(base, pending);
    const unb = useUnb() ? base.unbudgeted.monthlyAverage : 0;
    const totals = pjSummarize(months, rows, base.start.balance, unb, base.unbudgeted.spentThisMonth);
    const saved = pjSummarize(months, base.rows, base.start.balance, unb, base.unbudgeted.spentThisMonth);
    const lowest = totals.reduce((lo, t) => (t.endBalance < lo.endBalance ? t : lo), totals[0]);
    const end = totals[totals.length - 1];
    const sum = k => totals.reduce((s, t) => s + t[k], 0);
    const firstNeg = totals.find(t => t.endBalance < 0);
    const delta = r2c(end.endBalance - saved[saved.length - 1].endBalance);

    $('#pj-stats').innerHTML = `
      <div class="card stat"><div class="label">Cash after cards today</div><div class="value">${money(base.start.balance, { whole: true })}</div></div>
      <div class="card stat"><div class="label">End of ${monthLabel(end.month)}</div><div class="value ${end.endBalance < 0 ? 'neg-strong' : ''}">${money(end.endBalance, { whole: true })}</div>
        <div class="small muted">${pending.size ? `${delta >= 0 ? '+' : '−'}${money(Math.abs(delta), { whole: true })} vs. your saved budget` : `${end.endBalance >= base.start.balance ? '+' : '−'}${money(Math.abs(end.endBalance - base.start.balance), { whole: true })} over 12 months`}</div></div>
      <div class="card stat"><div class="label">Lowest month-end</div><div class="value ${lowest.endBalance < 0 ? 'neg-strong' : ''}">${money(lowest.endBalance, { whole: true })}</div><div class="small muted">${monthLabel(lowest.month)}</div></div>
      <div class="card stat"><div class="label">12 months: in − out</div><div class="value">${money(sum('income'), { whole: true })} − ${money(sum('spending'), { whole: true })}</div></div>`;
    $('#pj-low').innerHTML = firstNeg ? `<span class="tag bad">▲ below $0 at the end of ${monthLabel(firstNeg.month)}</span>` : '<span class="tag good">✓ stays above $0</span>';
    $('#pj-chart').innerHTML = projectionChart(totals);
    $('#pj-pending').innerHTML = pending.size ? `<div class="notice row" style="justify-content:space-between"><span><b>${pending.size} unsaved change${pending.size === 1 ? '' : 's'}</b> (what-if). Your budget hasn't changed yet.</span>
      <span class="row"><button id="pj-discard">Discard</button><button class="primary" id="pj-save">Save to budget</button></span></div>` : '';
    if (pending.size) { $('#pj-discard').onclick = () => { pending.clear(); render(); }; $('#pj-save').onclick = save; }

    for (const r of rows) {
      const cell = $(`[data-yt="${CSS.escape(r.category)}"]`);
      if (cell) cell.textContent = money(r.cells.reduce((s, c) => s + pjResolve(c, r.defaultAmount).amount, 0), { whole: true });
    }
    $('#pj-unb-row').hidden = !unb;
    $$('[data-unb]').forEach((td, i) => { td.textContent = money(i === 0 ? Math.max(0, unb - base.unbudgeted.spentThisMonth) : unb, { whole: true }); });
    $('[data-unb-total]').textContent = money(unb * 12, { whole: true });
    const line = (label, key, cls = '') => `<tr class="${cls}"><td>${label}</td><td></td>${totals.map(t => `<td class="num ${key === 'endBalance' && t.endBalance < 0 ? 'neg-strong' : key === 'net' && t.net > 0 ? 'pos' : ''}">${key === 'net' && t.net > 0 ? '+' : ''}${money(t[key], { whole: true })}</td>`).join('')}
      <td class="num">${key === 'endBalance' ? '' : money(sum(key), { whole: true })}</td></tr>`;
    $('#pj-totals').innerHTML = line('Income', 'income', 'total') + line('Spending', 'spending') + line('Net', 'net') + line('<b>Cash at month end</b>', 'endBalance', 'total');
  }

  function edit(key, raw, input) {
    const [cat, month] = key.split('|');
    const row = base.rows.find(r => r.category === cat);
    const savedVal = !row ? null : month ? row.cells.find(c => c.month === month).override : row.defaultAmount;
    const val = raw === '' ? null : Number(raw);
    if (val === savedVal || (val === null && savedVal === undefined)) pending.delete(key); else pending.set(key, val);
    if (input) {
      // Re-show what the cell resolves to (e.g. clearing a month falls back to the plan) without re-rendering the grid.
      const rows = pjApply(base, pending);
      const r = rows.find(x => x.category === cat);
      if (month) {
        const { amount, basis } = pjResolve(r.cells.find(c => c.month === month), r.defaultAmount);
        input.value = basis === 'none' ? '' : amount;
      } else {
        // A new per-month amount shows in every month that follows the plan.
        $$(`[data-pjc="${CSS.escape(cat)}"]`).forEach(inp => { const c = r.cells.find(x => x.month === inp.dataset.m); const res = pjResolve(c, r.defaultAmount); if (res.basis === 'default' || res.basis === 'none') inp.value = res.basis === 'none' ? '' : res.amount; });
      }
      input.classList.toggle('b-edited', pending.has(key));
    }
    recompute();
  }

  function wire() {
    $$('[data-pjc]').forEach(i => { i.classList.toggle('b-edited', pending.has(`${i.dataset.pjc}|${i.dataset.m}`)); i.onchange = () => edit(`${i.dataset.pjc}|${i.dataset.m}`, i.value.trim(), i); });
    $$('[data-pjd]').forEach(i => { i.classList.toggle('b-edited', pending.has(`${i.dataset.pjd}|`)); i.onchange = () => edit(`${i.dataset.pjd}|`, i.value.trim(), i); });
    $('#pj-unb').onchange = e => { localStorage.pjUnbudgeted = e.target.checked ? '1' : '0'; recompute(); };
    if ($('#pj-add')) $('#pj-add').onclick = () => { const v = $('#pj-add-amt').value.trim(); if (v === '') return; pending.set(`${$('#pj-add-cat').value}|`, Number(v)); render(); };
  }

  async function save() {
    try {
      for (const [key, amount] of pending) {
        const [category, month] = key.split('|');
        await api('PUT', '/api/budgets', { category, month: month || null, amount });
      }
      toast(`Saved ${pending.size} change${pending.size === 1 ? '' : 's'} to your budget`);
      route();
    } catch (e) { fail(e); }
  }

  render();
};

// ---------- Income (10-month pay) ----------
VIEWS.income = async view => {
  const [d, src] = await Promise.all([api('GET', '/api/income'), api('GET', '/api/income/sources')]);
  const t = d.trailing12;
  const noPay = [...Array(12).keys()].map(i => i + 1).filter(m => !d.payMonths.includes(m)).map(m => MONTHS[m - 1]);
  view.innerHTML = `
    <h1>Income</h1>
    <p class="muted">Paychecks are expected in ${d.payMonths.map(m => MONTHS[m - 1]).join(', ')}. ${noPay.length ? `${noPay.join(' & ')} have no paycheck by design and are shown in gray, not as missing income.` : ''}
      Years run ${MONTHS[d.yearStartMonth - 1]}–${MONTHS[(d.yearStartMonth + 10) % 12]}. Change this in <a href="#settings">Settings</a>.</p>
    <div class="card table-scroll"><h2>By source</h2>
      ${src.sources.length ? `<table><tr><th>Source</th>${src.months.slice(-6).map(m => `<th class="num">${monthLabel(m)}</th>`).join('')}<th class="num">12-mo total</th><th class="num">Avg / mo</th><th>Next month</th></tr>
        ${src.sources.map(r => `<tr><td><b>${esc(r.name)}</b>${r.schedule ? `<div class="small muted">${FREQ_LABEL[r.schedule.frequency]} · ≈${money(r.schedule.amount, { whole: true })}</div>` : ''}</td>
          ${src.months.slice(-6).map(m => `<td class="num">${r.byMonth[m] ? money(r.byMonth[m], { whole: true }) : '<span class="muted">—</span>'}</td>`).join('')}
          <td class="num">${money(r.total, { whole: true })}</td><td class="num">${money(r.monthlyAverage, { whole: true })}</td>
          <td class="small">${r.schedule ? (r.nextMonth.paydays === 0 ? '<span class="tag warn">no payday</span>' : `${r.nextMonth.paydays} payday${r.nextMonth.paydays === 1 ? '' : 's'} ≈ ${money(r.nextMonth.expectedFromSchedule, { whole: true })}`) : (r.nextMonth.planned ? `planned ${money(r.nextMonth.planned, { whole: true })}` : '')}</td></tr>`).join('')}
        <tr class="total"><td>Total</td>${src.months.slice(-6).map(m => `<td class="num">${money(src.sources.reduce((t, r) => t + (r.byMonth[m] || 0), 0), { whole: true })}</td>`).join('')}
          <td class="num">${money(src.sources.reduce((t, r) => t + r.total, 0), { whole: true })}</td><td class="num">${money(src.sources.reduce((t, r) => t + r.monthlyAverage, 0), { whole: true })}</td><td></td></tr></table>`
        : '<p class="muted">No income yet. Each income category is a source; add schedules on the <a href="#cashflow">Cash &amp; bills</a> page.</p>'}
    </div>
    <div class="grid">
      <div class="card stat"><div class="label">Paychecks, last 12 months</div><div class="value">${money(t.paycheck, { whole: true })}</div></div>
      <div class="card stat"><div class="label">Averaged over 12 months</div><div class="value">${money(t.smoothedMonthlyPaycheck, { whole: true })}<span class="small muted"> /mo</span></div></div>
      <div class="card stat"><div class="label">Avg monthly spending</div><div class="value">${money(t.avgMonthlySpending, { whole: true })}</div></div>
      <div class="card stat"><div class="label">Summer cushion needed (${d.nonPayMonthCount} mo)</div><div class="value">${money(t.summerReserveNeeded, { whole: true })}</div>
        <div class="small muted">≈ ${money(t.setAsidePerPayMonth, { whole: true })} set aside each paycheck month</div></div>
    </div>
    ${d.years.map(y => `<div class="card">
      <div class="row" style="justify-content:space-between"><h2>${y.label} income year ${y.complete ? '' : '<span class="tag">in progress</span>'}</h2>
        <div class="small">Paychecks <b>${money(y.paycheckTotal, { whole: true })}</b>${!y.complete && y.projectedPaycheckTotal ? ` · projected year <b>${money(y.projectedPaycheckTotal, { whole: true })}</b>` : ''}
          ${y.smoothedMonthly !== null ? ` · averaged <b>${money(y.smoothedMonthly, { whole: true })}/mo</b>` : ''}
          ${y.bonusTotal ? ` · bank bonuses ${money(y.bonusTotal, { whole: true })}` : ''}${y.otherIncomeTotal ? ` · other ${money(y.otherIncomeTotal, { whole: true })}` : ''}</div></div>
      ${barChart(y.months.map(m => ({ label: MONTHS[+m.month.slice(5) - 1], value: m.paycheck,
        cls: m.future ? 'future' : m.payMonth ? '' : 'summer',
        tip: `${monthLabel(m.month)}: ${m.payMonth ? `paychecks ${money(m.paycheck)}` : 'no paycheck expected (summer)'}${m.future ? ' (upcoming)' : ''} · spent ${money(m.spending)}` })), { height: 180 })}
      <details><summary class="small">Table</summary><table><tr><th>Month</th><th class="num">Paychecks</th><th class="num">Bonuses</th><th class="num">Other income</th><th class="num">Spending</th><th class="num">Paychecks − spending</th></tr>
        ${y.months.filter(m => !m.future).map(m => `<tr><td>${monthLabel(m.month)}${m.payMonth ? '' : ' <span class="tag">no paycheck expected</span>'}</td>
          <td class="num">${money(m.paycheck)}</td><td class="num">${money(m.bonus)}</td><td class="num">${money(m.otherIncome)}</td><td class="num">${money(m.spending)}</td>
          <td class="num">${money(m.paycheck - m.spending)}</td></tr>`).join('')}</table></details>
    </div>`).join('')}
    <p class="muted small">“Paychecks” are income sources marked as Paycheck in <a href="#settings">Settings → Categories</a>. Bank bonuses belong in <b>Bank Bonus</b>, so they don't inflate salary.</p>`;
};

// ---------- Bonus tracker ----------
const STATUS_LABEL = { planned: 'Planned', opened: 'Opened', dd_switched: 'DD switched', requirements_met: 'Requirements met',
  bonus_posted: 'Bonus posted', closed: 'Closed', forfeited: 'Forfeited' };

VIEWS.bonuses = async view => {
  const [d, accounts] = await Promise.all([api('GET', '/api/bonuses'), api('GET', '/api/accounts')]);
  view.innerHTML = `
    <h1>Bank bonus tracker</h1>
    <div class="grid">
      <div class="card stat"><div class="label">Bonuses in progress</div><div class="value">${money(d.pendingTotal, { whole: true })}</div></div>
      ${Object.entries(d.postedByYear).sort().reverse().slice(0, 3).map(([y, v]) => `<div class="card stat"><div class="label">Posted in ${y} (usually 1099-INT income)</div><div class="value">${money(v, { whole: true })}</div></div>`).join('')}
    </div>
    <div class="card">
      <div class="row" style="justify-content:space-between"><h2>Bonuses</h2><button class="primary" id="bn-add">+ Add bonus</button></div>
      <p class="muted small">“Switch DD by” assumes a direct deposit change takes one pay cycle, and skips months with no paycheck (summer). Pay schedule is in <a href="#settings">Settings</a>.</p>
      <div class="table-scroll"><table><tr><th>Bank / owner</th><th class="num">Bonus</th><th>Requirement</th><th>Opened</th><th>Deadline</th><th>Switch DD by</th><th>Safe to close</th><th>Status</th><th>Next step</th><th></th></tr>
      ${d.bonuses.map(b => `<tr style="${['closed', 'forfeited'].includes(b.status) ? 'opacity:.6' : ''}">
        <td><b>${esc(b.bank)}</b><div class="small muted">${esc(b.owner || '')}${b.account_name ? ` · ${esc(b.account_name)}` : ''}</div></td>
        <td class="num">${money(b.bonus_amount, { whole: true })}</td>
        <td class="small">${b.dd_required_count ? `${b.dd_required_count}× DD` : ''}${b.dd_required_total ? ` totaling ${money(b.dd_required_total, { whole: true })}` : ''}${b.requirements ? `<div>${esc(b.requirements)}</div>` : ''}
          ${b.ddSeen ? `<div class="muted">Seen: ${b.ddSeen.count} paycheck deposit(s), ${money(b.ddSeen.total)}</div>` : ''}</td>
        <td class="nowrap">${esc(b.opened_date || '—')}</td><td class="nowrap">${esc(b.deadline_date || '—')}</td>
        <td><span class="nowrap">${esc(b.ddSwitchBy || '—')}</span>${b.qualifyingPaydays.length ? `<div class="small muted">counts: ${b.qualifyingPaydays.map(esc).join(', ')}</div>` : ''}</td>
        <td>${esc(b.safeCloseDate || (b.min_open_days ? `${b.min_open_days}d after open, once bonus posts` : '—'))}</td>
        <td><select data-st="${b.id}">${d.statuses.map(s => `<option value="${s}" ${s === b.status ? 'selected' : ''}>${STATUS_LABEL[s]}</option>`).join('')}</select></td>
        <td class="small">${esc(b.nextAction)}${b.warnings.map(w => `<div class="notice small">⚠ ${esc(w)}</div>`).join('')}</td>
        <td><button data-bedit="${b.id}">Edit</button></td></tr>`).join('') || '<tr><td colspan="10" class="muted">No bonuses tracked yet.</td></tr>'}</table></div>
    </div>`;
  $('#bn-add').onclick = () => bonusModal(null, accounts);
  $$('[data-bedit]').forEach(b => b.onclick = () => bonusModal(d.bonuses.find(x => x.id === +b.dataset.bedit), accounts));
  $$('[data-st]').forEach(s => s.onchange = async () => {
    const patch = { status: s.value };
    if (s.value === 'bonus_posted' && !d.bonuses.find(x => x.id === +s.dataset.st).bonus_posted_date) patch.bonus_posted_date = today();
    if (s.value === 'closed') patch.closed_date = today();
    try { await api('PUT', `/api/bonuses/${s.dataset.st}`, patch); route(); } catch (e) { fail(e); }
  });
};

function bonusModal(b, accounts) {
  const v = k => esc(b?.[k] ?? '');
  const body = openModal(`
    <h2>${b ? `Edit ${esc(b.bank)} bonus` : 'Add a bank bonus'}</h2>
    <div class="grid">
      <label><span>Bank</span><input id="bf-bank" value="${v('bank')}"></label>
      <label><span>Owner</span><input id="bf-owner" value="${v('owner')}" list="bf-owners"><datalist id="bf-owners"><option>me</option><option>wife</option><option>joint</option></datalist></label>
      <label><span>Bonus amount</span><input id="bf-bonus_amount" type="number" step="1" value="${v('bonus_amount')}"></label>
      <label><span>CSV account (optional, to count deposits)</span><select id="bf-account_id"><option value="">—</option>
        ${accounts.map(a => `<option value="${a.id}" ${b?.account_id === a.id ? 'selected' : ''}>${esc(a.institution_name)} · ${esc(a.name)}</option>`).join('')}</select></label>
      <label><span># of direct deposits required</span><input id="bf-dd_required_count" type="number" min="0" value="${v('dd_required_count')}"></label>
      <label><span>Total DD required ($)</span><input id="bf-dd_required_total" type="number" step="1" value="${v('dd_required_total')}"></label>
      <label><span>Opened</span><input id="bf-opened_date" type="date" value="${v('opened_date')}"></label>
      <label><span>Requirement deadline</span><input id="bf-deadline_date" type="date" value="${v('deadline_date')}"></label>
      <label><span>Keep open at least (days after opening)</span><input id="bf-min_open_days" type="number" min="0" value="${v('min_open_days')}" placeholder="e.g. 90 or 180"></label>
      <label><span>Bonus posted on</span><input id="bf-bonus_posted_date" type="date" value="${v('bonus_posted_date')}"></label>
      <label><span>Closed on</span><input id="bf-closed_date" type="date" value="${v('closed_date')}"></label>
      <label><span>Status</span><select id="bf-status">${Object.entries(STATUS_LABEL).map(([k, l]) => `<option value="${k}" ${(b?.status || 'planned') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <label><span>Other requirements (debit card swipes, min balance, etc.)</span><input id="bf-requirements" value="${v('requirements')}" style="width:100%"></label>
    <label><span>Notes</span><textarea id="bf-notes" rows="2" style="width:100%">${v('notes')}</textarea></label>
    <div class="row" style="justify-content:space-between;margin-top:12px">
      <div>${b ? '<button class="danger" id="bf-del">Delete</button>' : ''}</div>
      <div class="row"><button id="bf-cancel">Cancel</button><button class="primary" id="bf-save">Save</button></div></div>`);
  const fields = ['bank', 'owner', 'bonus_amount', 'account_id', 'dd_required_count', 'dd_required_total', 'opened_date', 'deadline_date',
    'min_open_days', 'bonus_posted_date', 'closed_date', 'status', 'requirements', 'notes'];
  $('#bf-cancel', body).onclick = closeModal;
  $('#bf-save', body).onclick = async () => {
    const data = Object.fromEntries(fields.map(f => [f, $(`#bf-${f}`, body).value]));
    try { b ? await api('PUT', `/api/bonuses/${b.id}`, data) : await api('POST', '/api/bonuses', data); closeModal(); route(); } catch (e) { fail(e); }
  };
  if (b) $('#bf-del', body).onclick = async () => { if (confirm('Delete this bonus?')) { await api('DELETE', `/api/bonuses/${b.id}`).catch(fail); closeModal(); route(); } };
}

// ---------- Rules ----------
VIEWS.rules = async view => {
  const rules = await api('GET', '/api/rules');
  view.innerHTML = `
    <h1>Categorization rules</h1>
    <div class="card">
      <p class="muted small">Rules are checked from top to bottom (higher priority first, then longer patterns). The first match wins. Transactions you categorized by hand (✎) are never changed by rules.
      If no rule matches, Plaid's category is used; CSV rows without a rule stay Uncategorized.</p>
      <div class="row"><input id="nr-pattern" placeholder="Description contains… e.g. SAFEWAY"><select id="nr-type"><option value="contains">contains</option><option value="regex">regex</option></select>
        <select id="nr-dir"><option value="">money in or out</option><option value="out">money out only</option><option value="in">money in only</option></select>
        <select id="nr-cat">${categoryOptions('')}</select><input id="nr-pri" type="number" value="0" style="width:70px" title="Priority"><button class="primary" id="nr-add">Add rule</button>
        <button id="nr-reapply">Re-apply all rules</button></div>
    </div>
    <div class="card"><table><tr><th>Pattern</th><th>Match</th><th>Applies to</th><th>Category</th><th class="num">Priority</th><th></th></tr>
      ${rules.map(r => `<tr><td><code>${esc(r.pattern)}</code></td><td>${esc(r.match_type)}</td><td class="small">${r.direction === 'in' ? 'money in' : r.direction === 'out' ? 'money out' : 'both'}</td>
        <td><select data-rcat="${r.id}">${categoryOptions(r.category)}</select></td>
        <td class="num"><input type="number" style="width:70px" data-rpri="${r.id}" value="${r.priority}"></td>
        <td><button class="danger" data-rdel="${r.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No rules yet. Create them here or when recategorizing a transaction.</td></tr>'}</table></div>`;
  $('#nr-add').onclick = async () => {
    try { const r = await api('POST', '/api/rules', { pattern: $('#nr-pattern').value, match_type: $('#nr-type').value, category: $('#nr-cat').value, priority: $('#nr-pri').value, direction: $('#nr-dir').value });
      toast(`Rule added; ${r.changed} transaction(s) recategorized`); route(); } catch (e) { fail(e); }
  };
  $('#nr-reapply').onclick = async () => { const r = await api('POST', '/api/rules/reapply').catch(fail); if (r) toast(`${r.changed} transaction(s) changed`); };
  $$('[data-rcat]').forEach(s => s.onchange = async () => { const r = await api('PUT', `/api/rules/${s.dataset.rcat}`, { category: s.value }).catch(fail); if (r) toast(`${r.changed} changed`); });
  $$('[data-rpri]').forEach(s => s.onchange = async () => { await api('PUT', `/api/rules/${s.dataset.rpri}`, { priority: +s.value }).catch(fail); route(); });
  $$('[data-rdel]').forEach(b => b.onclick = async () => { if (confirm('Delete rule?')) { await api('DELETE', `/api/rules/${b.dataset.rdel}`).catch(fail); route(); } });
};

// ---------- Settings ----------
VIEWS.settings = async view => {
  await loadStatus();
  const s = STATUS.settings, pm = s.pay_months.split(',').map(Number);
  const profiles = await api('GET', '/api/csv/profiles');
  view.innerHTML = `
    <h1>Settings</h1>
    <div class="card"><h2>Pay schedule</h2>
      <p class="muted small">Used by the Income page and to compute “switch DD by” dates in the bonus tracker.</p>
      <div>Months with a paycheck:</div>
      <div class="row">${MONTHS.map((m, i) => `<label class="row"><input type="checkbox" data-pm="${i + 1}" ${pm.includes(i + 1) ? 'checked' : ''}>${m}</label>`).join('')}</div>
      <div class="grid">
        <label><span>Pay frequency</span><select id="st-freq">${['monthly', 'semimonthly', 'biweekly'].map(f => `<option ${s.pay_frequency === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
        <label><span>Payday (monthly: day e.g. 31 = last day · semimonthly: "15,31" · biweekly: a past payday YYYY-MM-DD)</span><input id="st-payday" value="${esc(s.pay_day)}"></label>
        <label><span>Income year starts in</span><select id="st-ystart">${MONTHS.map((m, i) => `<option value="${i + 1}" ${+s.income_year_start_month === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
      </div>
      <button class="primary" id="st-save-pay">Save pay schedule</button>
    </div>
    <div class="card"><h2>Plaid slots</h2>
      <p>Environment: <b>${esc(STATUS.env)}</b> · ${STATUS.slots.used} of ${STATUS.slots.limit} used (${STATUS.slots.createdByApp} created by this app).</p>
      <label><span>Production Items you created outside this app (e.g. testing in Plaid Quickstart with production keys). They count against the cap too.</span>
        <input id="st-elsewhere" type="number" min="0" value="${esc(s.slots_used_elsewhere)}" style="width:90px"></label>
      <button id="st-save-slots">Save</button>
      <p class="muted small">Plaid doesn't offer an API to read your Trial usage, so check Dashboard → Usage if you're unsure and adjust this number.</p>
    </div>
    <div class="card"><h2>Categories</h2>
      <p class="small muted">Spending categories are what you budget. Each income category is one income source, tracked separately. Transfers (card payments, moving money between your accounts) are never counted as spending or income.
      Archive a category to hide it from pickers without losing its history.</p>
      <div class="row"><input id="nc-name" placeholder="New category"><select id="nc-kind"><option value="expense">Spending</option><option value="income">Income source</option><option value="transfer">Transfer (not counted)</option></select><button id="nc-add">Add</button></div>
      <div class="table-scroll"><table><tr><th>Category</th><th>Kind</th><th>Role</th><th class="num">Transactions</th><th></th></tr>
      ${CATEGORIES.map(c => `<tr style="${c.archived ? 'opacity:.55' : ''}"><td>${esc(c.name)}${c.archived ? ' <span class="tag">archived</span>' : ''}</td>
        <td><select data-ckind="${esc(c.name)}">${[['expense', 'Spending'], ['income', 'Income source'], ['transfer', 'Transfer']].map(([k, l]) => `<option value="${k}" ${c.kind === k ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
        <td>${c.kind === 'transfer' ? '<span class="muted">not counted</span>' : `<select data-crole="${esc(c.name)}"><option value="">—</option>${(c.kind === 'income' ? [['paycheck', 'Paycheck'], ['reimbursement', 'Reimbursement']] : c.kind === 'expense' ? [['reimbursable', 'Reimbursable spending']] : [])
          .map(([k, l]) => `<option value="${k}" ${c.role === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`}</td>
        <td class="num">${c.tx_count}</td>
        <td><div class="row" style="flex-wrap:nowrap"><button data-cren="${esc(c.name)}">Rename</button><button data-carch="${esc(c.name)}" data-v="${c.archived ? 0 : 1}">${c.archived ? 'Restore' : 'Archive'}</button></div></td></tr>`).join('')}
      </table></div>
      <p class="small muted">Roles: <b>Paycheck</b> sources feed the Income page and the bonus tracker's direct-deposit count. <b>Reimbursable spending</b> and <b>Reimbursement</b> are compared to show what you're still owed.</p>
    </div>
    <div class="card"><h2>Saved CSV mappings</h2>
      ${profiles.length ? `<table>${profiles.map(p => `<tr><td>${esc(p.bank_key)}</td><td class="small muted">${esc(p.updated_at)}</td><td><button data-pdel="${esc(p.bank_key)}">Forget</button></td></tr>`).join('')}</table>` : '<p class="muted">None yet.</p>'}
    </div>
    <div class="card"><h2>Data</h2>
      <p class="small muted">A backup is written to data/backups/ at startup and daily (14 kept).</p>
      <div class="row"><button id="st-backup">Back up now</button><a class="btn" href="/api/export/transactions.csv">Export transactions (CSV)</a></div>
    </div>`;
  $('#st-save-pay').onclick = async () => {
    const months = $$('[data-pm]').filter(c => c.checked).map(c => c.dataset.pm).join(',');
    try { await api('PUT', '/api/settings', { pay_months: months, pay_frequency: $('#st-freq').value, pay_day: $('#st-payday').value.trim(), income_year_start_month: $('#st-ystart').value }); toast('Saved'); } catch (e) { fail(e); }
  };
  $('#st-save-slots').onclick = async () => { await api('PUT', '/api/settings', { slots_used_elsewhere: $('#st-elsewhere').value }).catch(fail); toast('Saved'); route(); };
  $('#nc-add').onclick = async () => { try { await api('POST', '/api/categories', { name: $('#nc-name').value, kind: $('#nc-kind').value }); await loadStatus(); route(); } catch (e) { fail(e); } };
  const catPut = async (name, body) => { try { await api('PUT', `/api/categories/${encodeURIComponent(name)}`, body); await loadStatus(); route(); } catch (e) { fail(e); } };
  $$('[data-ckind]').forEach(x => x.onchange = () => catPut(x.dataset.ckind, { kind: x.value }));
  $$('[data-crole]').forEach(x => x.onchange = () => catPut(x.dataset.crole, { role: x.value }));
  $$('[data-carch]').forEach(x => x.onclick = () => catPut(x.dataset.carch, { archived: x.dataset.v === '1' }));
  $$('[data-cren]').forEach(x => x.onclick = () => { const n = prompt(`Rename "${x.dataset.cren}" to:`, x.dataset.cren); if (n && n.trim() && n.trim() !== x.dataset.cren) catPut(x.dataset.cren, { newName: n.trim() }); });
  $$('[data-pdel]').forEach(b => b.onclick = async () => { await api('DELETE', `/api/csv/profiles/${encodeURIComponent(b.dataset.pdel)}`).catch(fail); route(); });
  $('#st-backup').onclick = async () => { const r = await api('POST', '/api/backup').catch(fail); if (r) toast(`Backup written: ${r.file}`); };
};

loadStatus().then(route).catch(e => { $('#view').innerHTML = `<div class="notice bad">Can't reach the local server: ${esc(e.message)}</div>`; });
