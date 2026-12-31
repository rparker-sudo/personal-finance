'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const { applyPlaidChanges, importCsvTransactions } = require('../src/ledger');
const { budgetReport } = require('../src/reports');
const { reapplyRules } = require('../src/categorize');
const analytics = require('../src/analytics');
const { goalList, payoff } = require('../src/goals');

const near = (a, b, m) => assert.ok(Math.abs(a - b) < 0.005, `${m || ''} expected ${b}, got ${a}`);

function setup() {
  const db = openDb(':memory:');
  const acct = (name, type, bal, extra = {}) => Number(db.prepare(`INSERT INTO accounts (source, name, institution_name, type, current_balance, hidden) VALUES (?, ?, 'Bank', ?, ?, ?)`)
    .run(extra.source || 'csv', name, type, bal, extra.hidden || 0).lastInsertRowid);
  const tx = (account, date, amount, category = 'Uncategorized', description = 'X') => Number(db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, category)
    VALUES (?, 'csv', ?, ?, ?, ?)`).run(account, date, amount, description, category).lastInsertRowid);
  const get = id => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
  return { db, acct, tx, get };
}
async function serve(t, db) {
  const app = createApp({ db, config: { plaidEnv: 'sandbox', itemLimit: 10, dataDir: os.tmpdir() }, plaid: {} });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  return async (method, url, body) => {
    const res = await fetch(`http://localhost:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json', 'X-Budget-App': '1' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
}
const ptx = (id, date, amount, extra = {}) => ({ transaction_id: id, account_id: 'p', date, amount, name: 'TARGET', pending: false, ...extra });

test('splits: parts replace the original in every total and must add up', async t => {
  const { db, acct, tx } = setup();
  const call = await serve(t, db);
  const a = acct('Checking', 'depository', 1000), id = tx(a, '2026-11-05', -100.1, 'Shopping', 'TARGET');
  let r = await call('PUT', `/api/transactions/${id}/split`, { parts: [{ amount: -60, category: 'Groceries' }, { amount: -40, category: 'Gifts & Donations' }] });
  assert.equal(r.status, 400); assert.match(r.body.error, /off by \$0\.10/);
  r = await call('PUT', `/api/transactions/${id}/split`, { parts: [{ amount: -60, category: 'Groceries' }, { amount: -40.1, category: 'Gifts & Donations' }] });
  assert.equal(r.status, 200);
  const b = budgetReport(db, '2026-11');
  near(b.totalSpent, 100.1); assert.equal(b.rows.find(x => x.category === 'Shopping'), undefined);
  const list = (await call('GET', '/api/transactions?month=2026-11')).body;
  assert.equal(list.length, 2);
  assert.equal((await call('GET', '/api/accounts')).body[0].tx_count, 1, 'still one bank transaction');
  const detail = (await call('GET', `/api/transactions/${list[0].id}`)).body;
  assert.equal(detail.original.id, id); assert.equal(detail.parts.length, 2);
  await call('DELETE', `/api/transactions/${id}/split`);
  assert.deepEqual((await call('GET', '/api/transactions?month=2026-11')).body.map(x => x.id), [id]);
});

