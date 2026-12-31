'use strict';
/*
 * Set-aside funds (sinking funds): money saved monthly for a bill that comes once or twice a year.
 *
 * A fund is tied to one spending category. Banks don't report the balance of a vault/bucket inside a
 * savings account, so the fund keeps its own ledger (fund_entries) and you can correct it at any time:
 *   opening       what the vault held at the end of the opening date
 *   contribution  the monthly amount, posted automatically on its day (one row per month; editable)
 *   adjust        a correction, from "the vault actually holds $X"
 *   release       vault money moved out to cover a charge already made (by hand, or matched to a transfer)
 *
 * Two different numbers come out of it:
 *   vault      what should physically be in the vault: money in − money moved out
 *   available  what's left for future bills: money in − spending in the category
 * Between charging the bill to a card and moving the money, vault > available. That gap is `toMove`.
 */
const cashflow = require('./cashflow');
const { liveTx, reportTx } = require('./db');

const pad = n => String(n).padStart(2, '0');
const r2 = n => Math.round((n || 0) * 100) / 100;
const todayStr = () => new Date().toISOString().slice(0, 10);
const monthEnd = ym => `${ym}-${pad(new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5), 0)).getUTCDate())}`;
const nextMonth = ym => { let [y, m] = ym.split('-').map(Number); if (++m > 12) { m = 1; y++; } return `${y}-${pad(m)}`; };
const contributionDate = (fund, ym) => { const end = monthEnd(ym), d = `${ym}-${pad(fund.contribution_day)}`; return d > end ? end : d; };

const openingOf = (db, fund) => db.prepare(`SELECT * FROM fund_entries WHERE fund_id = ? AND kind = 'opening'`).get(fund.id);

/** Money put in, moved out and spent, up to and including `asOf`. */
function balances(db, fund, asOf) {
  const e = db.prepare(`SELECT IFNULL(SUM(CASE WHEN kind = 'release' THEN 0 ELSE amount END), 0) putIn,
      IFNULL(SUM(CASE WHEN kind = 'release' THEN amount ELSE 0 END), 0) released
    FROM fund_entries WHERE fund_id = ? AND date <= ?`).get(fund.id, asOf);
  const opening = openingOf(db, fund);
  const s = db.prepare(`SELECT IFNULL(-SUM(amount), 0) spent, IFNULL(-SUM(CASE WHEN account_id = ? THEN amount ELSE 0 END), 0) direct
    FROM transactions WHERE ${reportTx()} AND category = ? AND date > ? AND date <= ?`)
    .get(fund.account_id, fund.category, opening.date, asOf);
  // Spending straight from the savings account has already left it, so there is nothing to move.
  const vault = r2(e.putIn - e.released - s.direct), available = r2(e.putIn - s.spent);
  return { vault, available, spent: r2(s.spent), toMove: r2(Math.max(0, vault - Math.max(0, available))) };
}

