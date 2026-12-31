'use strict';
/*
 * Bills, income sources, credit card payments and the cash projection.
 *
 * The idea: a credit card charge lowers your cash the day you swipe, even though the money
 * leaves checking on the card's due date. So "cash after cards" = spending cash − card balances,
 * and the projection shows when each bill, card payment and paycheck actually hits checking.
 */
const { getSettings, paycheckCategories, inList, liveTx, reportTx } = require('./db');
const { expectedPaydays } = require('./paySchedule');

const pad = n => String(n).padStart(2, '0');
const parse = s => new Date(`${s}T00:00:00Z`);
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (s, n) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m: 1-12
const onDay = (y, m, day) => `${y}-${pad(m)}-${pad(Math.min(day, lastDay(y, m)))}`;
const r2 = n => Math.round((n || 0) * 100) / 100;
const todayStr = () => new Date().toISOString().slice(0, 10);

const MONTH_STEP = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12 };
const DAY_STEP = { weekly: 7, biweekly: 14 };
const FREQUENCIES = ['weekly', 'biweekly', 'semimonthly', 'monthly', 'quarterly', 'semiannual', 'yearly', 'irregular'];

function activeMonths(item) {
  return new Set(String(item.active_months || '1,2,3,4,5,6,7,8,9,10,11,12').split(',').map(Number).filter(n => n >= 1 && n <= 12));
}

/** Bills at least 4 months apart (property tax, insurance): often paid well before the due date, on whichever card suits. */
function isInfrequent(item) {
  const step = MONTH_STEP[item.frequency];
  if (!step) return false;
  if (step >= 6) return true;
  const m = [...activeMonths(item)].sort((a, b) => a - b);
  return m.every((x, i) => (i + 1 < m.length ? m[i + 1] - x : m[0] + 12 - x) >= 4);
}

/** Scheduled dates of a recurring item within [from, to]. Months not in active_months are skipped. */
function occurrences(item, from, to) {
  if (item.frequency === 'irregular' || !item.anchor_date) return []; // tracked, but no fixed dates
  const months = activeMonths(item);
  const anchor = item.anchor_date;
  const out = [];
  if (DAY_STEP[item.frequency]) {
    const step = DAY_STEP[item.frequency];
    let d = addDays(anchor, Math.ceil(daysBetween(anchor, from) / step) * step);
    for (; d <= to; d = addDays(d, step)) out.push(d);
  } else {
    const a = parse(anchor), aY = a.getUTCFullYear(), aM = a.getUTCMonth() + 1;
    // An anchor on the last day of its month (e.g. Nov 30) means "the last day of every month".
    const aD = a.getUTCDate() === lastDay(aY, aM) && a.getUTCDate() >= 28 ? 31 : a.getUTCDate();
    const days = item.frequency === 'semimonthly' ? [aD, item.second_day || (aD <= 15 ? 31 : 15)].sort((x, y) => x - y) : [aD];
    const step = MONTH_STEP[item.frequency] || 1;
    let y = parse(from).getUTCFullYear(), m = parse(from).getUTCMonth() + 1;
    const endKey = to.slice(0, 7);
    while (`${y}-${pad(m)}` <= endKey) {
      const offset = (y - aY) * 12 + (m - aM);
      if (((offset % step) + step) % step === 0) {
        for (const day of days) { const d = onDay(y, m, day); if (d >= from && d <= to) out.push(d); }
      }
      if (++m > 12) { m = 1; y++; }
    }
  }
  return out.filter(d => months.has(+d.slice(5, 7)) && (!item.end_date || d <= item.end_date));
}

/** Transactions that look like this item: pattern match, right direction, right account (if set). */
function candidateTransactions(db, item, from, to) {
  // Match by "description contains" when given, otherwise by category (e.g. an income source's own category).
  let match, args;
  if (item.match_pattern) { match = "(description LIKE ? OR IFNULL(merchant, '') LIKE ?)"; args = [from, to, `%${item.match_pattern}%`, `%${item.match_pattern}%`]; }
  else if (item.category) { match = 'category = ?'; args = [from, to, item.category]; }
  else return [];
  let sql = `SELECT id, date, amount, description, merchant, account_id FROM transactions
    WHERE ${item.match_pattern ? 'duplicate_of IS NULL AND split_parent_id IS NULL' : liveTx()} AND date BETWEEN ? AND ? AND ${match}
      AND amount ${item.direction === 'in' ? '> 0' : '< 0'}`;
  if (item.account_id && item.pay_method === 'card' && isInfrequent(item)) sql += " AND account_id IN (SELECT id FROM accounts WHERE type = 'credit')";
  else if (item.account_id) { sql += ' AND account_id = ?'; args.push(item.account_id); }
  return db.prepare(sql + ' ORDER BY date').all(...args);
}