test('splits survive bank updates, posting and CSV replacement; a changed amount undoes them', async t => {
  const { db, acct } = setup();
  const call = await serve(t, db);
  const a = acct('Visa', 'credit', 100, { source: 'plaid' }), map = { p: a };
  const live = () => db.prepare('SELECT * FROM transactions WHERE duplicate_of IS NULL AND is_split = 0 ORDER BY amount').all();
  const split = id => call('PUT', `/api/transactions/${id}/split`, { parts: [{ amount: -30, category: 'Groceries' }, { amount: -20, category: 'Gas' }] });
  applyPlaidChanges(db, map, { added: [ptx('pend', '2026-11-05', 50, { pending: true })] });
  const pend = live()[0].id;
  await split(pend);
  const tag = (await call('POST', '/api/tags', { name: 'Trip' })).body.id;
  await call('PUT', `/api/transactions/${pend}`, { tagIds: [tag], notes: 'hello' });
  // It posts: new id, the pending one goes away.
  applyPlaidChanges(db, map, { added: [ptx('post', '2026-11-07', 50, { pending_transaction_id: 'pend' })], removed: ['pend'] });
  assert.deepEqual(live().map(x => [x.amount, x.category, x.date, x.pending]), [[-30, 'Groceries', '2026-11-07', 0], [-20, 'Gas', '2026-11-07', 0]]);
  const post = db.prepare("SELECT * FROM transactions WHERE plaid_transaction_id = 'post'").get();
  assert.equal(post.notes, 'hello');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transaction_tags WHERE transaction_id = ?').get(post.id).n, 1);
  // Date fix keeps the split, a new amount undoes it.
  applyPlaidChanges(db, map, { modified: [ptx('post', '2026-11-08', 50)] });
  assert.equal(live().length, 2); assert.equal(live()[0].date, '2026-11-08');
  applyPlaidChanges(db, map, { modified: [ptx('post', '2026-11-08', 55)] });
  assert.deepEqual(live().map(x => x.amount), [-55]);
  // Removing the original removes its parts.
  applyPlaidChanges(db, map, { modified: [ptx('post', '2026-11-08', 50)] });
  await split(post.id);
  applyPlaidChanges(db, map, { removed: ['post'] });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions').get().n, 0);
  // A split CSV row handed over to Plaid's copy.
  importCsvTransactions(db, a, [{ import_hash: 'h', date: '2026-11-10', amount: -50, description: 'TARGET' }]);
  await split(live()[0].id);
  applyPlaidChanges(db, map, { added: [ptx('p2', '2026-11-11', 50)] });
  assert.deepEqual(live().map(x => x.amount), [-30, -20]);
  assert.ok(db.prepare("SELECT duplicate_of FROM transactions WHERE import_hash = 'h'").get().duplicate_of);
  reapplyRules(db);
  assert.deepEqual(live().map(x => x.category), ['Groceries', 'Gas']);
});

test('review queue, tags, bulk edit, exclude and filters', async t => {
  const { db, acct, tx } = setup();
  const call = await serve(t, db);
  const a = acct('Checking', 'depository', 0);
  const ids = [tx(a, '2026-11-01', -10, 'Dining'), tx(a, '2026-11-02', -20, 'Dining'), tx(a, '2026-11-03', 500, 'Paycheck')];
  assert.equal((await call('GET', '/api/transactions/review-count')).body.count, 3);
  const tag = (await call('POST', '/api/tags', { name: 'Trip' })).body.id;
  assert.equal((await call('POST', '/api/tags', { name: 'trip' })).status, 400);
  await call('POST', '/api/transactions/bulk', { ids: ids.slice(0, 2), category: 'Travel', addTag: tag });
  assert.equal((await call('GET', '/api/transactions/review-count')).body.count, 1);
  assert.equal((await call('GET', `/api/transactions?tagId=${tag}`)).body.length, 2);
  assert.equal((await call('GET', '/api/transactions?group=Fun%20%26%20shopping')).body.length, 2);
  assert.equal((await call('GET', '/api/transactions?direction=in')).body.length, 1);
  assert.equal((await call('GET', '/api/transactions?min=15&max=25')).body.length, 1);
  assert.equal((await call('GET', '/api/transactions?from=2026-11-02&to=2026-11-02')).body.length, 1);
  await call('PUT', `/api/transactions/${ids[1]}`, { excluded: true });
  near(budgetReport(db, '2026-11').totalSpent, 10);
  assert.equal((await call('GET', '/api/transactions?month=2026-11')).body.length, 3, 'excluded ones are still listed');
  assert.equal((await call('POST', '/api/transactions/bulk', { ids, category: 'Nope' })).status, 400);
});

test('rollover carries unspent and overspent budget from the month it starts', () => {
  const { db, acct, tx } = setup();
  const a = acct('Checking', 'depository', 0);
  db.prepare("INSERT INTO budgets (category, month, amount) VALUES ('Travel', NULL, 100), ('Travel', '2026-10', 150)").run();
  db.prepare("UPDATE categories SET rollover_from = '2026-09' WHERE name = 'Travel'").run();
  tx(a, '2026-08-10', -999, 'Travel'); // before the start: ignored
  tx(a, '2026-09-10', -40, 'Travel'); tx(a, '2026-11-02', -300, 'Travel');
  const row = m => budgetReport(db, m).rows.find(r => r.category === 'Travel');
  assert.equal(row('2026-09').rollover, 0);
  assert.equal(row('2026-10').rollover, 60);
  assert.deepEqual([row('2026-11').rollover, row('2026-11').available, row('2026-11').remaining], [210, 310, 10]);
  assert.equal(row('2026-12').rollover, 10);
  assert.equal(budgetReport(db, '2026-11').buckets.nonmonthly.remaining, 10);
});

