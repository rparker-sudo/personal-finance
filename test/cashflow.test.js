'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const cf = require('../src/cashflow');
const { applySetup } = require('../src/setup');
const { insights } = require('../src/insights');
const { budgetReport } = require('../src/reports');
const { categorize, loadContext } = require('../src/categorize');

function acct(db, o) {
  return Number(db.prepare(`INSERT INTO accounts (source, name, institution_name, type, subtype, current_balance, statement_close_day, payment_due_day, is_churn)
    VALUES ('csv', @name, @inst, @type, @subtype, @bal, @close, @due, @churn)`).run({ inst: 'Bank', subtype: null, close: null, due: null, churn: 0, ...o }).lastInsertRowid);
}
function tx(db, account_id, date, amount, description, category = 'Uncategorized') {
  return Number(db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, category) VALUES (?, 'csv', ?, ?, ?, ?)`)
    .run(account_id, date, amount, description, category).lastInsertRowid);
}

test('schedules: monthly end-of-month, biweekly, 10-month pay, yearly', () => {
  assert.deepEqual(cf.occurrences({ frequency: 'monthly', anchor_date: '2026-01-31' }, '2027-02-01', '2027-04-30'), ['2027-02-28', '2027-03-31', '2027-04-30']);
  const biw = cf.occurrences({ frequency: 'biweekly', anchor_date: '2026-12-02' }, '2026-12-01', '2026-12-31');
  assert.deepEqual(biw, ['2026-12-02', '2026-12-16', '2026-12-30'], 'three-payday month');
  const teacher = cf.occurrences({ frequency: 'monthly', anchor_date: '2026-11-30', active_months: '1,2,3,4,5,6,9,10,11,12' }, '2027-05-01', '2027-10-31');
  assert.deepEqual(teacher, ['2027-05-31', '2027-06-30', '2027-09-30', '2027-10-31']);
  assert.deepEqual(cf.occurrences({ frequency: 'yearly', anchor_date: '2025-11-26' }, '2026-01-01', '2027-12-31'), ['2026-11-26', '2027-11-26']);
  assert.deepEqual(cf.occurrences({ frequency: 'irregular', anchor_date: '2026-01-01' }, '2026-01-01', '2026-12-31'), []);
});

test('bill status: matched payment = paid, missing = late, used once', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', bal: 5000 });
  tx(db, chk, '2026-11-02', -5835.73, 'MORTGAGE PMT LOANCARE');
  const bill = { direction: 'out', frequency: 'monthly', anchor_date: '2026-10-01', amount: 5835.73, match_pattern: 'loancare', account_id: chk };
  const s = cf.scheduleWithStatus(db, bill, '2026-11-01', '2027-01-31', '2026-12-08');
  assert.equal(s[0].status, 'paid');
  assert.equal(s[1].status, 'late', 'Dec 1 not seen yet, within the window');
  assert.equal(s[2].status, 'upcoming');
});

test('credit card: statement estimate, amount due, open statement', () => {
  const db = openDb(':memory:');
  // Card closes on the 10th, due on the 5th of the next month. Today Dec 8.
  const card = acct(db, { name: 'Visa', type: 'credit', bal: 1500, close: 10, due: 5 });
  // Statement closed Nov 10 → due Dec 5 (already passed) — so the open cycle is Nov 10 → Dec 10, due Jan 5.
  tx(db, card, '2026-11-20', -400, 'TARGET');
  tx(db, card, '2026-12-03', 900, 'PAYMENT THANK YOU', 'Credit Card Payment');
  tx(db, card, '2026-12-06', -100, 'COSTCO');
  const c = cf.cardStatus(db, db.prepare('SELECT * FROM accounts WHERE id = ?').get(card), '2026-12-08');
  // stmt balance at Nov 10 = 1500 + (-400 + 900 - 100) = 1900; paid since = 900 → due 1000 on Dec 5? Dec 5 < today, so
  // the statement being paid is the one closing Nov 10 only if its due date >= today; it isn't, so stmtClose = Nov 10 → due Dec 5?
  assert.equal(c.statementCloseDate, '2026-11-10');
  assert.equal(c.nextDueDate, '2026-12-05');
  assert.equal(c.statementBalance, 1900);
  assert.equal(c.amountDue, 1000);
  assert.equal(c.chargesSinceClose, 500);

  // Same card on Dec 12: Dec 10 statement closed, due Jan 5.
  const c2 = cf.cardStatus(db, db.prepare('SELECT * FROM accounts WHERE id = ?').get(card), '2026-12-12');
  assert.equal(c2.statementCloseDate, '2026-12-10');
  assert.equal(c2.nextDueDate, '2027-01-05');
  assert.equal(c2.statementBalance, 1500);
  assert.equal(c2.amountDue, 1500);
});

test('projection: cash after cards, bills, card payments and income on their dates', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', subtype: 'checking', bal: 3000 });
  acct(db, { name: 'Savings', type: 'depository', subtype: 'savings', bal: 20000 });
  acct(db, { name: 'Churn', type: 'depository', subtype: 'checking', bal: 500, churn: 1 });
  const card = acct(db, { name: 'Amex', type: 'credit', bal: 800, close: 1, due: 26 });
  db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, pay_method, account_id, match_pattern) VALUES ('out', 'Electric', 200, 'monthly', '2026-11-15', 'cash', ?, 'sce')`).run(chk);
  db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, category, active_months) VALUES ('in', 'Teacher pay', 6000, 'monthly', '2026-11-30', 'Paycheck', '1,2,3,4,5,6,9,10,11,12')`).run();
  const p = cf.projection(db, { days: 30, today: '2026-12-08' });
  assert.equal(p.cash.total, 3000, 'savings and churn accounts are not spending cash');
  assert.equal(p.cash.cardsOwed, 800);
  assert.equal(p.cash.afterCards, 2200);
  const labels = p.events.map(e => `${e.date} ${e.label} ${e.amount}`);
  assert.ok(labels.includes('2026-12-15 Electric -200'));
  assert.ok(labels.some(l => l.startsWith('2026-12-26 Bank Amex payment') && l.endsWith('-800')));
  assert.ok(labels.includes('2026-12-31 Teacher pay 6000'));
  assert.equal(p.lowest.balance, 2000);
  assert.equal(p.safeToSpendBeforeNextIncome, 2000);
});

test('setup file: your categories, budgets, income schedules, rules, Plaid mapping', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', bal: 1000 });
  tx(db, chk, '2026-12-01', -12.99, 'SPOTIFY USA');
  const r = applySetup(db, {
    expenseCategories: [{ name: 'Groceries (Costco)', budget: 1000 }, { name: 'Fast Food', budget: 250, monthBudgets: { '2026-12': 0 } }, { name: 'Subscriptions', budget: 100, monthBudgets: { '2026-12': 400 } },
      { name: 'For Reimbursement', budget: 300, role: 'reimbursable' }],
    incomeSources: [{ name: 'Teacher pay', budget: 6110, role: 'paycheck', schedule: { frequency: 'monthly', anchor_date: '2026-11-30', amount: 6110, active_months: '1,2,3,4,5,6,9,10,11,12' } },
      { name: 'Savings', kind: 'transfer' }],
    rules: [{ pattern: '\\bspotify\\b', match_type: 'regex', category: 'Subscriptions', direction: 'out' }],
  });
  assert.equal(r.sources, 1);
  assert.ok(r.archived.includes('Dining') && r.archived.includes('Paycheck'));
  assert.ok(!r.archived.includes('Bank Bonus'), 'bonus tracker category kept');
  assert.equal(db.prepare(`SELECT category FROM transactions`).get().category, 'Subscriptions');
  const ctx = loadContext(db);
  assert.equal(categorize(ctx, { description: 'WHOLEFDS', plaid_category: JSON.stringify({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' }), amount: -5 }), 'Groceries (Costco)');
  assert.equal(categorize(ctx, { description: 'MCDONALDS', plaid_category: JSON.stringify({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_FAST_FOOD' }), amount: -5 }), 'Fast Food');
  assert.equal(categorize(ctx, { description: 'SPOTIFY REFUND', amount: 12.99 }), 'Uncategorized', 'out-only rule ignores money coming in');
  const b = budgetReport(db, '2026-12');
  assert.equal(b.rows.find(x => x.category === 'Subscriptions').budget, 400);
  assert.equal(b.rows.find(x => x.category === 'Fast Food').budget, 0, 'a $0 month override is kept, not replaced by the default');
  assert.equal(b.income.rows.find(x => x.category === 'Teacher pay').expectedFromSchedule, 6110);
  assert.equal(budgetReport(db, '2027-07').income.rows.find(x => x.category === 'Teacher pay').paydays, 0, 'no July paycheck');
  assert.equal(db.prepare(`SELECT kind FROM categories WHERE name = 'Savings'`).get().kind, 'transfer');
});

test('income tracked per source; insights run', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', bal: 4000 });
  applySetup(db, { expenseCategories: [{ name: 'Shopping', budget: 1000 }], incomeSources: [
    { name: 'Partner pay', budget: 6163, role: 'paycheck', schedule: { frequency: 'biweekly', anchor_date: '2026-11-18', amount: 3081.33 } },
    { name: 'Teacher pay', budget: 6110, role: 'paycheck', schedule: { frequency: 'monthly', anchor_date: '2026-10-31', amount: 6110 } }] });
  tx(db, chk, '2026-11-04', 3081.31, 'GCU PAYROLL', 'Partner pay');
  tx(db, chk, '2026-11-18', 3081.33, 'GCU PAYROLL', 'Partner pay');
  tx(db, chk, '2026-11-30', 11000, 'DISTRICT PAYROLL', 'Teacher pay');
  for (const m of ['09', '10', '11']) tx(db, chk, `2026-${m}-12`, -1500, 'TARGET', 'Shopping');
  tx(db, chk, '2026-12-05', -900, 'TARGET', 'Shopping');
  const inc = cf.incomeBySource(db, { today: '2026-12-08' });
  const partner = inc.sources.find(s => s.name === 'Partner pay');
  assert.equal(partner.byMonth['2026-11'], 6162.64);
  assert.equal(partner.thisMonth.paydays, 3, 'December is a three-paycheck month');
  const list = insights(db, { today: '2026-12-08' });
  const titles = list.map(i => i.title).join(' | ');
  assert.match(titles, /Shopping: over budget in 3 of the last 3 months/);
  assert.match(titles, /Shopping is on pace to go over/);
});

test('suggests recurring bills and income from history', () => {
  const db = openDb(':memory:');
  const chk = acct(db, { name: 'Checking', type: 'depository', bal: 1000 });
  for (const d of ['2026-06-19', '2026-07-19', '2026-08-19', '2026-09-19', '2026-10-19', '2026-11-18']) tx(db, chk, d, -80, 'SPECTRUM 855-707', 'Utilities');
  const s = cf.suggestRecurring(db, '2026-12-08');
  assert.equal(s.length, 1);
  assert.equal(s[0].frequency, 'monthly');
  assert.equal(s[0].amount, 80);
  for (const d of ['2026-09-22', '2026-10-22', '2026-11-22']) tx(db, chk, d, -1500, 'AMEX EPAYMENT ACH PMT', 'Uncategorized');
  for (const d of ['2026-09-05', '2026-10-05', '2026-11-05']) tx(db, chk, d, 2050, 'HBC PAYROLL', 'Church pay');
  db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, category) VALUES ('in', 'Church pay', 2050, 'monthly', '2026-11-05', 'Church pay')`).run();
  assert.deepEqual(cf.suggestRecurring(db, '2026-12-08').map(x => x.match_pattern), [s[0].match_pattern], 'card payments and already-tracked income are not suggested');
});