/** Post contributions that have come due, and match transfers out of savings to charges waiting on them. */
function syncFund(db, fund, today) {
  const opening = openingOf(db, fund);
  const ins = db.prepare(`INSERT OR IGNORE INTO fund_entries (fund_id, date, kind, amount, month) VALUES (?, ?, 'contribution', ?, ?)`);
  for (let ym = opening.date.slice(0, 7); ym <= today.slice(0, 7); ym = nextMonth(ym)) {
    const d = contributionDate(fund, ym);
    if (d > opening.date && d <= today) ins.run(fund.id, d, fund.monthly_amount, ym);
  }
  if (!fund.account_id || balances(db, fund, today).toMove <= 0) return;
  const charges = db.prepare(`SELECT date, -amount amt FROM transactions WHERE ${reportTx()} AND category = ? AND amount < 0
    AND date > ? AND date BETWEEN ? AND ? AND account_id != ? ORDER BY date`)
    .all(fund.category, opening.date, cashflow.addDays(today, -120), today, fund.account_id);
  if (!charges.length) return;
  // The transfer can come a few days before the charge posts.
  const transfers = db.prepare(`SELECT t.id, t.date, -t.amount amt FROM transactions t JOIN categories c ON c.name = t.category
    WHERE ${liveTx('t')} AND t.pending = 0 AND c.kind = 'transfer' AND t.account_id = ? AND t.amount < 0
      AND t.date > ? AND t.date BETWEEN ? AND ? AND t.id NOT IN (SELECT transaction_id FROM fund_entries WHERE transaction_id IS NOT NULL)
    ORDER BY t.date`).all(fund.account_id, opening.date, cashflow.addDays(charges[0].date, -7), today);
  for (const t of transfers) {
    const { toMove } = balances(db, fund, today);
    if (toMove <= 0) break;
    const near = charges.some(c => Math.abs(c.amt - t.amt) < 0.01 && t.date >= cashflow.addDays(c.date, -7));
    if (Math.abs(t.amt - toMove) <= 1 || (near && t.amt <= toMove + 0.01)) {
      db.prepare(`INSERT INTO fund_entries (fund_id, date, kind, amount, transaction_id) VALUES (?, ?, 'release', ?, ?)`)
        .run(fund.id, t.date, Math.min(t.amt, toMove), t.id);
    }
  }
}

/** Unpaid bills in the fund's category over the next 13 months, and whether the fund will cover each one. */
function outlook(db, fund, available, today) {
  const end = cashflow.addDays(today, 396);
  const items = db.prepare(`SELECT * FROM recurring WHERE direction = 'out' AND active = 1 AND category = ?`).all(fund.category);
  const due = items.flatMap(item => cashflow.scheduleWithStatus(db, item, cashflow.addDays(today, -10), end, today)
    .filter(o => o.status === 'upcoming' || o.status === 'late')
    .map(o => ({ date: o.date < today ? today : o.date, amount: o.amount, name: item.name, recurringId: item.id, payMethod: item.pay_method, accountId: item.account_id })))
    .sort((a, b) => a.date.localeCompare(b.date));
  const deposits = [];
  for (let ym = today.slice(0, 7); ym <= end.slice(0, 7); ym = nextMonth(ym)) {
    const d = contributionDate(fund, ym);
    if (d > today && d <= end) deposits.push(d);
  }
  let billed = 0, needed = 0, topUp = 0, shortfall = null;
  const bills = due.map(b => {
    const count = deposits.filter(d => d <= b.date).length;
    const before = r2(available + count * fund.monthly_amount - billed);
    billed += b.amount;
    const short = r2(b.amount - before);
    if (short > 0 && !shortfall) shortfall = { date: b.date, name: b.name, amount: short, depositsLeft: count };
    topUp = Math.max(topUp, short);
    if (count) needed = Math.max(needed, (billed - available) / count);
    return { ...b, savedByThen: before, covered: r2(Math.min(b.amount, Math.max(0, before))) };
  });
  return { hasBill: items.length > 0, bills, nextBill: bills[0] || null, shortfall,
    // A one-time deposit that covers every bill at the current monthly amount. Uneven gaps between bills need one.
    topUp: r2(topUp),
    // Lowest monthly amount that covers every bill on time (when a deposit still falls before the first one).
    suggestedMonthly: shortfall && shortfall.depositsLeft && needed > 0 ? Math.ceil(needed) : null,
    deposits };
}

/** A payment that matches the fund's bill but is filed under another category, so the fund never sees it. */
function misfiled(db, fund, today) {
  const opening = openingOf(db, fund);
  for (const item of db.prepare(`SELECT * FROM recurring WHERE direction = 'out' AND active = 1 AND category = ? AND match_pattern IS NOT NULL`).all(fund.category)) {
    for (const o of cashflow.scheduleWithStatus(db, item, cashflow.addDays(today, -60), cashflow.addDays(today, 45), today)) {
      if (!o.transaction || o.transaction.date <= opening.date) continue;
      const t = db.prepare('SELECT id, date, amount, description, category, is_split FROM transactions WHERE id = ?').get(o.transaction.id);
      if (!t.is_split && t.category !== fund.category) return t;
    }
  }
  return null;
}

