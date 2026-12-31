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
 * If the vault is an account of its own (track_account), the ledger isn't used: the vault is the account's real
 * balance, and deposits and withdrawals are its real transactions.
 *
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

const GRACE = 7;       // days a deposit can be early, or late before it's called missing
const MOVE_AHEAD = 14; // days the money can leave the vault before the charge posts

const accountOf = (db, fund) => (fund.account_id ? db.prepare('SELECT * FROM accounts WHERE id = ?').get(fund.account_id) : null);
const isTracked = (db, fund) => Boolean(fund.track_account) && (accountOf(db, fund)?.current_balance ?? null) !== null;

/** The vault account's posted transactions after `from`, sorted into deposits, interest, money out and direct payments. */
function accountActivity(db, fund, from) {
  return db.prepare(`SELECT t.id, t.date, t.amount, t.description, t.category, c.kind FROM transactions t JOIN categories c ON c.name = t.category
    WHERE ${liveTx('t')} AND t.pending = 0 AND t.account_id = ? AND t.date > ? ORDER BY t.date, t.id`).all(fund.account_id, from).map(t => {
    const moved = t.kind === 'transfer' || t.category === 'Uncategorized';
    const type = t.category === fund.category ? 'payment'
      : t.amount > 0 ? (moved || (t.kind === 'income' && !/interest|dividend|bonus/i.test(t.category)) ? 'deposit' : 'interest')
      : moved ? 'out' : 'other';
    return { ...t, type };
  });
}

/** Money that left the vault, split into what covered charges already made (or about to be) and plain withdrawals. */
function moneyOut(db, fund, asOf) {
  const opening = openingOf(db, fund);
  const charges = db.prepare(`SELECT date, -amount amt FROM transactions WHERE ${reportTx()} AND category = ? AND account_id != ? AND date > ? AND date <= ?`)
    .all(fund.category, fund.account_id, opening.date, asOf);
  let covered = 0;
  const outs = accountActivity(db, fund, opening.date).filter(t => t.type === 'out' && t.date <= asOf).map(t => {
    const charged = charges.filter(c => c.date <= cashflow.addDays(t.date, MOVE_AHEAD)).reduce((s, c) => s + c.amt, 0);
    const forBill = r2(Math.min(-t.amount, Math.max(0, charged - covered)));
    covered += forBill;
    return { ...t, forBill, withdrawn: r2(-t.amount - forBill) };
  });
  return { outs, covered: r2(covered), charged: r2(charges.reduce((s, c) => s + c.amt, 0)) };
}

function trackedBalances(db, fund, asOf) {
  const later = db.prepare(`SELECT IFNULL(SUM(amount), 0) s FROM transactions WHERE ${liveTx()} AND pending = 0 AND account_id = ? AND date > ?`).get(fund.account_id, asOf).s;
  const vault = r2(accountOf(db, fund).current_balance - later), { covered, charged } = moneyOut(db, fund, asOf);
  const waiting = Math.max(0, charged - covered); // charged, but the money hasn't left the vault
  return { vault, available: r2(vault - waiting), spent: charged, toMove: r2(Math.max(0, Math.min(vault, waiting))) };
}

/** Which real deposit filled each month's plan. Oldest unfilled month first, within a window around its date. */
function depositSchedule(db, fund, today) {
  const opening = openingOf(db, fund), months = [];
  for (let ym = opening.date.slice(0, 7); ym <= nextMonth(today.slice(0, 7)); ym = nextMonth(ym)) {
    const date = contributionDate(fund, ym);
    if (date > opening.date) months.push({ month: ym, date, received: 0, on: null });
  }
  const filled = m => m.received >= fund.monthly_amount * 0.5;
  for (const t of accountActivity(db, fund, opening.date)) {
    if (t.type !== 'deposit' || t.date > today) continue;
    const m = months.find(x => !filled(x) && t.date >= cashflow.addDays(x.date, -GRACE) && t.date <= cashflow.addDays(x.date, 21));
    if (m) { m.received = r2(m.received + t.amount); m.on = t.date; }
  }
  return months.map(m => ({ ...m, filled: filled(m) }));
}