function expectedAmount(db, item) {
  if (item.amount_mode === 'average') {
    const recent = candidateTransactions(db, item, addDays(todayStr(), -400), todayStr()).slice(-3);
    if (recent.length) return r2(recent.reduce((s, t) => s + Math.abs(t.amount), 0) / recent.length);
  }
  return r2(item.amount || 0);
}

/**
 * Occurrences in [from, to] with paid/received status. Each transaction is used for at most one
 * occurrence, matched to the nearest scheduled date within a window (±6 days, ±10 for monthly+).
 * Infrequent bills can also be paid up to 45 days early, if the amount is close to what's expected.
 */
function scheduleWithStatus(db, item, from, to, today = todayStr()) {
  const window = DAY_STEP[item.frequency] === 7 ? 3 : MONTH_STEP[item.frequency] ? 10 : 6;
  const dates = occurrences(item, from, to);
  const early = isInfrequent(item) ? 45 : window;
  const txs = candidateTransactions(db, item, addDays(from, -early), addDays(to, window));
  const used = new Set();
  const amount = expectedAmount(db, item);
  return dates.map(date => {
    let best = null;
    for (const t of txs) {
      if (used.has(t.id)) continue;
      const gap = Math.abs(daysBetween(date, t.date));
      const paidEarly = t.date < date && gap <= early && Math.abs(Math.abs(t.amount) - amount) <= amount * 0.25;
      if ((gap <= window || paidEarly) && (!best || gap < best.gap)) best = { ...t, gap };
    }
    if (best) used.add(best.id);
    let status;
    if (best) status = item.direction === 'in' ? 'received' : 'paid';
    else if (date < addDays(today, -window)) status = 'missed';
    else if (date < today) status = 'late';
    else status = 'upcoming';
    return { date, amount, status, transaction: best ? { id: best.id, date: best.date, amount: best.amount, description: best.description } : null };
  });
}

// ---------- Credit cards ----------

/** Latest date with the given day-of-month that is <= ref. */
function lastOnOrBefore(ref, day) {
  const r = parse(ref); let y = r.getUTCFullYear(), m = r.getUTCMonth() + 1;
  let d = onDay(y, m, day);
  if (d > ref) { if (--m < 1) { m = 12; y--; } d = onDay(y, m, day); }
  return d;
}
/** First date with the given day-of-month that is > ref. */
function firstAfter(ref, day) {
  const r = parse(ref); let y = r.getUTCFullYear(), m = r.getUTCMonth() + 1;
  let d = onDay(y, m, day);
  if (d <= ref) { if (++m > 12) { m = 1; y++; } d = onDay(y, m, day); }
  return d;
}

/**
 * Estimate a card's statement from its current balance and transactions:
 *   statement balance ≈ current balance + Σ(transactions after the closing date)
 * (charges after closing are negative, payments positive, in this app's sign convention).
 * Plaid's Liabilities product would give exact statement numbers, but it is billed separately, so
 * this uses only data the app already has. Shown as an estimate.
 */
