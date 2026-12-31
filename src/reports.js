'use strict';
const { getSettings, paycheckCategories, inList, liveTx, reportTx } = require('./db');
const { groupOf, bucketOf } = require('./groups');
const { expectedPaydays, payMonths, addDays } = require('./paySchedule');

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = n => String(n).padStart(2, '0');
const todayStr = () => new Date().toISOString().slice(0, 10);
const r2 = n => Math.round((n || 0) * 100) / 100;

function monthAdd(ym, n) {
  let [y, m] = ym.split('-').map(Number);
  m += n;
  while (m > 12) { m -= 12; y++; }
  while (m < 1) { m += 12; y--; }
  return `${y}-${pad(m)}`;
}

// Live (non-duplicate) transactions joined with their category kind.
const LIVE = `FROM transactions t JOIN categories c ON c.name = t.category WHERE ${reportTx('t')}`;

/** Per month: spending (expense categories, refunds net out), income by kind. */
function monthlyTotals(db, fromMonth, toMonth) {
  const rows = db.prepare(`SELECT substr(t.date, 1, 7) ym, c.kind, t.category, SUM(t.amount) total
    ${LIVE} AND substr(t.date, 1, 7) BETWEEN ? AND ? GROUP BY ym, c.kind, t.category`).all(fromMonth, toMonth);
  const pay = new Set(paycheckCategories(db));
  const months = {};
  for (let m = fromMonth; m <= toMonth; m = monthAdd(m, 1)) months[m] = { month: m, spending: 0, paycheck: 0, bonus: 0, otherIncome: 0 };
  for (const r of rows) {
    const m = months[r.ym];
    if (!m) continue;
    if (r.kind === 'expense') m.spending -= r.total;
    else if (r.kind === 'income') {
      if (pay.has(r.category)) m.paycheck += r.total;
      else if (r.category === 'Bank Bonus') m.bonus += r.total;
      else m.otherIncome += r.total;
    }
  }
  return Object.values(months).map(m => ({ ...m, spending: r2(m.spending), paycheck: r2(m.paycheck), bonus: r2(m.bonus), otherIncome: r2(m.otherIncome) }));
}

function overview(db) {
  const accounts = db.prepare(`SELECT a.*, i.status item_status FROM accounts a LEFT JOIN items i ON i.id = a.item_id
    WHERE a.hidden = 0 AND (a.item_id IS NULL OR i.status != 'removed') ORDER BY a.source DESC, a.institution_name, a.name`).all();
  let cash = 0, credit = 0, other = 0;
  for (const a of accounts) {
    const b = a.current_balance || 0;
    if (a.type === 'credit' || a.type === 'loan') credit += b;
    else if (a.type === 'depository') cash += b;
    else other += b;
  }
  const thisMonth = todayStr().slice(0, 7);
  const trend = monthlyTotals(db, monthAdd(thisMonth, -11), thisMonth);
  const topCategories = db.prepare(`SELECT t.category, -SUM(t.amount) spent ${LIVE} AND c.kind = 'expense'
    AND substr(t.date, 1, 7) = ? GROUP BY t.category HAVING spent > 0 ORDER BY spent DESC LIMIT 8`).all(thisMonth)
    .map(r => ({ ...r, spent: r2(r.spent) }));
  const uncategorized = db.prepare(`SELECT COUNT(*) n FROM transactions WHERE ${reportTx()} AND category = 'Uncategorized'`).get().n;
  const needsLogin = db.prepare(`SELECT id, institution_name FROM items WHERE status = 'login_required'`).all();
  const complete = trend.slice(0, -1); // the last 11 full months
  const avgSpending = complete.length ? r2(complete.reduce((s, m) => s + m.spending, 0) / complete.length) : 0;
  return {
    accounts, totals: { cash: r2(cash), creditOwed: r2(credit), other: r2(other), netWorth: r2(cash + other - credit) },
    trend, topCategories, uncategorized, needsLogin, thisMonth, avgMonthlySpending: avgSpending,
  };
}