test('Amex: period Oct 20–Nov 20, autopay on the 14th', () => {
  const db = openDb(':memory:');
  acct(db, { name: 'Checking', type: 'depository', bal: 5000 });
  const amex = acct(db, { name: 'Amex', type: 'credit', bal: 1300 });
  db.prepare('UPDATE accounts SET statement_close_day = 20, payment_due_day = 14 WHERE id = ?').run(amex);
  tx(db, amex, '2026-11-10', -1000, 'TARGET', 'Shopping');
  tx(db, amex, '2026-11-25', -300, 'COSTCO', 'Groceries');
  const card = () => db.prepare('SELECT * FROM accounts WHERE id = ?').get(amex);
  let s = cf.cardStatus(db, card(), '2026-12-08');
  assert.deepEqual([s.statementCloseDate, s.nextDueDate, s.amountDue, s.chargesSinceClose, s.followingDueDate],
    ['2026-11-20', '2026-12-14', 1000, 300, '2027-01-14']);
  // Dec 16: autopay hasn't posted yet, so the payment is still expected (today), not dropped.
  const p = cf.projection(db, { days: 30, today: '2026-12-16' });
  assert.ok(p.events.some(e => e.kind === 'card' && e.date === '2026-12-16' && e.amount === -1000));
  // Once the payment posts, nothing is due until the Dec 20 statement.
  tx(db, amex, '2026-12-15', 1000, 'AMEX AUTOPAY', 'Credit Card Payment');
  db.prepare('UPDATE accounts SET current_balance = 300 WHERE id = ?').run(amex);
  s = cf.cardStatus(db, card(), '2026-12-16');
  assert.equal(s.amountDue, 0);
  s = cf.cardStatus(db, card(), '2026-12-21');
  assert.deepEqual([s.statementCloseDate, s.nextDueDate, s.amountDue], ['2026-12-20', '2027-01-14', 300]);
});