function cardStatus(db, card, today = todayStr()) {
  const owed = card.current_balance || 0;
  const out = { accountId: card.id, name: card.name, institution: card.institution_name, mask: card.mask,
    currentBalance: r2(owed), closeDay: card.statement_close_day, dueDay: card.payment_due_day, payFromAccountId: card.pay_from_account_id };
  if (!card.payment_due_day) { out.needsSetup = true; return out; }
  if (!card.statement_close_day) {
    // No closing day: assume the whole current balance is due on the next due date.
    out.nextDueDate = firstAfter(addDays(today, -1), card.payment_due_day);
    out.amountDue = r2(Math.max(0, owed));
    out.estimateNote = 'Add the statement closing day for a better estimate.';
    return out;
  }
  const close = lastOnOrBefore(today, card.statement_close_day);
  const prevClose = lastOnOrBefore(addDays(close, -1), card.statement_close_day);
  const dueForClose = c => firstAfter(c, card.payment_due_day);
  const sumAfter = (d, where = '') => db.prepare(`SELECT IFNULL(SUM(amount), 0) s FROM transactions
    WHERE account_id = ? AND ${liveTx()} AND date > ? ${where}`).get(card.id, d).s;
  const paymentsAfter = d => db.prepare(`SELECT IFNULL(SUM(t.amount), 0) s FROM transactions t JOIN categories c ON c.name = t.category
    WHERE t.account_id = ? AND ${liveTx('t')} AND t.date > ? AND t.amount > 0 AND c.kind = 'transfer'`).get(card.id, d).s;

  // If the statement that closed last cycle isn't due yet (due day falls after this close), it's the one being paid.
  let stmtClose = close;
  if (dueForClose(prevClose) >= today) stmtClose = prevClose;
  const statementBalance = r2(owed + sumAfter(stmtClose));
  const paidSince = r2(paymentsAfter(stmtClose));
  out.statementCloseDate = stmtClose;
  out.statementBalance = statementBalance;
  out.paidSinceStatement = paidSince;
  out.nextDueDate = dueForClose(stmtClose);
  out.amountDue = r2(Math.max(0, statementBalance - paidSince));
  // Charges since the most recent close roll into the following statement.
  const nextClose = firstAfter(today === close ? addDays(today, -1) : today, card.statement_close_day);
  out.nextStatementCloseDate = nextClose < close ? close : nextClose;
  out.followingDueDate = dueForClose(out.nextStatementCloseDate);
  out.chargesSinceClose = r2(-db.prepare(`SELECT IFNULL(SUM(amount), 0) s FROM transactions
    WHERE account_id = ? AND ${liveTx()} AND date > ? AND amount < 0`).get(card.id, close).s);
  out.estimate = true;
  return out;
}

// ---------- Cash ----------

/** Accounts that count as spending cash: checking by default; savings and churn accounts only if you say so. */
function cashAccounts(db) {
  return db.prepare(`SELECT a.* FROM accounts a LEFT JOIN items i ON i.id = a.item_id
    WHERE a.type = 'depository' AND a.hidden = 0 AND (a.item_id IS NULL OR i.status != 'removed')`).all()
    .filter(a => a.counts_as_cash === null || a.counts_as_cash === undefined
      ? (!a.is_churn && !/saving|money market|cd/i.test(`${a.subtype || ''} ${a.name}`))
      : Boolean(a.counts_as_cash));
}

function cardAccounts(db) {
  return db.prepare(`SELECT a.* FROM accounts a LEFT JOIN items i ON i.id = a.item_id
    WHERE a.type = 'credit' AND a.hidden = 0 AND (a.item_id IS NULL OR i.status != 'removed') ORDER BY a.institution_name, a.name`).all();
}

/** Average paycheck deposit (per payday) over the last 4 months, for projecting the primary paycheck. */
function typicalPaycheck(db, today) {
  const r = db.prepare(`SELECT AVG(amount) a, COUNT(*) n FROM transactions WHERE ${liveTx()} AND category IN ${inList(paycheckCategories(db))}
    AND amount > 0 AND date >= ?`).get(addDays(today, -120));
  return r.n ? r2(r.a) : 0;
}

/**
 * Day-by-day projection of spending cash for `days` days.
 * Inflows: income sources (or, if none are set up, the pay schedule in Settings × typical paycheck).
 * Outflows: unpaid bills drafted from cash, and credit card payments on their due dates.
 * Bills charged to a card hit the card, then cash on the card's due date.
 * Set-aside funds are never spending cash: monthly deposits leave it, and the fund's money comes back to
 * cover its bill.
 */
