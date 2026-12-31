'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const cf = require('../src/cashflow');
const funds = require('../src/funds');
const { insights } = require('../src/insights');
const { budgetReport } = require('../src/reports');
const { goalList } = require('../src/goals');

const get = (db, today) => funds.listFunds(db, { today })[0];
const tx = (db, account, date, amount, description, category) => Number(db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, category)
  VALUES (?, 'csv', ?, ?, ?, ?)`).run(account, date, amount, description, category).lastInsertRowid);

// $600/month from Jun 15 (vault: $0) for $3,600 due Dec 10 and Apr 10.
function setup({ opening = 0, monthly = 600, savingsIsCash = null } = {}) {
  const db = openDb(':memory:');
  const acct = (name, type, bal, extra = {}) => Number(db.prepare(`INSERT INTO accounts (source, name, institution_name, type, current_balance, statement_close_day, payment_due_day, counts_as_cash)
    VALUES ('csv', ?, 'Bank', ?, ?, ?, ?, ?)`).run(name, type, bal, extra.close ?? null, extra.due ?? null, extra.cash ?? null).lastInsertRowid);
  const chk = acct('Checking', 'depository', 5000), sav = acct('Savings', 'depository', 20000, { cash: savingsIsCash });
  const card = acct('Visa', 'credit', 0, { close: 20, due: 15 }), card2 = acct('New card', 'credit', 0, { close: 20, due: 15 });
  db.prepare(`INSERT INTO categories (name, kind) VALUES ('Property Tax', 'expense')`).run();
  const bill = Number(db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, active_months, category, pay_method, account_id)
    VALUES ('out', 'County tax', 3600, 'monthly', '2026-12-10', '4,12', 'Property Tax', 'card', ?)`).run(card).lastInsertRowid);
  const id = Number(db.prepare(`INSERT INTO funds (name, category, account_id, monthly_amount) VALUES ('Property Tax', 'Property Tax', ?, ?)`).run(sav, monthly).lastInsertRowid);
  db.prepare(`INSERT INTO fund_entries (fund_id, date, kind, amount) VALUES (?, '2026-06-15', 'opening', ?)`).run(id, opening);
  return { db, chk, sav, card, card2, id, bill };
}

test('full cycle: save monthly, charge the card, move the vault money', () => {
  const { db, chk, sav, card, id } = setup();
  let f = get(db, '2026-12-02');
  assert.deepEqual([f.vault, f.available, f.toMove, f.nextBill.date, f.nextBill.covered], [3600, 3600, 0, '2026-12-10', 3600], 'six deposits, Jul to Dec');
  assert.equal(get(db, '2026-12-02').vault, 3600, 'reading again posts nothing twice');

  const before = cf.projection(db, { today: '2026-12-02' }).cash.afterCards;
  tx(db, card, '2026-12-03', -3600, 'OC TAX COLLECTOR', 'Property Tax');
  db.prepare('UPDATE accounts SET current_balance = 3600 WHERE id = ?').run(card);
  f = get(db, '2026-12-04');
  assert.deepEqual([f.vault, f.available, f.toMove], [3600, 0, 3600]);
  assert.equal(f.nextBill.date, '2027-04-10', 'December is paid');
  const p = cf.projection(db, { days: 60, today: '2026-12-04' });
  assert.equal(p.cash.afterCards, before, 'the charge is covered, so cash after cards does not drop');
  assert.ok(p.lowest.balance >= 5000 - 1200, 'only monthly deposits lower checking');
  assert.match(insights(db, { today: '2026-12-04' }).map(i => i.title).join('|'), /Move \$3,600 out of your Property Tax vault/);

  // The transfer to checking shows up and is matched on its own.
  tx(db, sav, '2026-12-05', -3600, 'TRANSFER TO CHECKING', 'Transfer');
  tx(db, chk, '2026-12-05', 3600, 'TRANSFER FROM SAVINGS', 'Transfer');
  f = get(db, '2026-12-06');
  assert.deepEqual([f.vault, f.available, f.toMove], [0, 0, 0]);
  funds.release(db, id, undefined, '2026-12-06');
  assert.equal(get(db, '2026-12-06').vault, 0, 'nothing left to release');
});