/** What a category carries into `month`: unspent (or overspent) budget from every month since rollover was turned on. */
function rolloverInto(db, cat, month) {
  if (!cat.rollover_from || cat.rollover_from >= month) return 0;
  const plan = db.prepare('SELECT month, amount FROM budgets WHERE category = ?').all(cat.name);
  const def = plan.find(b => b.month === null)?.amount || 0;
  let carry = 0;
  for (let m = cat.rollover_from; m < month; m = monthAdd(m, 1)) carry += plan.find(b => b.month === m)?.amount ?? def;
  const total = db.prepare(`SELECT IFNULL(SUM(t.amount), 0) s ${LIVE} AND t.category = ?
    AND substr(t.date, 1, 7) >= ? AND substr(t.date, 1, 7) < ?`).get(cat.name, cat.rollover_from, month).s;
  return r2(carry + total);
}

/** Planned vs actual for the three flex-budget buckets. The flexible bucket can have one number of its own. */
function buckets(db, rows) {
  const custom = getSettings(db).flex_budget;
  const out = {};
  for (const key of ['fixed', 'nonmonthly', 'flex']) {
    const list = rows.filter(r => r.bucket === key);
    // Rollovers change what's left in Fixed and Non-monthly; the flexible number stands on its own.
    const rollover = key === 'flex' ? 0 : r2(list.reduce((s, r) => s + r.rollover, 0));
    const sum = r2(list.reduce((s, r) => s + (r.budget || 0), 0));
    const isCustom = key === 'flex' && custom !== undefined && custom !== '';
    const budget = isCustom ? Number(custom) : sum;
    const spent = r2(list.reduce((s, r) => s + r.spent, 0));
    out[key] = { budget, categorySum: sum, isCustom, rollover, spent, remaining: r2(budget + rollover - spent) };
  }
  return out;
}

/** Average monthly spending over the last six full months, for categories that have no budget yet. */
function budgetSuggestions(db, today = todayStr()) {
  const month = today.slice(0, 7), from = monthAdd(month, -6);
  const first = db.prepare(`SELECT MIN(substr(t.date, 1, 7)) m ${LIVE}`).get().m;
  if (!first || first >= month) return { months: 0, rows: [] };
  const start = first > from ? first : from;
  let months = 0;
  for (let m = start; m < month; m = monthAdd(m, 1)) months++;
  const rows = db.prepare(`SELECT t.category, -SUM(t.amount) total ${LIVE} AND c.kind = 'expense' AND c.archived = 0 AND t.category != 'Uncategorized'
    AND substr(t.date, 1, 7) >= ? AND substr(t.date, 1, 7) < ?
    AND NOT EXISTS (SELECT 1 FROM budgets b WHERE b.category = t.category AND b.month IS NULL)
    AND t.category NOT IN (SELECT category FROM funds)
    GROUP BY t.category HAVING total > 0 ORDER BY total DESC`).all(start, month);
  return { months, rows: rows.map(r => ({ category: r.category, average: r2(r.total / months), amount: Math.max(5, Math.ceil(r.total / months / 5) * 5) })) };
}