function projection(db, { days = 60, today = todayStr() } = {}) {
  const settings = getSettings(db);
  const end = addDays(today, days);
  const cash = cashAccounts(db);
  const cashIds = new Set(cash.map(a => a.id));
  const funds = require('./funds').listFunds(db, { today });
  const reserved = r2(funds.filter(f => f.inCashAccount).reduce((s, f) => s + f.vault, 0));
  const startBalance = r2(cash.reduce((s, a) => s + (a.current_balance || 0), 0) - reserved);
  const events = [];
  // The part of a scheduled bill its fund will cover (0 when there is no fund).
  const fundCover = (recurringId, date) => {
    for (const f of funds) {
      const b = f.returnsToCash && f.bills.find(x => x.recurringId === recurringId && x.date === date);
      if (b && b.covered > 0) return { amount: b.covered, label: `From ${f.name} fund`, fundId: f.id };
    }
    return null;
  };
  for (const f of funds) {
    if (f.returnsToCash && f.toMove > 0) events.push({ date: today, amount: f.toMove, label: `Move from ${f.name} fund (already charged)`, kind: 'fund', fundId: f.id });
    if (f.drawsFromCash) for (const d of f.deposits) if (d <= end) events.push({ date: d, amount: -f.monthly_amount, label: `Set aside for ${f.name}`, kind: 'fund', fundId: f.id });
  }
  const items = db.prepare('SELECT * FROM recurring WHERE active = 1').all();

  for (const item of items) {
    for (const o of scheduleWithStatus(db, item, addDays(today, -10), end, today)) {
      if (o.status === 'paid' || o.status === 'received' || o.status === 'missed') continue;
      // Late bills are assumed to still hit (today); late income is not counted until it actually arrives.
      if (o.status === 'late' && item.direction === 'in') continue;
      const date = o.date < today ? today : o.date;
      if (item.direction === 'in') {
        if (item.account_id && !cashIds.has(item.account_id)) continue;
        events.push({ date, amount: o.amount, label: item.name, kind: 'income', recurringId: item.id, late: o.status === 'late' });
      } else if (item.pay_method === 'cash') {
        if (item.account_id && !cashIds.has(item.account_id)) continue;
        events.push({ date, amount: -o.amount, label: item.name, kind: 'bill', recurringId: item.id, autopay: Boolean(item.autopay), late: o.status === 'late' });
        const cover = fundCover(item.id, date);
        if (cover) events.push({ date, kind: 'fund', ...cover });
      }
    }
  }
  // Primary paycheck from Settings, only when no income source has been set up.
  if (!items.some(i => i.direction === 'in')) {
    const pay = typicalPaycheck(db, today);
    if (pay > 0) for (const d of expectedPaydays(settings, addDays(today, 1), end)) {
      events.push({ date: d, amount: pay, label: 'Paycheck (estimated from Settings schedule)', kind: 'income' });
    }
  }

  const cards = cardAccounts(db).map(c => cardStatus(db, c, today));
  for (const c of cards) {
    if (c.needsSetup) continue;
    if (c.amountDue > 0 && c.nextDueDate <= end) {
      // A due date that passed with no payment seen yet (autopay still posting) is assumed to hit today.
      const late = c.nextDueDate < today;
      events.push({ date: late ? today : c.nextDueDate, amount: -c.amountDue, label: `${c.institution} ${c.name} payment${late ? ' (due ' + c.nextDueDate + ', not seen yet)' : ''}`,
        kind: 'card', estimate: true, accountId: c.accountId });
    }
    if (c.followingDueDate && c.followingDueDate <= end) {
      // Bills scheduled on this card before its next close also land on that statement.
      const cardBills = items.filter(i => i.direction === 'out' && i.pay_method === 'card' && i.account_id === c.accountId)
        .flatMap(i => scheduleWithStatus(db, i, addDays(today, 1), c.nextStatementCloseDate, today).filter(o => o.status === 'upcoming').map(o => ({ ...o, cover: fundCover(i.id, o.date) })));
      const amt = r2(c.chargesSinceClose + cardBills.reduce((s, o) => s + o.amount, 0));
      if (amt <= 0) continue;
      for (const o of cardBills) if (o.cover) events.push({ date: c.followingDueDate, kind: 'fund', ...o.cover });
      events.push({ date: c.followingDueDate, amount: -amt, label: `${c.institution} ${c.name} payment (statement still open, so far)`, kind: 'card', estimate: true, accountId: c.accountId });
    }
  }

  events.sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const series = [];
  let bal = startBalance, i = 0, low = { date: today, balance: startBalance };
  for (let d = today; d <= end; d = addDays(d, 1)) {
    while (i < events.length && events[i].date === d) { bal = r2(bal + events[i].amount); events[i].balanceAfter = bal; i++; }
    series.push({ date: d, balance: bal });
    if (bal < low.balance) low = { date: d, balance: bal };
  }
  const nextIncome = events.find(e => e.kind === 'income' && e.date > today);
  const beforeNextIncome = nextIncome ? series.filter(s => s.date < nextIncome.date) : series;
  const lowBeforeIncome = beforeNextIncome.reduce((m, s) => (s.balance < m ? s.balance : m), startBalance);

  // Card balances already include charges a fund will pay for, so that money counts toward "after cards".
  const fundsToMove = r2(funds.filter(f => f.returnsToCash).reduce((s, f) => s + f.toMove, 0));
  const cardsOwed = r2(cardAccounts(db).reduce((s, c) => s + (c.current_balance || 0), 0));
  return {
    today, end, startBalance, events, series, lowest: low,
    nextIncome: nextIncome ? { date: nextIncome.date, label: nextIncome.label, amount: nextIncome.amount } : null,
    // What you could spend today without dipping below $0 before the next paycheck, if everything goes as scheduled.
    safeToSpendBeforeNextIncome: r2(Math.max(0, lowBeforeIncome)),
    cash: { accounts: cash.map(a => ({ id: a.id, name: a.name, institution: a.institution_name, balance: a.current_balance })),
      total: startBalance, cardsOwed, fundsToMove, reserved, afterCards: r2(startBalance - cardsOwed + fundsToMove) },
    cards,
  };
}