test('marking it moved by hand, then the transfer posts: counted once', () => {
  const { db, sav, card, id } = setup();
  tx(db, card, '2026-12-03', -3600, 'OC TAX', 'Property Tax');
  get(db, '2026-12-04');
  funds.release(db, id, undefined, '2026-12-04');
  tx(db, sav, '2026-12-03', -3600, 'TRANSFER', 'Transfer');
  assert.deepEqual([get(db, '2026-12-06').vault, get(db, '2026-12-06').available], [0, 0]);
});

test('budget: the deposit is the monthly cost, and the bill month is not over', () => {
  const { db, card } = setup();
  tx(db, card, '2026-12-03', -3600, 'OC TAX', 'Property Tax');
  const today = '2026-12-31';
  const row = m => budgetReport(db, m, { today }).rows.find(r => r.category === 'Property Tax');
  assert.deepEqual([row('2026-11').budget, row('2026-11').fund.counted, row('2026-11').fund.balance], [600, 600, 3000]);
  const dec = budgetReport(db, '2026-12', { today });
  assert.deepEqual([row('2026-12').spent, row('2026-12').fund.counted, row('2026-12').remaining], [3600, 600, 0]);
  assert.equal(dec.totalSpent, 600);
  assert.ok(!insights(db, { today }).some(i => /over budget|well under/.test(i.title)));
  assert.equal(row('2026-05'), undefined, 'before the fund existed: no plan, no spending');
});

test('underfunded: warns with an amount that works; the uncovered part counts once', () => {
  const { db, card } = setup({ monthly: 500 });
  let f = get(db, '2026-10-05');
  assert.equal(f.available, 2000);
  assert.deepEqual([f.shortfall.date, f.shortfall.amount], ['2026-12-10', 600]);
  assert.equal(f.topUp, 2200, 'enough for April too: 7200 - 2000 - 6 × 500');
  assert.equal(f.suggestedMonthly, 867, 'April needs more than December: (7200 - 2000) / 6 deposits');
  db.prepare('UPDATE funds SET monthly_amount = 867').run();
  assert.equal(get(db, '2026-10-05').shortfall, null);
  db.prepare('UPDATE funds SET monthly_amount = 500').run();
  tx(db, card, '2026-12-03', -3600, 'OC TAX', 'Property Tax');
  const today = '2027-02-15', counted = ['07', '08', '09', '10', '11', '12'].map(m => budgetReport(db, `2026-${m}`, { today }).totalSpent)
    .concat(['01', '02'].map(m => budgetReport(db, `2027-${m}`, { today }).totalSpent));
  assert.deepEqual(counted, [500, 500, 500, 500, 500, 1100, 0, 400], 'the next deposits pay back the shortfall');
  assert.equal(counted.reduce((a, b) => a + b), 3600 + get(db, today).available);
});

test('correcting the vault; paid straight from savings; skipped deposits', () => {
  const { db, sav, card, id } = setup();
  get(db, '2026-12-04');
  funds.setVaultBalance(db, id, 3650, '2026-12-04'); // interest
  assert.equal(get(db, '2026-12-04').available, 3650);
  tx(db, card, '2026-12-04', -3600, 'OC TAX', 'Property Tax');
  funds.setVaultBalance(db, id, 50, '2026-12-05');
  assert.deepEqual([get(db, '2026-12-05').vault, get(db, '2026-12-05').available, get(db, '2026-12-05').toMove], [50, 50, 0], 'a drop is the release, not a loss');
  tx(db, sav, '2026-12-06', -20, 'TAX FEE', 'Property Tax');
  assert.deepEqual([get(db, '2026-12-07').vault, get(db, '2026-12-07').toMove], [30, 0]);
  db.prepare(`UPDATE fund_entries SET amount = 0 WHERE month = '2026-11'`).run();
  assert.equal(get(db, '2026-12-08').available, -570, 'a skipped month stays skipped');
});

