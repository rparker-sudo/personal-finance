'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { openDb, setSetting } = require('../src/db');
const { PlaidService } = require('../src/plaidService');
const { createApp } = require('../src/app');
const csv = require('../src/csv');
const { expectedPaydays } = require('../src/paySchedule');
const { bonusInsights } = require('../src/reports');

// ---- A fake Plaid API that behaves like Sandbox for the endpoints the app uses ----
function fakePlaid() {
  const calls = [];
  let itemSeq = 0;
  const pages = {}; // access_token -> list of sync pages
  const accounts = {
    a1: { account_id: 'a1', name: 'Checking', mask: '1111', type: 'depository', subtype: 'checking', balances: { current: 1200, available: 1100 } },
    a2: { account_id: 'a2', name: 'Visa', mask: '2222', type: 'credit', subtype: 'credit card', balances: { current: 300, available: 4700 } },
  };
  const api = {
    calls, pages,
    async linkTokenCreate(req) { calls.push(['linkTokenCreate', req]); return { data: { link_token: 'link-sandbox-123' } }; },
    async itemPublicTokenExchange(req) { calls.push(['exchange', req]); itemSeq++; return { data: { access_token: `access-${itemSeq}`, item_id: `item-${itemSeq}` } }; },
    async accountsGet(req) { calls.push(['accountsGet', req]); return { data: { accounts: Object.values(accounts) } }; },
    async transactionsSync(req) {
      calls.push(['transactionsSync', req]);
      const list = pages[req.access_token] || [];
      const idx = req.cursor ? +req.cursor : 0;
      const page = list[idx] || { added: [], modified: [], removed: [] };
      return { data: { ...page, accounts: Object.values(accounts), next_cursor: String(Math.min(idx + 1, Math.max(list.length, 1))), has_more: idx + 1 < list.length } };
    },
    async itemRemove(req) { calls.push(['itemRemove', req]); return { data: {} }; },
  };
  return api;
}
const ptx = (id, account, date, amount, name, extra = {}) => ({ transaction_id: id, account_id: account, date, amount, name, pending: false, ...extra });

async function startServer(t, { limit = 10 } = {}) {
  const db = openDb(':memory:');
  const config = { plaidEnv: 'sandbox', plaidConfigured: true, itemLimit: limit, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'budget-')) };
  const client = fakePlaid();
  const plaid = new PlaidService(db, config, client);
  const app = createApp({ db, config, plaid });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, url, body, headers = { 'X-Budget-App': '1' }) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { db, client, call, base };
}
const META = { institution: { institution_id: 'ins_1', name: 'Chase' }, accounts: [{ mask: '1111' }, { mask: '2222' }] };

test('link, sync, slot counter, duplicate guard', async t => {
  const { client, call, db } = await startServer(t);
  client.pages['access-1'] = [{ added: [ptx('t1', 'a1', '2026-11-03', 54.12, 'SAFEWAY #123'), ptx('t2', 'a1', '2026-11-15', -3000, 'DISTRICT PAYROLL')] }];

  let r = await call('POST', '/api/plaid/link-token', {});
  assert.equal(r.status, 200);
  assert.deepEqual(client.calls[0][1].products, ['transactions'], 'only the transactions product is requested');

  r = await call('POST', '/api/plaid/exchange', { publicToken: 'public-1', metadata: META });
  assert.equal(r.status, 200);
  assert.equal(r.body.duplicate, false);
  assert.equal(r.body.sync.added, 2);

  const txs = (await call('GET', '/api/transactions')).body;
  assert.equal(txs.find(x => x.plaid_transaction_id === 't1').amount, -54.12, 'Plaid outflow stored as negative');
  assert.equal(txs.find(x => x.plaid_transaction_id === 't2').amount, 3000);

  // Pre-Link name check finds it
  r = await call('POST', '/api/plaid/precheck', { institutionName: 'chase' });
  assert.equal(r.body.matches.length, 1);

  // Same login linked again: not exchanged, but the slot is counted as burned
  const exchangesBefore = client.calls.filter(c => c[0] === 'exchange').length;
  r = await call('POST', '/api/plaid/exchange', { publicToken: 'public-2', metadata: META });
  assert.equal(r.body.duplicate, true);
  assert.equal(client.calls.filter(c => c[0] === 'exchange').length, exchangesBefore, 'duplicate token was not exchanged');

  // A different login at the same bank (different masks) is allowed
  r = await call('POST', '/api/plaid/exchange', { publicToken: 'public-3', metadata: { institution: META.institution, accounts: [{ mask: '9999' }] } });
  assert.equal(r.body.duplicate, false);

  let st = (await call('GET', '/api/status')).body.slots;
  assert.equal(st.used, 3);

  // Disconnecting does not give a slot back
  await call('POST', `/api/plaid/items/${r.body.itemId}/remove`);
  st = (await call('GET', '/api/status')).body.slots;
  assert.equal(st.used, 3);
  assert.ok(db.prepare("SELECT 1 FROM items WHERE status = 'removed' AND access_token IS NULL").get());

  // Never calls billed endpoints
  assert.ok(!client.calls.some(c => /balance|refresh/i.test(c[0])));
});