function budgetReport(db, month, { today = todayStr() } = {}) {
  const funds = require('./funds').fundsForMonth(db, month, today);
  // Archived categories only show up when they still have activity that month.
  const cats = db.prepare(`SELECT name, kind, role, grp, bucket, rollover_from FROM categories WHERE kind IN ('expense', 'income')
    AND (archived = 0 OR name IN (SELECT category FROM transactions WHERE substr(date, 1, 7) = ? AND ${reportTx()}))
    ORDER BY sort, name`).all(month);
  const budgets = db.prepare('SELECT category, month, amount FROM budgets WHERE month IS NULL OR month = ?').all(month);
  const actual = Object.fromEntries(db.prepare(`SELECT t.category, SUM(t.amount) total ${LIVE}
    AND substr(t.date, 1, 7) = ? GROUP BY t.category`).all(month).map(r => [r.category, r.total]));
  const planFor = cat => {
    const override = budgets.find(b => b.category === cat && b.month === month);
    const def = budgets.find(b => b.category === cat && b.month === null);
    return { budget: override ? override.amount : def ? def.amount : null, defaultBudget: def ? def.amount : null, isOverride: Boolean(override) };
  };
  const rows = cats.filter(c => c.kind === 'expense').map(c => {
    const p = planFor(c.name);
    const spent = r2(-(actual[c.name] || 0));
    // A set-aside fund: the plan is the monthly deposit, and what's left in the fund carries forward like a rollover.
    const fund = funds[c.name];
    if (fund) return { category: c.name, role: c.role, group: groupOf(c), bucket: bucketOf(c), budget: fund.planned, defaultBudget: null, isOverride: false, spent,
      rolloverOn: false, rollover: r2(fund.balance + spent - fund.planned), available: r2(fund.balance + spent), remaining: fund.balance, fund };
    const rollover = rolloverInto(db, c, month);
    const available = p.budget === null && !rollover ? null : r2((p.budget || 0) + rollover);
    return { category: c.name, role: c.role, group: groupOf(c), bucket: bucketOf(c), ...p, spent,
      rolloverOn: Boolean(c.rollover_from), rollover, available, remaining: available === null ? null : r2(available - spent) };
  }).filter(r => r.budget !== null || r.spent !== 0 || r.rollover !== 0);

  // Income by source: planned, received, and what the source's schedule expects this month.
  const { occurrences } = require('./cashflow');
  const schedules = db.prepare(`SELECT * FROM recurring WHERE direction = 'in' AND active = 1`).all();
  const [yy, mm] = month.split('-').map(Number);
  const monthEnd = `${month}-${pad(new Date(Date.UTC(yy, mm, 0)).getUTCDate())}`;
  const incomeRows = cats.filter(c => c.kind === 'income').map(c => {
    const p = planFor(c.name);
    const received = r2(actual[c.name] || 0);
    const sched = schedules.find(s => s.category === c.name);
    const paydays = sched ? occurrences(sched, `${month}-01`, monthEnd).length : null;
    return { category: c.name, role: c.role, ...p, received, diff: p.budget === null ? null : r2(received - p.budget),
      paydays, expectedFromSchedule: sched ? r2(paydays * (sched.amount || 0)) : null };
  }).filter(r => r.budget !== null || r.received !== 0 || r.paydays);

  const totalBudget = r2(rows.reduce((s, r) => s + (r.budget || 0), 0));
  // Money set aside counts in its month; the bill it later pays doesn't count again.
  const totalSpent = r2(rows.reduce((s, r) => s + (r.fund ? r.fund.counted : r.spent), 0));
  const unbudgetedSpent = r2(rows.filter(r => r.budget === null).reduce((s, r) => s + r.spent, 0));
  const income = {
    rows: incomeRows,
    totalPlanned: r2(incomeRows.reduce((s, r) => s + (r.budget || 0), 0)),
    totalActual: r2(incomeRows.reduce((s, r) => s + r.received, 0)),
  };
  return { month, rows, buckets: buckets(db, rows), totalBudget, totalSpent, unbudgetedSpent, income,
    plannedNet: r2(income.totalPlanned - totalBudget), actualNet: r2(income.totalActual - totalSpent) };
}

function incomeYearOf(dateYm, startMonth) {
  const [y, m] = dateYm.split('-').map(Number);
  return m >= startMonth ? y : y - 1;
}

/**
 * Income on a 10-month pay schedule. Months with no expected paycheck (July/August by default) are
 * labelled as such rather than flagged, and each year is shown as an annual total plus a 12-month average.
 */