test('savings that counts as spending cash: the vault is carved out', () => {
  const { db, card } = setup({ savingsIsCash: 1 });
  let p = cf.projection(db, { today: '2026-12-02' });
  assert.equal(p.cash.total, 25000 - 3600);
  tx(db, card, '2026-12-03', -3600, 'OC TAX', 'Property Tax');
  db.prepare('UPDATE accounts SET current_balance = 3600 WHERE id = ?').run(card);
  assert.equal(cf.projection(db, { today: '2026-12-04' }).cash.afterCards, p.cash.afterCards);
});

test('projection: an upcoming card bill lands on the card due date, with its fund cover', () => {
  const { db } = setup();
  const p = cf.projection(db, { days: 60, today: '2026-12-02' }); // Dec 10 bill, Dec 20 close, due Jan 15
  const on = p.events.filter(e => e.date === '2027-01-15').map(e => [e.kind, e.amount]);
  assert.deepEqual(on, [['fund', 3600], ['card', -3600]], 'even with no other charges on the card');
});

test('an infrequent bill is matched when paid early or on another card', () => {
  const { db, card2, bill } = setup();
  tx(db, card2, '2026-11-02', -3600, 'OC TAX', 'Property Tax');
  const item = db.prepare('SELECT * FROM recurring WHERE id = ?').get(bill);
  assert.equal(cf.scheduleWithStatus(db, item, '2026-12-01', '2026-12-31', '2026-11-05')[0].status, 'paid');
  db.prepare('UPDATE transactions SET amount = -40').run();
  assert.equal(cf.scheduleWithStatus(db, item, '2026-12-01', '2026-12-31', '2026-11-05')[0].status, 'upcoming', 'a small early charge is not the bill');
  db.prepare('UPDATE transactions SET amount = -3600').run();
  assert.equal(cf.scheduleWithStatus(db, { ...item, active_months: null }, '2026-12-01', '2026-12-31', '2026-11-05')[0].status, 'upcoming', 'monthly bills keep the strict match');
});

test('a payment filed under another category is pointed out', () => {
  const { db, card } = setup();
  db.prepare(`UPDATE recurring SET match_pattern = 'oc tax'`).run();
  tx(db, card, '2026-12-03', -3600, 'OC TAX', 'Taxes');
  assert.equal(get(db, '2026-12-04').misfiled.category, 'Taxes');
});

test('works with flex budgets, goals, splits and excluded transactions', () => {
  const { db, sav, card } = setup();
  db.prepare(`INSERT INTO goals (kind, name, account_id) VALUES ('save', 'Trip', ?)`).run(sav);
  db.prepare(`INSERT INTO goal_contributions (goal_id, date, amount) VALUES (1, '2026-10-01', 1000)`).run();
  assert.equal(goalList(db, '2026-12-02').accounts[0].allocated, 4600, 'the vault and the goal share the savings account');
  const id = tx(db, card, '2026-12-03', -3700, 'OC TAX', 'Uncategorized');
  db.prepare('UPDATE transactions SET is_split = 1 WHERE id = ?').run(id);
  for (const [amount, cat] of [[-3600, 'Property Tax'], [-100, 'Fees']]) db.prepare('UPDATE transactions SET split_parent_id = ? WHERE id = ?').run(id, tx(db, card, '2026-12-03', amount, 'OC TAX', cat));
  assert.equal(get(db, '2026-12-04').toMove, 3600, 'only the split part in the category');
  const b = budgetReport(db, '2026-12', { today: '2026-12-04' });
  assert.deepEqual([b.buckets.nonmonthly.budget, b.buckets.nonmonthly.spent, b.buckets.nonmonthly.remaining], [600, 3600, 0]);
  assert.equal(b.totalSpent, 700);
  db.prepare(`UPDATE transactions SET excluded = 1 WHERE category = 'Property Tax'`).run();
  assert.equal(get(db, '2026-12-04').available, 3600);
});

