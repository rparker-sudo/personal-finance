'use strict';
/*
 * Try the app with made-up data: npm run demo
 * Uses a fresh database in a temporary folder and never opens data/ or talks to Plaid.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-demo-'));
Object.assign(process.env, { BUDGET_DATA_DIR: dir, PLAID_ENV: 'sandbox', PLAID_CLIENT_ID: '', PLAID_SECRET_SANDBOX: '', PORT: process.env.DEMO_PORT || '3001' });
const { openDb, setSetting } = require('../src/db');
const db = openDb(path.join(dir, 'budget-sandbox.db'));

const today = new Date().toISOString().slice(0, 10);
const day = n => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const month = n => new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1 + n, 1)).toISOString().slice(0, 7);
let seed = 7;
const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };
const pick = list => list[Math.floor(rnd(0, list.length))];

const acct = (inst, name, mask, type, bal, extra = {}) => Number(db.prepare(`INSERT INTO accounts (source, institution_name, name, mask, type, current_balance, balance_updated_at, statement_close_day, payment_due_day, is_churn)
  VALUES ('csv', ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)`).run(inst, name, mask, type, bal, extra.close || null, extra.due || null, extra.churn || 0).lastInsertRowid);
const chk = acct('Harbor Credit Union', 'Everyday Checking', '4410', 'depository', 6240.18), sav = acct('Harbor Credit Union', 'Savings', '4428', 'depository', 14850);
const card = acct('Northline Bank', 'Cash Back Card', '9031', 'credit', 1386.42, { close: 20, due: 14 }), loan = acct('Tidewater Auto Finance', 'Car Loan', '7702', 'loan', 9120.5);
acct('Summit Brokerage', 'Index Funds', '1188', 'investment', 32410.77); acct('First Example Bank', 'Bonus Checking', '6650', 'depository', 500, { churn: 1 });
db.prepare('UPDATE accounts SET pay_from_account_id = ? WHERE id = ?').run(chk, card);

db.prepare("INSERT INTO categories (name, kind, role) VALUES ('Clinic Pay', 'income', 'paycheck')").run();

const ins = db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, merchant, category, reviewed) VALUES (?, 'csv', ?, ?, ?, ?, ?, ?)`);
const add = (a, date, amount, who, cat) => { if (date <= today) ins.run(a, date, Math.round(amount * 100) / 100, who.toUpperCase(), who, cat, date < day(-4) ? 1 : 0); };
const SHOPS = { Groceries: ['Greenleaf Market', 'Corner Grocer', 'Bulk Barn'], Dining: ['Blue Door Cafe', 'Noodle House', 'Taco Stand'], Gas: ['Pump & Go'], Shopping: ['Homegoods Depot', 'Page One Books'], Entertainment: ['Riverside Cinema'] };
for (let m = -13; m <= 0; m++) {
  const ym = month(m), at = d => `${ym}-${String(d).padStart(2, '0')}`;
  if (![7, 8].includes(+ym.slice(5))) add(chk, at(28), 5150, 'Unified District Payroll', 'Paycheck');
  add(chk, at(5), 1480, 'Parkside Clinic Payroll', 'Clinic Pay'); add(chk, at(19), 1480, 'Parkside Clinic Payroll', 'Clinic Pay');
  add(chk, at(1), -2150, 'Oakwood Mortgage', 'Housing'); add(chk, at(8), -rnd(95, 185), 'City Electric', 'Utilities'); add(chk, at(11), -70, 'Fiber Internet', 'Utilities');
  add(card, at(3), -15.99, 'Streamly', 'Subscriptions'); add(card, at(16), -11.99, 'Tunebox', 'Subscriptions'); add(chk, at(15), -142, 'Shoreline Insurance', 'Insurance');
  add(chk, at(18), -310, 'Tidewater Auto Finance', 'Loans'); add(card, at(12), -rnd(180, 260), 'Little Sprouts Preschool', 'Kids');
  for (let i = 0; i < 6; i++) add(card, at(2 + i * 4), -rnd(70, 165), pick(SHOPS.Groceries), 'Groceries');
  for (let i = 0; i < 7; i++) add(card, at(1 + i * 4), -rnd(12, 62), pick(SHOPS.Dining), 'Dining');
  for (let i = 0; i < 3; i++) add(card, at(6 + i * 8), -rnd(38, 58), 'Pump & Go', 'Gas');
  for (let i = 0; i < 2; i++) add(card, at(9 + i * 11), -rnd(25, 140), pick(SHOPS.Shopping), 'Shopping');
  add(card, at(21), -rnd(20, 48), 'Riverside Cinema', 'Entertainment');
  if (m % 4 === 0) add(card, at(22), -rnd(420, 760), 'Skyway Airlines', 'Travel');
  const paid = rnd(1500, 1800); add(chk, at(14), -paid, 'Northline Card Payment', 'Credit Card Payment'); add(card, at(14), paid, 'Payment Thank You', 'Credit Card Payment');
  add(chk, at(29), -400, 'Transfer To Savings', 'Transfer'); add(sav, at(29), 400, 'Transfer From Checking', 'Transfer'); add(sav, at(27), rnd(38, 46), 'Interest Paid', 'Interest');
}
add(card, day(-1), -38.2, 'Unfamiliar Shop 0042', 'Uncategorized');

const budget = db.prepare('INSERT INTO budgets (category, month, amount) VALUES (?, NULL, ?)');
for (const [c, a] of Object.entries({ Paycheck: 5150, 'Clinic Pay': 2960, Housing: 2150, Utilities: 230, Groceries: 700, Dining: 220, Gas: 150, Shopping: 180, Insurance: 142, Loans: 310, Kids: 230, Entertainment: 50, Travel: 150 })) budget.run(c, a);
db.prepare("UPDATE categories SET rollover_from = ? WHERE name = 'Travel'").run(month(-3));
const rec = db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date, account_id, pay_method, category, match_pattern, autopay, active_months) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const all = '1,2,3,4,5,6,7,8,9,10,11,12';
rec.run('in', 'District paycheck', 5150, 'monthly', `${month(-1)}-28`, chk, 'cash', 'Paycheck', 'unified district', 0, '1,2,3,4,5,6,9,10,11,12');
rec.run('in', 'Clinic paycheck', 1480, 'semimonthly', `${month(-1)}-05`, chk, 'cash', 'Clinic Pay', 'parkside clinic', 0, all); db.prepare("UPDATE recurring SET second_day = 19 WHERE name = 'Clinic paycheck'").run();
rec.run('out', 'Mortgage', 2150, 'monthly', `${month(-1)}-01`, chk, 'cash', 'Housing', 'oakwood', 1, all); rec.run('out', 'Electric', 120, 'monthly', `${month(-1)}-08`, chk, 'cash', 'Utilities', 'city electric', 0, all);
rec.run('out', 'Internet', 70, 'monthly', `${month(-1)}-11`, chk, 'cash', 'Utilities', 'fiber', 1, all); rec.run('out', 'Car loan', 310, 'monthly', `${month(-1)}-18`, chk, 'cash', 'Loans', 'tidewater', 1, all);
rec.run('out', 'Streamly', 15.99, 'monthly', `${month(-1)}-03`, card, 'card', 'Subscriptions', 'streamly', 1, all);

// Property tax, saved for monthly in a vault account of its own, and charged to the card earlier this month.
db.prepare("INSERT INTO categories (name, kind) VALUES ('Property Tax', 'expense')").run();
const dueMonths = [+month(0).slice(5), +month(6).slice(5)].sort((a, b) => a - b).join(',');
rec.run('out', 'Property tax', 2400, 'monthly', `${month(0)}-10`, card, 'card', 'Property Tax', 'county tax', 0, dueMonths);
const vault = acct('Harbor Credit Union', 'Property Tax Vault', '4436', 'depository', 2400, {}); db.prepare('UPDATE accounts SET counts_as_cash = 0 WHERE id = ?').run(vault);
for (let m = -5; m <= 0; m++) { add(chk, `${month(m)}-01`, -400, 'Transfer To Vault', 'Transfer'); add(vault, `${month(m)}-01`, 400, 'Transfer From Checking', 'Transfer'); }
const fund = db.prepare("INSERT INTO funds (name, category, account_id, monthly_amount, track_account) VALUES ('Property Tax', 'Property Tax', ?, 400, 1)").run(vault).lastInsertRowid;
db.prepare("INSERT INTO fund_entries (fund_id, date, kind, amount) VALUES (?, ?, 'opening', 0)").run(fund, day(-(+today.slice(8)) - 160));
add(card, today, -2400, 'County Tax Collector', 'Property Tax');
db.prepare('UPDATE accounts SET current_balance = current_balance + 2400 WHERE id = ?').run(card);

const goal = db.prepare('INSERT INTO goals (kind, name, target_amount, target_date, monthly, account_id, apr, min_payment, start_balance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
const g1 = goal.run('save', 'Summer cushion', 12000, `${month(6)}-01`, 650, sav, null, null, null).lastInsertRowid, g2 = goal.run('save', 'National parks trip', 3000, `${month(5)}-01`, 150, sav, null, null, null).lastInsertRowid;
goal.run('paydown', 'Car loan', null, null, 410, loan, 6.4, 310, 14000);
const put = db.prepare('INSERT INTO goal_contributions (goal_id, date, amount) VALUES (?, ?, ?)');
for (let m = -8; m < 0; m++) { put.run(g1, `${month(m)}-29`, 900); put.run(g2, `${month(m)}-29`, 150); }
const trip = db.prepare("INSERT INTO tags (name) VALUES ('Parks trip')").run().lastInsertRowid;
db.prepare("INSERT INTO transaction_tags SELECT id, ? FROM transactions WHERE category = 'Travel'").run(trip);
setSetting(db, 'pay_day', '28');
db.close();
console.log(`Demo data in ${dir}`);
require('../server.js');