function incomeReport(db) {
  const settings = getSettings(db);
  const start = parseInt(settings.income_year_start_month || '7', 10);
  const pm = payMonths(settings);
  const nowYm = todayStr().slice(0, 7);
  const first = db.prepare(`SELECT MIN(substr(t.date, 1, 7)) m ${LIVE}`).get().m || nowYm;
  const firstYear = incomeYearOf(first, start), lastYear = incomeYearOf(nowYm, start);
  const nonPayMonthCount = 12 - pm.size;

  const years = [];
  for (let y = firstYear; y <= lastYear; y++) {
    const from = `${y}-${pad(start)}`, to = monthAdd(from, 11);
    const months = monthlyTotals(db, from, to).map(m => ({
      ...m, payMonth: pm.has(Number(m.month.slice(5))), future: m.month > nowYm, current: m.month === nowYm,
    }));
    const paycheckTotal = r2(months.reduce((s, m) => s + m.paycheck, 0));
    const spendingTotal = r2(months.reduce((s, m) => s + m.spending, 0));
    const done = months.filter(m => m.month < nowYm);
    const donePay = done.filter(m => m.payMonth && m.paycheck > 0);
    const complete = to < nowYm;
    const projectedPaycheckTotal = complete ? paycheckTotal
      : donePay.length ? r2((donePay.reduce((s, m) => s + m.paycheck, 0) / donePay.length) * pm.size) : null;
    years.push({
      label: `${y}–${String((y + 1) % 100).padStart(2, '0')}`, from, to, complete, months,
      paycheckTotal, projectedPaycheckTotal,
      smoothedMonthly: projectedPaycheckTotal === null ? null : r2(projectedPaycheckTotal / 12),
      bonusTotal: r2(months.reduce((s, m) => s + m.bonus, 0)),
      otherIncomeTotal: r2(months.reduce((s, m) => s + m.otherIncome, 0)),
      spendingTotal,
      avgMonthlySpending: done.length ? r2(done.reduce((s, m) => s + m.spending, 0) / done.length) : null,
    });
  }

  const last12 = monthlyTotals(db, monthAdd(nowYm, -12), monthAdd(nowYm, -1));
  const avgSpend = r2(last12.reduce((s, m) => s + m.spending, 0) / 12);
  const paycheck12 = r2(last12.reduce((s, m) => s + m.paycheck, 0));
  return {
    payMonths: [...pm].sort((a, b) => a - b), yearStartMonth: start, nonPayMonthCount,
    trailing12: {
      paycheck: paycheck12, smoothedMonthlyPaycheck: r2(paycheck12 / 12),
      avgMonthlySpending: avgSpend,
      // Money to set aside before the summer gap, and how much per paycheck month to get there.
      summerReserveNeeded: r2(avgSpend * nonPayMonthCount),
      setAsidePerPayMonth: pm.size ? r2((avgSpend * nonPayMonthCount) / pm.size) : 0,
    },
    years: years.reverse(),
  };
}

const BONUS_STATUSES = ['planned', 'opened', 'dd_switched', 'requirements_met', 'bonus_posted', 'closed', 'forfeited'];