// The vault is an account of its own. Its balance is what the listed transactions add up to.
function tracked(moves, balance) {
  const s = setup();
  s.db.prepare(`UPDATE funds SET track_account = 1`).run();
  for (const [date, amount, cat = 'Transfer'] of moves) tx(s.db, s.sav, date, amount, 'VAULT', cat);
  s.db.prepare('UPDATE accounts SET current_balance = ? WHERE id = ?').run(balance ?? moves.reduce((t, m) => t + m[1], 0), s.sav);
  return s;
}
const MONTHLY = ['07', '08', '09', '10', '11', '12'].map(m => [`2026-${m}-02`, 600]);

test('own account: real balance, deposits and interest; transfer out settles the bill', () => {
  const { db, sav, card } = tracked([...MONTHLY, ['2026-11-30', 5, 'Interest']]);
  let f = get(db, '2026-12-03');
  assert.deepEqual([f.vault, f.available, f.lastDeposit.status, f.lastDeposit.on], [3605, 3605, 'received', '2026-12-02']);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM fund_entries WHERE kind != 'opening'`).get().n, 0, 'nothing is assumed');
  tx(db, card, '2026-12-05', -3600, 'OC TAX', 'Property Tax');
  f = get(db, '2026-12-06');
  assert.deepEqual([f.vault, f.available, f.toMove], [3605, 5, 3600]);
  tx(db, sav, '2026-12-08', -3600, 'TO CHECKING', 'Transfer');
  db.prepare('UPDATE accounts SET current_balance = 5 WHERE id = ?').run(sav);
  f = get(db, '2026-12-09');
  assert.deepEqual([f.vault, f.available, f.toMove, f.activity[0].type], [5, 5, 0, 'moved']);
  const row = m => budgetReport(db, m, { today: '2026-12-31' }).rows.find(r => r.category === 'Property Tax').fund;
  assert.deepEqual([row('2026-11').setAside, row('2026-11').balance, row('2026-12').counted, row('2026-12').balance], [600, 3005, 600, 5]);
});

test('own account: money moved before the charge posts, and money taken out for something else', () => {
  let { db, card } = tracked([...MONTHLY, ['2026-12-03', -3600]]);
  tx(db, card, '2026-12-06', -3600, 'OC TAX', 'Property Tax');
  assert.deepEqual([get(db, '2026-12-07').available, get(db, '2026-12-07').toMove], [0, 0]);
  ({ db, card } = tracked([...MONTHLY, ['2026-09-10', -500]]));
  tx(db, card, '2026-12-06', -3600, 'OC TAX', 'Property Tax');
  assert.deepEqual([get(db, '2026-12-07').available, get(db, '2026-12-07').toMove], [-500, 3100]);
  assert.equal(budgetReport(db, '2026-09', { today: '2026-12-07' }).rows.find(r => r.category === 'Property Tax').fund.setAside, 100);
});

test('own account: a missing deposit is reported, a late or early one is not', () => {
  const { db, sav } = tracked(MONTHLY.slice(0, 5));
  const said = day => insights(db, { today: day }).some(i => /No Property Tax deposit seen/.test(i.title));
  assert.equal(get(db, '2026-12-05').lastDeposit.status, 'waiting');
  assert.equal(get(db, '2026-12-05').shortfall.date, '2027-04-10', 'December is fine: a deposit on its way still counts in the plan');
  assert.ok(!said('2026-12-05') && said('2026-12-09'));
  assert.equal(get(db, '2026-12-09').shortfall.amount, 600);
  db.prepare(`UPDATE accounts SET balance_updated_at = '2026-12-03 08:00:00' WHERE id = ?`).run(sav);
  assert.ok(!said('2026-12-09'), 'not until the account has been synced');
  tx(db, sav, '2026-11-29', 600, 'EARLY', 'Transfer');
  db.prepare('UPDATE accounts SET current_balance = 3600 WHERE id = ?').run(sav);
  assert.equal(get(db, '2026-12-09').lastDeposit.on, '2026-11-29');
  assert.ok(!get(db, '2026-11-30').deposits.includes('2026-12-01'), 'an early deposit is not expected again');
});

test('own account: turning it off keeps the numbers', () => {
  const { db, card, id } = tracked([...MONTHLY.slice(0, 5), ['2026-12-02', 700], ['2026-11-30', 5, 'Interest'], ['2026-12-06', -1000]]);
  tx(db, card, '2026-12-05', -3600, 'OC TAX', 'Property Tax');
  const pick = f => [f.vault, f.available, f.toMove], before = pick(get(db, '2026-12-08'));
  assert.deepEqual(before, [2705, 105, 2600]);
  funds.stopTracking(db, id, '2026-12-08');
  assert.deepEqual(pick(get(db, '2026-12-08')), before);
  assert.equal(get(db, '2027-01-02').available, 705, 'then back to the schedule');
});

test('API: an account can follow only one fund', async t => {
  const { db, sav, id } = setup();
  const server = createApp({ db, config: { plaidEnv: 'sandbox' }, plaid: {} }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(r => server.once('listening', r));
  const call = async (method, url, body) => (await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json', 'X-Budget-App': '1' }, body: JSON.stringify(body) })).status;
  assert.equal(await call('PUT', `/api/funds/${id}`, { track_account: true }), 200);
  assert.equal(await call('POST', '/api/funds', { name: 'Car', monthly_amount: 5, account_id: sav }), 400);
  assert.equal(await call('POST', `/api/funds/${id}/balance`, { amount: 5 }), 400);
  assert.equal(await call('PUT', `/api/funds/${id}`, { account_id: '' }), 400);
  assert.equal(await call('DELETE', `/api/accounts/${sav}`), 200);
  const f = funds.listFunds(db)[0];
  assert.deepEqual([f.tracked, f.vault], [false, 20000], 'deleting the account keeps the balance');
});

test('API: create, validate, edit, rename category, delete account and fund', async t => {
  const { db, sav } = setup();
  db.prepare('DELETE FROM funds').run();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM fund_entries').get().n, 0, 'history goes with the fund');
  const server = createApp({ db, config: { plaidEnv: 'sandbox' }, plaid: {} }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(r => server.once('listening', r));
  const call = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json', 'X-Budget-App': '1' }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const base = { name: 'Insurance', category: 'Home Insurance', monthly_amount: '100', account_id: sav, opening_amount: '250' };
  const { data: { id } } = await call('POST', '/api/funds', base);
  assert.equal(db.prepare(`SELECT kind FROM categories WHERE name = 'Home Insurance'`).get().kind, 'expense');
  assert.equal((await call('POST', '/api/funds', base)).status, 400, 'one fund per category');
  assert.equal((await call('POST', '/api/funds', { ...base, category: 'Transfer' })).status, 400);
  assert.equal((await call('POST', '/api/funds', { ...base, category: 'X', monthly_amount: '-5' })).status, 400);
  assert.equal((await call('POST', '/api/funds', { ...base, category: 'X', opening_date: '2999-01-01' })).status, 400);
  assert.equal(db.prepare(`SELECT 1 FROM categories WHERE name = 'X'`).get(), undefined);
  await call('PUT', `/api/funds/${id}`, { monthly_amount: 150 });
  await call('POST', `/api/funds/${id}/balance`, { amount: 300 });
  await call('PUT', '/api/categories/Home%20Insurance', { newName: 'House Insurance' });
  assert.equal((await call('DELETE', `/api/accounts/${sav}`)).status, 200);
  const [f] = (await call('GET', '/api/funds')).data;
  assert.deepEqual([f.category, f.monthly_amount, f.vault, f.account_id], ['House Insurance', 150, 300, null]);
  assert.equal((await call('GET', '/api/budgets')).status, 200);
  assert.equal((await call('GET', '/api/insights')).status, 200);
  await call('DELETE', `/api/funds/${id}`);
  assert.deepEqual((await call('GET', '/api/funds')).data, []);
});