test('flex number, budget suggestions and category settings', async t => {
  const { db, acct, tx } = setup();
  const call = await serve(t, db);
  const a = acct('Checking', 'depository', 0), ym = new Date().toISOString().slice(0, 7);
  const prev = require('../src/reports').monthAdd(ym, -1);
  tx(a, `${prev}-05`, -203, 'Groceries');
  const s = (await call('GET', '/api/budgets/suggestions')).body;
  assert.deepEqual([s.months, s.rows[0].category, s.rows[0].amount], [1, 'Groceries', 205]);
  await call('PUT', '/api/budgets', { category: 'Groceries', amount: 200 });
  assert.equal((await call('GET', '/api/budgets/suggestions')).body.rows.length, 0);
  assert.equal(budgetReport(db, ym).buckets.flex.budget, 200);
  await call('PUT', '/api/settings', { flex_budget: 800 });
  assert.equal(budgetReport(db, ym).buckets.flex.budget, 800);
  await call('PUT', '/api/categories/Groceries', { bucket: 'fixed', group: 'My group', rollover: true });
  const c = (await call('GET', '/api/categories')).body.find(x => x.name === 'Groceries');
  assert.deepEqual([c.group, c.bucket, c.rollover_from], ['My group', 'fixed', ym]);
  assert.ok((await call('GET', '/api/groups')).body.includes('My group'));
});

test('cash flow, reports and spending pace', () => {
  const { db, acct, tx } = setup();
  const a = acct('Checking', 'depository', 0);
  tx(a, '2026-10-01', 1000, 'Paycheck'); tx(a, '2026-10-03', -400, 'Groceries', 'Aldi'); tx(a, '2026-10-04', 50, 'Groceries', 'Aldi');
  tx(a, '2026-11-01', 1000, 'Paycheck'); tx(a, '2026-11-02', -100, 'Dining', 'Cafe'); tx(a, '2026-11-02', -900, 'Transfer');
  const f = analytics.cashFlow(db, { today: '2026-11-15' });
  assert.equal(f.length, 12);
  assert.deepEqual([f[10].income, f[10].expense, f[10].net, f[10].rate], [1000, 350, 650, 0.65]);
  const q = analytics.cashFlow(db, { interval: 'quarter', today: '2026-11-15' }).pop();
  assert.deepEqual([q.key, q.income, q.expense], ['2026 Q4', 2000, 450]);
  const r = analytics.report(db, { by: 'group', from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual([r.total, r.rows[0].name, r.previous.from, r.previous.to, r.previous.total], [100, 'Food', '2026-10-01', '2026-10-31', 350]);
  assert.equal(analytics.report(db, { by: 'merchant', from: '2026-10-01', to: '2026-11-30' }).rows[0].name, 'Aldi');
  const p = analytics.spendingPace(db, '2026-11-15');
  assert.deepEqual([p.spent, p.lastMonthSameDay, p.current.length, p.previous.length], [100, 350, 15, 31]);
});

test('net worth history undoes transactions and trusts saved balances', () => {
  const { db, acct, tx, get } = setup();
  const chk = acct('Checking', 'depository', 1000), visa = acct('Visa', 'credit', 200);
  acct('Hidden', 'depository', 5000, { hidden: 1 });
  tx(chk, '2026-11-10', 300, 'Paycheck'); tx(visa, '2026-11-12', -50, 'Dining');
  const n = analytics.netWorth(db, { today: '2026-11-15' });
  const at = d => n.series.find(s => s.date === d);
  assert.deepEqual([n.net, at('2026-11-12').net, at('2026-11-11').net], [800, 800, 850]);
  assert.equal(at('2026-11-10').net, 850);
  db.prepare("INSERT INTO balance_snapshots VALUES (?, '2026-11-11', 900)").run(chk);
  assert.equal(analytics.netWorth(db, { today: '2026-11-15' }).series.find(s => s.date === '2026-11-11').assets, 900);
  assert.equal(analytics.netWorth(db, { today: '2026-11-15', from: '2026-11-14' }).series.length, 2);
  assert.ok(get(1));
});

test('goals: status, over-allocation and payoff', async t => {
  const { db, acct } = setup();
  const call = await serve(t, db);
  const sav = acct('Savings', 'depository', 500), visa = acct('Visa', 'credit', 1000);
  const g = (await call('POST', '/api/goals', { kind: 'save', name: 'Trip', target_amount: 1200, target_date: '2027-06-30', monthly: 100, account_id: sav })).body.id;
  await call('POST', `/api/goals/${g}/contributions`, { amount: 600, date: '2026-12-01' });
  const one = () => goalList(db, '2027-01-10');
  let r = one();
  assert.deepEqual([r.goals[0].saved, r.goals[0].neededPerMonth, r.goals[0].status, r.goals[0].doneBy], [600, 100, 'on_track', '2027-06']);
  assert.equal(r.accounts[0].available, -100);
  await call('PUT', `/api/goals/${g}`, { monthly: 50 });
  assert.equal(one().goals[0].status, 'at_risk');
  assert.equal((await call('POST', '/api/goals', { kind: 'paydown', name: 'Bad', account_id: sav })).status, 400);
  assert.equal((await call('POST', '/api/goals', { kind: 'save', name: 'Bad' })).status, 400);
  const p = (await call('POST', '/api/goals', { kind: 'paydown', name: 'Visa', account_id: visa, apr: 0, monthly: 300, min_payment: 100 })).body.id;
  db.prepare('UPDATE accounts SET current_balance = 700 WHERE id = ?').run(visa);
  const d = one().goals.find(x => x.id === p);
  assert.deepEqual([d.paid, d.progress, d.months, d.doneBy], [300, 0.3, 3, '2027-04']);
  assert.equal(payoff(1000, 24, 20).months, null, 'payment never covers interest');
  near(payoff(1000, 12, 1010).interest, 10);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(sav);
  assert.equal(one().goals.find(x => x.id === g).account_id, null);
});

test('a database from before the redesign upgrades in place', t => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'budget-')), 'old.db');
  let db = openDb(file);
  db.exec(`DROP TRIGGER trg_split_amount; DROP TRIGGER trg_split_dup; DROP TRIGGER trg_split_sync; DROP INDEX idx_tx_split_parent;
    DROP TABLE transaction_tags; DROP TABLE tags; DROP TABLE goal_contributions; DROP TABLE goals; DROP TABLE balance_snapshots;`);
  for (const c of ['split_parent_id', 'is_split', 'excluded', 'reviewed']) db.exec(`ALTER TABLE transactions DROP COLUMN ${c}`);
  for (const c of ['grp', 'bucket', 'rollover_from']) db.exec(`ALTER TABLE categories DROP COLUMN ${c}`);
  db.exec(`INSERT INTO accounts (source, name, type, current_balance) VALUES ('csv', 'A', 'depository', 5);
    INSERT INTO transactions (account_id, source, date, amount, description, category) VALUES (1, 'csv', '2026-01-01', -5, 'x', 'Dining')`);
  db.close();
  db = openDb(file); db.close(); db = openDb(file); // twice: upgrading is repeatable
  const row = db.prepare('SELECT * FROM transactions').get();
  assert.deepEqual([row.amount, row.category, row.reviewed, row.is_split], [-5, 'Dining', 1, 0]);
  db.close();
  const raw = new Database(file, { readonly: true });
  assert.equal(raw.pragma('integrity_check')[0].integrity_check, 'ok'); raw.close();
});