/** All funds with their current numbers. Also brings each ledger up to date. */
function listFunds(db, { today = todayStr() } = {}) {
  const cashIds = new Set(cashflow.cashAccounts(db).map(a => a.id));
  return db.prepare(`SELECT f.*, a.name account_name, a.institution_name, a.current_balance account_balance FROM funds f
    LEFT JOIN accounts a ON a.id = f.account_id ORDER BY f.name`).all().map(f => {
    db.transaction(() => syncFund(db, f, today))();
    const b = balances(db, f, today);
    // If the vault's account counts as spending cash, the vault is carved out of it and every move touches cash.
    const inCashAccount = cashIds.has(f.account_id);
    return { ...f, ...b, ...outlook(db, f, b.available, today), inCashAccount,
      drawsFromCash: inCashAccount || Boolean(f.from_cash), returnsToCash: inCashAccount || Boolean(f.to_cash),
      openingDate: openingOf(db, f).date, misfiled: misfiled(db, f, today),
      entries: db.prepare('SELECT * FROM fund_entries WHERE fund_id = ? ORDER BY date DESC, id DESC').all(f.id) };
  });
}

/**
 * How each fund looks in one month's budget. The month's cost is what you set aside, not the bill itself:
 * counted = contribution + any spending the fund couldn't cover. Over time this adds up to actual spending.
 */
function fundsForMonth(db, month, today = todayStr()) {
  const out = {};
  for (const f of db.prepare('SELECT * FROM funds').all()) {
    db.transaction(() => syncFund(db, f, today))();
    const opening = openingOf(db, f), start = opening.date.slice(0, 7);
    if (month < start) continue; // before the fund existed: an ordinary budget
    const row = db.prepare(`SELECT amount FROM fund_entries WHERE fund_id = ? AND kind = 'contribution' AND month = ?`).get(f.id, month);
    const inOpening = month === start && contributionDate(f, month) <= opening.date; // already in the opening balance
    const end = balances(db, f, monthEnd(month)).available;
    const before = month === start ? Math.min(0, opening.amount) : balances(db, f, cashflow.addDays(`${month}-01`, -1)).available;
    const setAside = row ? row.amount : inOpening ? f.monthly_amount : 0;
    const uncovered = r2(Math.max(0, -end) - Math.max(0, -before));
    out[f.category] = { id: f.id, name: f.name, planned: row ? row.amount : f.monthly_amount, setAside, balance: end, uncovered, counted: r2(setAside + uncovered) };
  }
  return out;
}

/** Record that vault money was moved out to cover charges already made. */
function release(db, id, amount, today = todayStr()) {
  const f = db.prepare('SELECT * FROM funds WHERE id = ?').get(id);
  const { toMove } = balances(db, f, today);
  const amt = Math.min(toMove, amount ?? toMove);
  if (amt > 0) db.prepare(`INSERT INTO fund_entries (fund_id, date, kind, amount) VALUES (?, ?, 'release', ?)`).run(id, today, r2(amt));
}

/** "The vault actually holds $X." A drop first counts as moving money for charges already made. */
function setVaultBalance(db, id, actual, today = todayStr()) {
  const f = db.prepare('SELECT * FROM funds WHERE id = ?').get(id);
  db.transaction(() => {
    syncFund(db, f, today);
    const drop = r2(balances(db, f, today).vault - actual);
    if (drop > 0) release(db, id, drop, today);
    const diff = r2(actual - balances(db, f, today).vault);
    if (diff) db.prepare(`INSERT INTO fund_entries (fund_id, date, kind, amount) VALUES (?, ?, 'adjust', ?)`).run(id, today, diff);
  })();
}

module.exports = { listFunds, fundsForMonth, syncFund, release, setVaultBalance };