/** Upcoming + recent bills and income for the calendar list. */
function calendar(db, { from, to, today = todayStr() }) {
  const items = db.prepare(`SELECT r.*, a.name account_name, a.institution_name, a.type account_type FROM recurring r
    LEFT JOIN accounts a ON a.id = r.account_id WHERE r.active = 1`).all();
  const rows = [];
  for (const item of items) {
    for (const o of scheduleWithStatus(db, item, from, to, today)) {
      rows.push({ ...o, recurringId: item.id, name: item.name, direction: item.direction, payMethod: item.pay_method,
        account: item.account_name ? `${item.institution_name} · ${item.account_name}` : null, autopay: Boolean(item.autopay), category: item.category });
    }
  }
  for (const c of cardAccounts(db).map(c => cardStatus(db, c, today))) {
    if (!c.needsSetup && c.nextDueDate >= from && c.nextDueDate <= to) {
      rows.push({ date: c.nextDueDate, amount: c.amountDue, status: c.amountDue <= 0 ? 'paid' : 'upcoming', name: `${c.institution} ${c.name} payment`,
        direction: 'out', payMethod: 'cash', card: true, estimate: c.estimate, account: 'credit card' });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Income tracked individually by source. Each income category is a source (e.g. each person's paycheck,
 * side income, reimbursements). Shows received per month, the plan (budget) and, when the source has a
 * schedule, how many paydays are expected each month (e.g. three-paycheck months on a biweekly schedule).
 */
function incomeBySource(db, { months = 12, today = todayStr() } = {}) {
  const endYm = today.slice(0, 7);
  const ym = [];
  let y = +endYm.slice(0, 4), m = +endYm.slice(5);
  for (let k = 0; k < months; k++) { ym.unshift(`${y}-${pad(m)}`); if (--m < 1) { m = 12; y--; } }
  const from = `${ym[0]}-01`;
  const cats = db.prepare(`SELECT name, role FROM categories WHERE kind = 'income' AND (archived = 0 OR name IN
    (SELECT DISTINCT category FROM transactions WHERE date >= ? AND ${reportTx()})) ORDER BY sort, name`).all(from);
  const actual = db.prepare(`SELECT category, substr(date, 1, 7) ym, SUM(amount) total FROM transactions
    WHERE ${reportTx()} AND amount > 0 AND date >= ? GROUP BY category, ym`).all(from);
  const schedules = db.prepare(`SELECT * FROM recurring WHERE direction = 'in' AND active = 1`).all();
  const plan = db.prepare('SELECT category, month, amount FROM budgets').all();
  const nextYm = (() => { let [yy, mm] = endYm.split('-').map(Number); if (++mm > 12) { mm = 1; yy++; } return `${yy}-${pad(mm)}`; })();
  const sources = cats.map(c => {
    const byMonth = Object.fromEntries(ym.map(k => [k, 0]));
    for (const a of actual) if (a.category === c.name && a.ym in byMonth) byMonth[a.ym] = r2(a.total);
    const total = r2(Object.values(byMonth).reduce((s, v) => s + v, 0));
    const sched = schedules.find(s => s.category === c.name);
    const plannedFor = k => { const o = plan.find(p => p.category === c.name && p.month === k); const d = plan.find(p => p.category === c.name && p.month === null);
      return o ? o.amount : d ? d.amount : null; };
    const paydaysIn = k => sched ? occurrences(sched, `${k}-01`, `${k}-${pad(lastDay(+k.slice(0, 4), +k.slice(5)))}`).length : null;
    return {
      name: c.name, role: c.role, byMonth, total, monthlyAverage: r2(total / months),
      thisMonth: { month: endYm, received: byMonth[endYm], planned: plannedFor(endYm), paydays: paydaysIn(endYm),
        expectedFromSchedule: sched ? r2(paydaysIn(endYm) * expectedAmount(db, sched)) : null },
      nextMonth: { month: nextYm, planned: plannedFor(nextYm), paydays: paydaysIn(nextYm),
        expectedFromSchedule: sched ? r2(paydaysIn(nextYm) * expectedAmount(db, sched)) : null },
      schedule: sched ? { id: sched.id, frequency: sched.frequency, amount: expectedAmount(db, sched), activeMonths: sched.active_months } : null,
    };
  }).filter(s => s.total !== 0 || s.thisMonth.planned || s.schedule);
  return { months: ym, sources };
}

const normalizeDesc = s => String(s || '').toUpperCase().replace(/[#*]/g, ' ').replace(/\b[A-Z]*\d[\w-]*\b/g, ' ')
  .replace(/\b(POS|ACH|DEBIT|CREDIT|PURCHASE|PMT|PAYMENT|WEB|ID|PPD|CCD|RECURRING|AUTOPAY|ONLINE)\b/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * Look for recurring transactions not yet set up: the same merchant 3+ times in ~7 months, about a month
 * apart (or every two weeks), with similar amounts. Covers both bills (out) and income (in).
 */
function suggestRecurring(db, today = todayStr()) {
  const txs = db.prepare(`SELECT t.id, t.date, t.amount, t.description, t.merchant, t.account_id, t.category, c.kind,
      a.type account_type FROM transactions t JOIN categories c ON c.name = t.category JOIN accounts a ON a.id = t.account_id
    WHERE ${liveTx('t')} AND t.date >= ? AND c.kind != 'transfer' ORDER BY t.date`).all(addDays(today, -215));
  const existing = db.prepare('SELECT match_pattern FROM recurring WHERE match_pattern IS NOT NULL').all().map(r => r.match_pattern.toLowerCase());
  // Categories a bill or income source already tracks (by category, with no pattern) are covered.
  const coveredCats = new Set(db.prepare(`SELECT DISTINCT category FROM recurring WHERE category IS NOT NULL AND match_pattern IS NULL`).all().map(r => r.category));
  const CARD_PAYMENT = /\b(e-?payment|autopay|card ?payment|payment thank you|crd pmt|cc pmt)\b/i;
  const groups = new Map();
  for (const t of txs) {
    const key = `${t.amount > 0 ? 'in' : 'out'}|${t.account_id}|${(t.merchant ? t.merchant.toUpperCase() : normalizeDesc(t.description))}`;
    if (key.endsWith('|')) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const out = [];
  for (const [key, list] of groups) {
    if (list.length < 3) continue;
    const [direction, , name] = key.split('|');
    if (direction === 'out' && ['Groceries', 'Dining', 'Gas', 'Shopping'].includes(list[0].category)) continue;
    if (list.every(t => coveredCats.has(t.category))) continue;
    if (direction === 'out' && list[0].account_type !== 'credit' && CARD_PAYMENT.test(name)) continue; // the card panel handles these
    const gaps = list.slice(1).map((t, i) => daysBetween(list[i].date, t.date)).sort((a, b) => a - b);
    const median = gaps[Math.floor(gaps.length / 2)];
    const frequency = median >= 26 && median <= 35 ? 'monthly' : median >= 13 && median <= 16 ? (direction === 'in' ? 'biweekly' : null) : null;
    if (!frequency) continue;
    const amounts = list.map(t => Math.abs(t.amount));
    const avg = amounts.reduce((a, b) => a + b, 0) / amounts.length;
    const spread = Math.max(...amounts) - Math.min(...amounts);
    if (avg <= 0 || spread / avg > 0.35) continue;
    const pattern = (list[list.length - 1].merchant || name).toLowerCase();
    if (existing.some(p => pattern.includes(p) || p.includes(pattern))) continue;
    const last = list[list.length - 1];
    out.push({
      direction, name: name.replace(/\b\w/g, c => c).slice(0, 40), match_pattern: pattern, frequency,
      amount: r2(avg), amount_mode: spread / avg > 0.05 ? 'average' : 'fixed', anchor_date: last.date,
      account_id: last.account_id, pay_method: direction === 'out' && last.account_type === 'credit' ? 'card' : 'cash',
      category: last.category, occurrences: list.length, lastDate: last.date,
    });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

module.exports = {
  occurrences, scheduleWithStatus, cardStatus, projection, calendar, incomeBySource, suggestRecurring,
  cashAccounts, cardAccounts, FREQUENCIES, addDays,
};