test('transaction totals follow the filters and skip hidden duplicates', async t => {
  const { db, acct, tx } = setup();
  const call = await serve(t, db), a = acct('Checking', 'depository', 1000);
  tx(a, '2026-11-05', -40, 'Dining'); const dup = tx(a, '2026-11-05', -40, 'Dining'); tx(a, '2026-11-06', 100, 'Paycheck'); tx(a, '2026-10-06', -7, 'Dining');
  db.prepare('UPDATE transactions SET duplicate_of = 1 WHERE id = ?').run(dup);
  assert.deepEqual((await call('GET', '/api/transactions/summary?month=2026-11&showDuplicates=1')).body, { count: 3, inflow: 100, outflow: 40 });
  assert.deepEqual((await call('GET', '/api/transactions/summary?category=Dining')).body, { count: 2, inflow: 0, outflow: 47 });
});

test('an untouched copy is saved once before an old database is upgraded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-upgrade-')), file = path.join(dir, 'budget-sandbox.db');
  const old = new Database(file);
  old.exec("CREATE TABLE transactions (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO transactions (note) VALUES ('mine')");
  old.close();
  try { openDb(file).close(); } catch { /* this toy table can't be upgraded; the copy must exist anyway */ }
  const copy = new Database(path.join(dir, 'backups', 'before-redesign-budget-sandbox.db'), { readonly: true });
  assert.deepEqual(copy.prepare('SELECT * FROM transactions').all(), [{ id: 1, note: 'mine' }]);
  copy.close();
  const fresh = path.join(dir, 'fresh', 'budget-sandbox.db');
  openDb(fresh).close();
  assert.equal(fs.existsSync(path.join(dir, 'fresh', 'backups')), false);
});
