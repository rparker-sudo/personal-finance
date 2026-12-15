'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { yearProjection, summarize } = require('../src/projection');

function acct(db, o) {
  return Number(db.prepare(`INSERT INTO accounts (source, name, institution_name, type, current_balance) VALUES ('csv', @name, 'Bank', @type, @bal)`).run(o).lastInsertRowid);
}
const tx = (db, a, date, amount, category) => db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, category)
  VALUES (?, 'csv', ?, ?, 'x', ?)`).run(a, date, amount, category);
const r = n => Math.round(n * 100) / 100;
const budget = (db, category, month, amount) => db.prepare('INSERT INTO budgets (category, month, amount) VALUES (?, ?, ?)').run(category, month, amount);

test('12-month projection: schedule, overrides, defaults, rest of current month, cash after cards', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', bal: 10000 });
  acct(db, { name: 'Visa', type: 'credit', bal: 1500 });
  // Teacher paycheck: last day of the month, no July/August, $5,000.
  db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, active_months, category)
    VALUES ('in', 'Salary', 5000, 'monthly', '2026-11-30', '1,2,3,4,5,6,9,10,11,12', 'Paycheck')`).run();
  budget(db, 'Paycheck', null, 4200);       // ignored where the schedule applies
  budget(db, 'Groceries', null, 800);
  budget(db, 'Housing', null, 2000);
  budget(db, 'Travel', '2027-07', 3000);   // one-off
  budget(db, 'Groceries', '2027-02', 600); // override
  tx(db, chk, '2026-12-05', -300, 'Groceries');
  tx(db, chk, '2026-12-01', -2000, 'Housing');
  tx(db, chk, '2026-11-10', -90, 'Dining'); // no budget → unbudgeted average

  const p = yearProjection(db, { today: '2026-12-15' });
  assert.equal(p.months.length, 12);
  assert.deepEqual([p.months[0], p.months[11]], ['2026-12', '2027-11']);
  assert.deepEqual(p.start, { cash: 10000, cardsOwed: 1500, balance: 8500 });

  const pay = p.rows.find(r => r.category === 'Paycheck');
  assert.equal(pay.cells.find(c => c.month === '2027-07').schedule, 0, 'no July paycheck');
  assert.equal(pay.cells.find(c => c.month === '2027-01').schedule, 5000);
  assert.ok(p.rows.find(r => r.category === 'Travel'), 'a one-month budget is in the plan');
  assert.equal(p.unbudgeted.monthlyAverage, 30);

  const t = p.totals;
  // December: rest of month only. Groceries 800 − 300 spent, housing already paid; paycheck Dec 31 not received yet.
  assert.deepEqual(t[0], { month: '2026-12', income: 5000, spending: 500, net: 4500, endBalance: 13000 });
  assert.equal(t[2].spending, 2600, 'February groceries override');
  assert.equal(t.find(x => x.month === '2027-07').income, 0);
  assert.equal(t.find(x => x.month === '2027-07').spending, 5800, 'travel one-off');
  assert.equal(p.endBalance, t[11].endBalance);

  // Including unbudgeted spending lowers every month by its average (minus what's spent this month).
  const withUnb = summarize({ months: p.months, rows: p.rows, start: 8500, includeUnbudgeted: 30, unbudgetedSpentThisMonth: 0 });
  assert.equal(withUnb.totals[11].endBalance, r(p.endBalance - 360));
});

test('projection API responds', async () => {
  const { createApp } = require('../src/app');
  const db = openDb(':memory:');
  const app = createApp({ db, config: { plaidEnv: 'sandbox', plaidConfigured: false, dataDir: '/tmp' }, plaid: {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(res => server.once('listening', res));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projection`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.months.length, 12);
    assert.equal(body.totals.length, 12);
  } finally { server.close(); }
});
