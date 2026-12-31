'use strict';
/* Cash flow, reports, spending pace and net worth history. Everything is computed from the local database. */
const { LIVE, monthAdd } = require('./reports');
const { groupOf } = require('./groups');
const { addDays } = require('./cashflow');

const r2 = n => Math.round((n || 0) * 100) / 100;
const pad = n => String(n).padStart(2, '0');
const todayStr = () => new Date().toISOString().slice(0, 10);
const lastOf = ym => `${ym}-${pad(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate())}`;
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

const categoryGroups = db => Object.fromEntries(db.prepare('SELECT * FROM categories').all().map(c => [c.name, groupOf(c)]));

function filters({ from, to, accountId, tagId }) {
  let sql = ' AND t.date BETWEEN ? AND ?';
  const args = [from, to];
  if (accountId) { sql += ' AND t.account_id = ?'; args.push(+accountId); }
  if (tagId) { sql += ' AND EXISTS (SELECT 1 FROM transaction_tags x WHERE x.transaction_id = t.id AND x.tag_id = ?)'; args.push(+tagId); }
  return { sql, args };
}

/** Totals for one kind (expense | income) by category, group or merchant. Refunds reduce spending. */
function breakdown(db, { kind = 'expense', by = 'category', ...f }) {
  const { sql, args } = filters(f);
  const sign = kind === 'income' ? 1 : -1;
  const key = by === 'merchant' ? "COALESCE(NULLIF(t.merchant, ''), t.description)" : 't.category';
  const raw = db.prepare(`SELECT ${key} k, SUM(t.amount) total, COUNT(*) n ${LIVE} AND c.kind = ? ${sql} GROUP BY k`).all(kind, ...args);
  const groups = categoryGroups(db);
  const map = new Map();
  for (const r of raw) {
    const name = by === 'group' ? groups[r.k] : r.k;
    const cur = map.get(name) || { name, group: by === 'merchant' ? null : groups[r.k], total: 0, count: 0 };
    cur.total += sign * r.total; cur.count += r.n;
    map.set(name, cur);
  }
  const rows = [...map.values()].map(r => ({ ...r, total: r2(r.total) })).filter(r => r.total !== 0).sort((a, b) => b.total - a.total);
  const total = r2(rows.reduce((s, r) => s + r.total, 0));
  return { total, count: rows.reduce((s, r) => s + r.count, 0), rows: rows.map(r => ({ ...r, share: total > 0 ? r.total / total : null })) };
}

function periodOf(ym, interval) {
  const y = ym.slice(0, 4), m = +ym.slice(5);
  if (interval === 'year') return { key: y, from: `${y}-01-01`, to: `${y}-12-31` };
  if (interval === 'quarter') {
    const q = Math.ceil(m / 3), a = `${y}-${pad(q * 3 - 2)}`, b = `${y}-${pad(q * 3)}`;
    return { key: `${y} Q${q}`, from: `${a}-01`, to: lastOf(b) };
  }
  return { key: ym, from: `${ym}-01`, to: lastOf(ym) };
}

/** Income, expenses and what was kept, per month, quarter or year (most recent last). */
function cashFlow(db, { interval = 'month', count, today = todayStr() } = {}) {
  const step = { month: 1, quarter: 3, year: 12 }[interval] || 1;
  const n = count || { month: 12, quarter: 8, year: 5 }[interval] || 12;
  const periods = [];
  for (let i = n - 1; i >= 0; i--) periods.push({ ...periodOf(monthAdd(today.slice(0, 7), -i * step), interval), income: 0, expense: 0 });
  const rows = db.prepare(`SELECT substr(t.date, 1, 7) ym, c.kind, SUM(t.amount) total ${LIVE} AND c.kind != 'transfer'
    AND t.date BETWEEN ? AND ? GROUP BY ym, c.kind`).all(periods[0].from, periods[n - 1].to);
  const idx = Object.fromEntries(periods.map(p => [p.key, p]));
  for (const r of rows) {
    const p = idx[periodOf(r.ym, interval).key];
    if (r.kind === 'income') p.income += r.total; else p.expense -= r.total;
  }
  return periods.map(p => {
    const income = r2(p.income), expense = r2(p.expense), net = r2(income - expense);
    return { ...p, income, expense, net, rate: income > 0 ? net / income : null, current: today >= p.from && today <= p.to };
  });
}

/** One period in detail: totals plus income and spending by category (with groups), for the flow diagram. */
function flowDetail(db, { from, to }) {
  const income = breakdown(db, { kind: 'income', from, to }), expense = breakdown(db, { kind: 'expense', from, to });
  const net = r2(income.total - expense.total);
  return { from, to, income, expense, net, rate: income.total > 0 ? net / income.total : null };
}