/** Derived dates and the next action for one bonus. */
function bonusInsights(db, b, settings, today = todayStr()) {
  const out = { warnings: [], ddSwitchBy: null, qualifyingPaydays: [], safeCloseDate: null, ddSeen: null, nextAction: '' };
  const active = !['closed', 'forfeited'].includes(b.status);
  const needsDd = (b.dd_required_count || 0) > 0 && b.deadline_date;

  if (needsDd) {
    // A DD change usually takes one pay cycle: the first payday after you submit still goes to the old account.
    // So you need (count + 1) paydays between submitting and the deadline. Summer months are skipped.
    const from = b.opened_date && b.opened_date > today ? b.opened_date : today;
    const paydays = expectedPaydays(settings, from, b.deadline_date);
    const need = b.dd_required_count + 1;
    if (paydays.length >= need) {
      const lagPayday = paydays[paydays.length - need];
      out.ddSwitchBy = addDays(lagPayday, -1);
      out.qualifyingPaydays = paydays.slice(paydays.length - b.dd_required_count);
    } else if (['planned', 'opened'].includes(b.status)) {
      out.warnings.push(`Only ${paydays.length} expected paycheck(s) between ${from} and the ${b.deadline_date} deadline — ` +
        `you need ${b.dd_required_count}, plus one pay cycle for the direct deposit switch to take effect. ` +
        `No-paycheck months (${[...Array(12).keys()].map(i => i + 1).filter(m => !payMonths(settings).has(m)).map(m => MONTH_NAMES[m - 1]).join(', ')}) are excluded. ` +
        `Consider your wife's paycheck, an ACH push that counts as DD at this bank, or waiting.`);
    }
    if (out.ddSwitchBy && ['planned', 'opened'].includes(b.status) && today > out.ddSwitchBy) {
      out.warnings.push(`The switch-by date (${out.ddSwitchBy}) has passed. The DD requirement may not be met in time.`);
    }
  }
  if (b.account_id) {
    const since = b.opened_date || '0000-00-00';
    const r = db.prepare(`SELECT COUNT(*) n, IFNULL(SUM(amount), 0) total FROM transactions
      WHERE account_id = ? AND ${liveTx()} AND amount > 0 AND category IN ${inList(paycheckCategories(db))} AND date >= ?`).get(b.account_id, since);
    out.ddSeen = { count: r.n, total: r2(r.total) };
  }
  const minOpen = b.opened_date && b.min_open_days ? addDays(b.opened_date, b.min_open_days) : null;
  if (b.bonus_posted_date) out.safeCloseDate = minOpen && minOpen > b.bonus_posted_date ? minOpen : b.bonus_posted_date;

  if (b.deadline_date && active && !['requirements_met', 'bonus_posted'].includes(b.status) && today > b.deadline_date) {
    out.warnings.push('The deadline has passed and requirements are not marked as met.');
  }

  switch (b.status) {
    case 'planned': out.nextAction = 'Open the account'; break;
    case 'opened': out.nextAction = out.ddSwitchBy ? `Switch direct deposit by ${out.ddSwitchBy}` : 'Complete requirements'; break;
    case 'dd_switched': out.nextAction = b.deadline_date ? `Watch for qualifying DD before ${b.deadline_date}` : 'Watch for qualifying DD'; break;
    case 'requirements_met': out.nextAction = 'Switch DD back to main checking; wait for bonus to post'; break;
    case 'bonus_posted':
      out.nextAction = out.safeCloseDate && today < out.safeCloseDate ? `Keep open until ${out.safeCloseDate}` : 'Safe to close (move money out first)';
      break;
    default: out.nextAction = '—';
  }
  return out;
}

function bonusList(db) {
  const settings = getSettings(db);
  const rows = db.prepare(`SELECT b.*, a.name account_name FROM bonuses b LEFT JOIN accounts a ON a.id = b.account_id
    ORDER BY CASE WHEN b.status IN ('closed', 'forfeited') THEN 1 ELSE 0 END, IFNULL(b.deadline_date, '9999'), b.id`).all();
  const list = rows.map(b => ({ ...b, ...bonusInsights(db, b, settings) }));
  // Bank bonuses are usually reported as interest income (1099-INT) — yearly totals for tax time.
  const byYear = {};
  for (const b of rows) if (b.bonus_posted_date && b.bonus_amount) {
    const y = b.bonus_posted_date.slice(0, 4);
    byYear[y] = r2((byYear[y] || 0) + b.bonus_amount);
  }
  const pending = r2(rows.filter(b => !['bonus_posted', 'closed', 'forfeited'].includes(b.status)).reduce((s, b) => s + (b.bonus_amount || 0), 0));
  return { bonuses: list, postedByYear: byYear, pendingTotal: pending, statuses: BONUS_STATUSES };
}

module.exports = { LIVE, budgetSuggestions, overview, budgetReport, incomeReport, bonusList, bonusInsights, monthlyTotals, monthAdd, BONUS_STATUSES };
