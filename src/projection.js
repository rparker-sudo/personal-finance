'use strict';
/*
 * Year-long cash flow projection driven by the budget.
 *
 * Twelve months starting with the current one. For each income source and spending category the
 * planned amount for a month is, in order:
 *   1. a "just this month" budget override,
 *   2. for income with a schedule (Cash & bills → Income sources): paydays that month × expected amount
 *      (so no-paycheck summers and 3-payday months come out right),
 *   3. the "planned / month" budget.
 * The current month only counts what is still to come: planned − already received / spent.
 *
 * The projection starts from "cash after cards" (spending cash − card balances), because the budget
 * counts a card purchase as spending when it is made, so card balances are already-spent money.
 *
 * The response carries each piece (override, schedule, default) separately so the page can recompute
 * what-if edits without a round trip; `resolve()` below is the one rule both sides follow.
 */
const { monthAdd } = require('./reports');
const cashflow = require('./cashflow');

const pad = n => String(n).padStart(2, '0');
const r2 = n => Math.round((n || 0) * 100) / 100;
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthEnd = ym => `${ym}-${pad(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate())}`;

/** Planned amount for one cell: override → schedule (income) → default → 0. */
function resolve(cell, def) {
  if (cell.override !== null && cell.override !== undefined) return { amount: cell.override, basis: 'override' };
  if (cell.schedule !== null && cell.schedule !== undefined) return { amount: cell.schedule, basis: 'schedule' };
  if (def !== null && def !== undefined) return { amount: def, basis: 'default' };
  return { amount: 0, basis: 'none' };
}

function yearProjection(db, { today = todayStr(), months: count = 12 } = {}) {
  const first = today.slice(0, 7);
  const months = Array.from({ length: count }, (_, i) => monthAdd(first, i));
  const last = months[months.length - 1];

  const cats = db.prepare(`SELECT name, kind, role, archived FROM categories WHERE kind IN ('income', 'expense') ORDER BY sort, name`).all();
  const budgets = db.prepare('SELECT category, month, amount FROM budgets WHERE month IS NULL OR month BETWEEN ? AND ?').all(first, last);
  const schedules = db.prepare(`SELECT * FROM recurring WHERE direction = 'in' AND active = 1 AND frequency != 'irregular'`).all();
  const actualThisMonth = Object.fromEntries(db.prepare(`SELECT category, SUM(amount) total FROM transactions
    WHERE duplicate_of IS NULL AND substr(date, 1, 7) = ? GROUP BY category`).all(first).map(r => [r.category, r.total]));

  const rows = [];
  for (const c of cats) {
    const def = budgets.find(b => b.category === c.name && b.month === null);
    const overrides = Object.fromEntries(budgets.filter(b => b.category === c.name && b.month !== null).map(b => [b.month, b.amount]));
    const sched = c.kind === 'income' ? schedules.find(s => s.category === c.name) : null;
    const perPayday = sched ? cashflow.expectedAmountFor(db, sched) : 0;
    const cells = months.map(m => ({
      month: m,
      override: m in overrides ? overrides[m] : null,
      schedule: sched ? r2(cashflow.occurrences(sched, `${m}-01`, monthEnd(m)).length * perPayday) : null,
    }));
    const hasPlan = def || Object.keys(overrides).length || sched;
    if (!hasPlan || (c.archived && !Object.keys(overrides).length && !sched)) continue;
    const sign = c.kind === 'income' ? 1 : -1;
    rows.push({
      category: c.name, kind: c.kind, role: c.role,
      defaultAmount: def ? def.amount : null,
      schedule: sched ? { name: sched.name, frequency: sched.frequency, perPayday } : null,
      // Already received (income) or spent (expense, net of refunds) this month.
      actualThisMonth: r2(sign * (actualThisMonth[c.name] || 0)),
      cells,
    });
  }

  // Spending in categories with no budget at all: the 3 full months before this one, averaged.
  const planned = new Set(rows.filter(r => r.kind === 'expense').map(r => r.category));
  const from3 = monthAdd(first, -3), to3 = monthAdd(first, -1);
  const unb = db.prepare(`SELECT t.category, -SUM(t.amount) spent FROM transactions t JOIN categories c ON c.name = t.category
    WHERE t.duplicate_of IS NULL AND c.kind = 'expense' AND substr(t.date, 1, 7) BETWEEN ? AND ? GROUP BY t.category`).all(from3, to3)
    .filter(r => !planned.has(r.category) && r.spent > 0);
  const unbThisMonth = Object.entries(actualThisMonth)
    .filter(([cat, total]) => !planned.has(cat) && cats.some(c => c.name === cat && c.kind === 'expense') && total < 0)
    .reduce((s, [, total]) => s - total, 0);

  const cash = cashflow.cashAccounts(db);
  const cashTotal = r2(cash.reduce((s, a) => s + (a.current_balance || 0), 0));
  const cardsOwed = r2(cashflow.cardAccounts(db).reduce((s, c) => s + (c.current_balance || 0), 0));

  return {
    today, months,
    start: { cash: cashTotal, cardsOwed, balance: r2(cashTotal - cardsOwed) },
    rows,
    unbudgeted: {
      monthlyAverage: r2(unb.reduce((s, r) => s + r.spent, 0) / 3),
      categories: unb.map(r => ({ category: r.category, monthlyAverage: r2(r.spent / 3) })).sort((a, b) => b.monthlyAverage - a.monthlyAverage),
      spentThisMonth: r2(unbThisMonth),
    },
    ...summarize({ months, rows, start: r2(cashTotal - cardsOwed) }),
  };
}

/**
 * Month-by-month totals. The current month counts only what is still to come. Shared with the page
 * (public/app.js has the same arithmetic for what-if edits).
 */
function summarize({ months, rows, start, includeUnbudgeted = 0, unbudgetedSpentThisMonth = 0 }) {
  let balance = start;
  const totals = months.map((m, i) => {
    let income = 0, spending = 0;
    for (const r of rows) {
      let amt = resolve(r.cells[i], r.defaultAmount).amount;
      if (i === 0) amt = Math.max(0, amt - r.actualThisMonth);
      if (r.kind === 'income') income += amt; else spending += amt;
    }
    if (includeUnbudgeted) spending += i === 0 ? Math.max(0, includeUnbudgeted - unbudgetedSpentThisMonth) : includeUnbudgeted;
    balance = r2(balance + income - spending);
    return { month: m, income: r2(income), spending: r2(spending), net: r2(income - spending), endBalance: balance };
  });
  const lowest = totals.reduce((lo, t) => (t.endBalance < lo.endBalance ? t : lo), totals[0]);
  return { totals, lowest: { month: lowest.month, endBalance: lowest.endBalance }, endBalance: totals[totals.length - 1].endBalance };
}

module.exports = { yearProjection, summarize, resolve };