/** The latest deposit that should have happened: received, waiting (give it a few days, or a sync), or missing. */
function lastDeposit(db, fund, today) {
  const m = depositSchedule(db, fund, today).filter(x => x.date <= today).pop();
  if (!m) return null;
  const asOf = accountOf(db, fund).balance_updated_at, due = cashflow.addDays(m.date, GRACE);
  const status = m.filled ? 'received' : today <= due || (asOf && asOf.slice(0, 10) < due) ? 'waiting' : 'missing';
  return { ...m, status };
}

/** Money put in, moved out and spent, up to and including `asOf`. */
function balances(db, fund, asOf) {
  if (isTracked(db, fund)) return trackedBalances(db, fund, asOf);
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
  if (isTracked(db, fund)) return;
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
  if (isTracked(db, fund)) {
    const early = depositSchedule(db, fund, today).find(m => m.date > today && m.filled); // already made
    if (early) deposits.splice(deposits.indexOf(early.date), 1);
    if (lastDeposit(db, fund, today)?.status === 'waiting') deposits.unshift(cashflow.addDays(today, 1)); // still on its way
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
    const inCashAccount = cashIds.has(f.account_id), tracked = isTracked(db, f);
    if (tracked) {
      const outs = new Map(moneyOut(db, f, today).outs.map(o => [o.id, o]));
      f.lastDeposit = lastDeposit(db, f, today);
      f.activity = accountActivity(db, f, openingOf(db, f).date).filter(t => t.date <= today).reverse()
        .map(t => ({ date: t.date, amount: t.amount, description: t.description, type: t.type === 'out' && outs.get(t.id)?.forBill > 0 ? 'moved' : t.type }));
    }
    return { ...f, tracked, ...b, ...outlook(db, f, b.available, today), inCashAccount,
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
    let setAside = row ? row.amount : inOpening ? f.monthly_amount : 0, planned = row ? row.amount : f.monthly_amount;
    if (isTracked(db, f)) {
      planned = f.monthly_amount;
      setAside = realSetAside(db, f, month, today);
    }
    const uncovered = r2(Math.max(0, -end) - Math.max(0, -before));
    out[f.category] = { id: f.id, name: f.name, planned, setAside, balance: end, uncovered, counted: r2(setAside + uncovered) };
  }
  return out;
}

/** Real deposits in a month, less money taken back out for something else. */
function realSetAside(db, fund, month, today) {
  const inMonth = t => t.date.slice(0, 7) === month && t.date <= today;
  const put = accountActivity(db, fund, cashflow.addDays(`${month}-01`, -1)).filter(t => t.type === 'deposit' && inMonth(t)).reduce((s, t) => s + t.amount, 0);
  // Recent money out may be for a charge that hasn't posted yet.
  const took = moneyOut(db, fund, today).outs.filter(t => inMonth(t) && t.date <= cashflow.addDays(today, -MOVE_AHEAD)).reduce((s, t) => s + t.withdrawn, 0);
  return r2(put - took);
}

/** Stop using the account's real numbers, but keep what they said: write them into the ledger and go on from there. */
function stopTracking(db, id, today = todayStr()) {
  const f = db.prepare('SELECT * FROM funds WHERE id = ?').get(id);
  db.transaction(() => {
    if (isTracked(db, f)) {
      const opening = openingOf(db, f), now = balances(db, f, today), { covered } = moneyOut(db, f, today);
      const add = db.prepare('INSERT INTO fund_entries (fund_id, date, kind, amount, month) VALUES (?, ?, ?, ?, ?)');
      const months = [];
      for (let ym = opening.date.slice(0, 7); ym <= today.slice(0, 7); ym = nextMonth(ym)) {
        const d = contributionDate(f, ym);
        if (d > opening.date && d <= today) months.push([ym, d, realSetAside(db, f, ym, today)]);
      }
      db.prepare(`DELETE FROM fund_entries WHERE fund_id = ? AND kind != 'opening'`).run(id);
      for (const [ym, d, amount] of months) add.run(id, d, 'contribution', amount, ym);
      if (covered > 0) add.run(id, today, 'release', covered, null);
      db.prepare('UPDATE funds SET track_account = 0 WHERE id = ?').run(id);
      const diff = r2(now.available - balances(db, { ...f, track_account: 0 }, today).available);
      if (diff) add.run(id, today, 'adjust', diff, null);
    }
    db.prepare('UPDATE funds SET track_account = 0 WHERE id = ?').run(id);
  })();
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

module.exports = { listFunds, fundsForMonth, syncFund, stopTracking, release, setVaultBalance };