/** A report over any date range, with its month-by-month trend and the same-length period before it. */
function report(db, { kind = 'expense', by = 'category', from, to, accountId, tagId }) {
  const f = { from, to, accountId, tagId };
  const main = breakdown(db, { kind, by, ...f });
  // Whole months compare with the same number of whole months; anything else with the same number of days.
  const whole = from.endsWith('-01') && to === lastOf(to.slice(0, 7));
  let prevFrom, prevTo;
  if (whole) {
    const n = (+to.slice(0, 4) - +from.slice(0, 4)) * 12 + (+to.slice(5, 7) - +from.slice(5, 7)) + 1;
    prevFrom = `${monthAdd(from.slice(0, 7), -n)}-01`; prevTo = lastOf(monthAdd(from.slice(0, 7), -1));
  } else { prevTo = addDays(from, -1); prevFrom = addDays(prevTo, -days(from, to)); }
  const previous = breakdown(db, { kind, by, ...f, from: prevFrom, to: prevTo });
  const prevBy = Object.fromEntries(previous.rows.map(r => [r.name, r.total]));
  const { sql, args } = filters(f);
  const monthly = Object.fromEntries(db.prepare(`SELECT substr(t.date, 1, 7) ym, SUM(t.amount) total ${LIVE} AND c.kind = ? ${sql} GROUP BY ym`)
    .all(kind, ...args).map(r => [r.ym, r.total]));
  const months = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = monthAdd(m, 1)) months.push({ month: m, total: r2((kind === 'income' ? 1 : -1) * (monthly[m] || 0)) });
  return { kind, by, from, to, total: main.total, count: main.count, months, monthlyAverage: r2(main.total / months.length),
    previous: { from: prevFrom, to: prevTo, total: previous.total }, rows: main.rows.map(r => ({ ...r, previous: prevBy[r.name] || 0 })) };
}

/** Running total of spending by day of the month: this month so far against all of last month. */
function spendingPace(db, today = todayStr()) {
  const month = today.slice(0, 7), prev = monthAdd(month, -1);
  const run = (ym, until) => {
    const by = Object.fromEntries(db.prepare(`SELECT t.date d, -SUM(t.amount) s ${LIVE} AND c.kind = 'expense' AND substr(t.date, 1, 7) = ? GROUP BY t.date`).all(ym).map(r => [r.d, r.s]));
    const out = []; let sum = 0;
    for (let d = `${ym}-01`; d <= until; d = addDays(d, 1)) { sum += by[d] || 0; out.push(r2(sum)); }
    return out;
  };
  const current = run(month, today), previous = run(prev, lastOf(prev));
  const same = previous[Math.min(current.length, previous.length) - 1] || 0;
  return { month, previousMonth: prev, current, previous, spent: current[current.length - 1], lastMonthSameDay: same, daysInMonth: +lastOf(month).slice(8) };
}

// ---------- Net worth ----------
const isDebt = a => a.type === 'credit' || a.type === 'loan';

const visibleAccounts = db => db.prepare(`SELECT a.* FROM accounts a LEFT JOIN items i ON i.id = a.item_id
  WHERE a.hidden = 0 AND (a.item_id IS NULL OR i.status != 'removed')`).all();

/** Remember today's balance of every account, so history gets exact from here on. */
function snapshotBalances(db, today = todayStr()) {
  const up = db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)
    ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance`);
  db.transaction(() => { for (const a of visibleAccounts(db)) if (a.current_balance !== null) up.run(a.id, today, a.current_balance); })();
}

/**
 * Daily net worth. Walks each account back from today's balance: a saved snapshot is used where there is one,
 * otherwise the balance is worked out by undoing transactions. Before an account's first known day it is held flat,
 * so adding an account doesn't look like a windfall.
 */
function netWorth(db, { from, today = todayStr() } = {}) {
  const accounts = visibleAccounts(db);
  const firstTx = db.prepare('SELECT MIN(date) d FROM transactions').get().d || today;
  const firstSnap = db.prepare('SELECT MIN(date) d FROM balance_snapshots').get().d || today;
  const earliest = [firstTx, firstSnap, today].sort()[0];
  const start = from && from > earliest ? from : earliest;
  const n = days(start, today) + 1;
  const dates = Array.from({ length: n }, (_, i) => addDays(start, i));
  const assets = new Array(n).fill(0), debts = new Array(n).fill(0);
  const detail = accounts.map(a => {
    const tx = Object.fromEntries(db.prepare(`SELECT date, SUM(amount) s FROM transactions WHERE account_id = ? AND duplicate_of IS NULL AND split_parent_id IS NULL
      AND date > ? GROUP BY date`).all(a.id, start).map(r => [r.date, r.s]));
    const snap = Object.fromEntries(db.prepare('SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND date >= ?').all(a.id, start).map(r => [r.date, r.balance]));
    const debt = isDebt(a), series = new Array(n);
    let bal = a.current_balance || 0;
    for (let i = n - 1; i >= 0; i--) {
      if (i < n - 1 && snap[dates[i]] !== undefined) bal = snap[dates[i]];
      series[i] = r2(bal);
      (debt ? debts : assets)[i] += bal;
      bal += (debt ? 1 : -1) * (tx[dates[i]] || 0); // undo that day's transactions
    }
    return { id: a.id, name: a.name, institution: a.institution_name, mask: a.mask, type: a.type, subtype: a.subtype, source: a.source, is_churn: a.is_churn,
      owner: a.owner, debt, balance: a.current_balance, updated: a.balance_updated_at, change: r2(series[n - 1] - series[0]),
      spark: series.filter((_, i) => i % Math.max(1, Math.floor(n / 30)) === 0 || i === n - 1) };
  });
  const series = dates.map((date, i) => ({ date, assets: r2(assets[i]), debts: r2(debts[i]), net: r2(assets[i] - debts[i]) }));
  const last = series[n - 1], first = series[0];
  return { from: start, to: today, exactSince: firstSnap, series, accounts: detail, assets: last.assets, debts: last.debts, net: last.net, change: r2(last.net - first.net) };
}

module.exports = { breakdown, cashFlow, flowDetail, report, spendingPace, netWorth, snapshotBalances, categoryGroups, lastOf };