test('link token refused when slots are exhausted (counting slots used elsewhere)', async t => {
  const { call, db } = await startServer(t, { limit: 2 });
  setSetting(db, 'slots_used_elsewhere', 1);
  let r = await call('POST', '/api/plaid/exchange', { publicToken: 'p', metadata: META });
  assert.equal(r.status, 200);
  r = await call('POST', '/api/plaid/link-token', {});
  assert.equal(r.status, 409);
  assert.match(r.body.error, /slots are used/);
  // Update mode (re-login) still works — it doesn't create an Item
  r = await call('POST', '/api/plaid/link-token', { itemId: 1 });
  assert.equal(r.status, 200);
});

test('security: rejects foreign Host and state changes without the custom header', async t => {
  const { call, base } = await startServer(t);
  const r = await call('POST', '/api/rules', { pattern: 'x', category: 'Dining' }, {});
  assert.equal(r.status, 403);
  // DNS-rebinding style request: right IP, foreign Host header
  const status = await new Promise((resolve, reject) => {
    const u = new URL(base);
    require('http').get({ host: '127.0.0.1', port: u.port, path: '/api/status', headers: { Host: 'evil.example.com' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('CSV import: mapping, re-import dedupe, same-day identical rows, remembered per bank', async t => {
  const { call } = await startServer(t);
  const acct = (await call('POST', '/api/accounts', { name: 'Perks Checking', institution_name: 'Huntington', is_churn: true })).body.id;
  const file = 'Account summary,,,\nExported,12/08/2026,,\nDate,Description,Amount,Balance\n' +
    '11/01/2026,COFFEE SHOP,-5.00,995.00\n11/01/2026,COFFEE SHOP,-5.00,990.00\n11/20/2026,"PAYROLL, DISTRICT",1500.00,2490.00\n';
  const prev = (await call('POST', '/api/csv/preview', { accountId: acct, text: file })).body;
  assert.equal(prev.headerRow, 2, 'skips the summary lines on top');
  assert.equal(prev.mapping.amount, 2);
  let r = await call('POST', '/api/csv/import', { accountId: acct, text: file, mapping: prev.mapping });
  assert.equal(r.body.added, 3, 'two identical coffees on the same day are both kept');
  r = await call('POST', '/api/csv/import', { accountId: acct, text: file, mapping: prev.mapping });
  assert.equal(r.body.added, 0);
  assert.equal(r.body.alreadyImported, 3);
  const accts = (await call('GET', '/api/accounts')).body;
  assert.equal(accts.find(a => a.id === acct).current_balance, 2490);

  // Second account at the same bank reuses the saved mapping
  const acct2 = (await call('POST', '/api/accounts', { name: 'Wife checking', institution_name: 'huntington ' })).body.id;
  const prev2 = (await call('POST', '/api/csv/preview', { accountId: acct2, text: file })).body;
  assert.equal(prev2.savedFrom, 'bank');
});

test('Plaid <-> CSV cross-source dedupe both directions', async t => {
  const { client, call } = await startServer(t);
  client.pages['access-1'] = [{ added: [ptx('p1', 'a1', '2026-10-05', 42.5, 'TARGET')] }];
  await call('POST', '/api/plaid/exchange', { publicToken: 'x', metadata: META });
  const checking = (await call('GET', '/api/accounts')).body.find(a => a.plaid_account_id === 'a1').id;

  // CSV of older history overlapping Plaid: TARGET posted a day apart in the bank export
  const file = 'Date,Description,Amount\n2026-10-06,TARGET 00012,-42.50\n2026-09-01,OLD STUFF,-10\n';
  const m = (await call('POST', '/api/csv/preview', { accountId: checking, text: file })).body.mapping;
  const r = await call('POST', '/api/csv/import', { accountId: checking, text: file, mapping: m });
  assert.equal(r.body.matchedPlaid, 1);
  assert.equal(r.body.added, 1);
  let visible = (await call('GET', `/api/transactions?accountId=${checking}`)).body;
  assert.equal(visible.length, 2, 'TARGET counted once');

  // Other direction: a CSV row exists first, then Plaid brings the same transaction
  const file2 = 'Date,Description,Amount\n2026-11-02,AMAZON MKTPLACE,-19.99\n';
  await call('POST', '/api/csv/import', { accountId: checking, text: file2, mapping: m });
  client.pages['access-1'].push({ added: [ptx('p2', 'a1', '2026-11-01', 19.99, 'Amazon')] });
  await call('POST', '/api/plaid/items/1/sync');
  visible = (await call('GET', `/api/transactions?accountId=${checking}`)).body;
  assert.equal(visible.filter(x => Math.abs(x.amount + 19.99) < 0.001).length, 1);
  assert.equal(visible.find(x => Math.abs(x.amount + 19.99) < 0.001).source, 'plaid');

  // Plaid removes p2 -> the CSV row reappears
  client.pages['access-1'].push({ removed: [{ transaction_id: 'p2' }] });
  await call('POST', '/api/plaid/items/1/sync');
  visible = (await call('GET', `/api/transactions?accountId=${checking}`)).body;
  assert.equal(visible.find(x => Math.abs(x.amount + 19.99) < 0.001).source, 'csv');
});

test('rules, manual recategorize lock, budgets', async t => {
  const { call } = await startServer(t);
  const acct = (await call('POST', '/api/accounts', { name: 'C', institution_name: 'Ally' })).body.id;
  const file = 'Date,Description,Amount\n2026-12-01,SAFEWAY 1234,-80\n2026-12-02,SAFEWAY 99,-20\n2026-12-03,MYSTERY,-5\n';
  const m = (await call('POST', '/api/csv/preview', { accountId: acct, text: file })).body.mapping;
  await call('POST', '/api/csv/import', { accountId: acct, text: file, mapping: m });
  let r = await call('POST', '/api/rules', { pattern: 'safeway', category: 'Groceries' });
  assert.equal(r.body.changed, 2);
  const txs = (await call('GET', '/api/transactions?month=2026-12')).body;
  const mystery = txs.find(x => x.description === 'MYSTERY');
  await call('PUT', `/api/transactions/${mystery.id}`, { category: 'Dining' });
  await call('POST', '/api/rules', { pattern: 'myst', category: 'Shopping' });
  const after = (await call('GET', '/api/transactions?month=2026-12')).body.find(x => x.id === mystery.id);
  assert.equal(after.category, 'Dining', 'manual category is not overwritten by rules');

  await call('PUT', '/api/budgets', { category: 'Groceries', amount: 90 });
  await call('PUT', '/api/budgets', { category: 'Groceries', month: '2026-12', amount: 150 });
  const b = (await call('GET', '/api/budgets?month=2026-12')).body;
  const g = b.rows.find(x => x.category === 'Groceries');
  assert.equal(g.budget, 150);
  assert.equal(g.spent, 100);
  assert.equal((await call('GET', '/api/budgets?month=2027-01')).body.rows.find(x => x.category === 'Groceries').budget, 90);
});

test('CSV helpers', () => {
  assert.equal(csv.parseAmount('$1,234.56'), 1234.56);
  assert.equal(csv.parseAmount('(12.34)'), -12.34);
  assert.equal(csv.parseAmount('12.34 DR'), -12.34);
  assert.equal(csv.parseAmount('-$5.00'), -5);
  assert.equal(csv.parseAmount(''), null);
  assert.equal(csv.parseDate('12/08/26'), '2026-12-08');
  assert.equal(csv.parseDate('08/12/2026', 'DMY'), '2026-12-08');
  assert.equal(csv.parseDate('Dec 8, 2026'), '2026-12-08');
  assert.equal(csv.parseDate('2026-02-30'), null);
  const m = csv.suggestMapping(['Posting Date', 'Description', 'Debit', 'Credit', 'Balance']);
  assert.equal(m.amountMode, 'split');
  const out = csv.rowsToTransactions('Posting Date,Description,Debit,Credit\n12/01/2026,Fee,5.00,\n12/02/2026,Deposit,,100\n', m, 1);
  assert.deepEqual(out.transactions.map(x => x.amount), [-5, 100]);
});

test('10-month pay schedule: summer skipped, DD switch-by accounts for one cycle lag', () => {
  const settings = { pay_months: '1,2,3,4,5,6,9,10,11,12', pay_frequency: 'monthly', pay_day: '31' };
  assert.deepEqual(expectedPaydays(settings, '2027-05-01', '2027-10-31'), ['2027-05-31', '2027-06-30', '2027-09-30', '2027-10-31']);

  const db = openDb(':memory:');
  // Need 2 DDs by Oct 15: qualifying paydays must be Jun 30 & Sep 30 (Jul/Aug have none); May 31 is the lag payday.
  const ins = bonusInsights(db, { status: 'opened', dd_required_count: 2, deadline_date: '2027-10-15', opened_date: '2027-05-01' }, settings, '2027-05-01');
  assert.equal(ins.ddSwitchBy, '2027-05-30');
  assert.deepEqual(ins.qualifyingPaydays, ['2027-06-30', '2027-09-30']);
  // Opened mid-June with a Sept 15 deadline: no paydays in Jul/Aug, so it's impossible: warn.
  const ins2 = bonusInsights(db, { status: 'opened', dd_required_count: 1, deadline_date: '2027-09-15', opened_date: '2027-06-15' }, settings, '2027-06-15');
  assert.equal(ins2.ddSwitchBy, null);
  assert.match(ins2.warnings[0], /Only 1 expected paycheck/);
  // Safe-to-close: later of bonus posting and min-open period
  const ins3 = bonusInsights(db, { status: 'bonus_posted', opened_date: '2027-01-01', min_open_days: 180, bonus_posted_date: '2027-04-01' }, settings, '2027-04-02');
  assert.equal(ins3.safeCloseDate, '2027-06-30');
  assert.match(ins3.nextAction, /Keep open until 2027-06-30/);

  const bi = expectedPaydays({ ...settings, pay_frequency: 'biweekly', pay_day: '2027-01-08' }, '2027-06-20', '2027-09-20');
  assert.ok(bi.every(d => !['07', '08'].includes(d.slice(5, 7))));
  assert.equal(bi[0], '2027-06-25');
});

test('income report treats summer as no-paycheck months and averages over 12', async t => {
  const { call } = await startServer(t);
  const acct = (await call('POST', '/api/accounts', { name: 'Main', institution_name: 'Credit Union' })).body.id;
  let rows = 'Date,Description,Amount\n';
  for (const ym of ['2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06']) rows += `${ym}-28,DISTRICT PAYROLL,6000\n${ym}-10,RENT,-2000\n`;
  rows += '2026-07-10,RENT,-2000\n2026-08-10,RENT,-2000\n';
  const m = (await call('POST', '/api/csv/preview', { accountId: acct, text: rows })).body.mapping;
  await call('POST', '/api/csv/import', { accountId: acct, text: rows, mapping: m });
  await call('POST', '/api/rules', { pattern: 'district payroll', category: 'Paycheck' });
  await call('POST', '/api/rules', { pattern: 'rent', category: 'Housing' });
  const inc = (await call('GET', '/api/income')).body;
  const y = inc.years.find(x => x.from === '2025-07');
  assert.equal(y.complete, true);
  assert.equal(y.paycheckTotal, 60000);
  assert.equal(y.smoothedMonthly, 5000);
  assert.equal(y.months.find(x => x.month === '2025-07').payMonth, false);
  assert.equal(inc.nonPayMonthCount, 2);
});
