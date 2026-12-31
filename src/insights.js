'use strict';
/*
 * Plain-language insights about your budget, computed from your own transactions every time.
 * Each insight: { level: 'alert' | 'warn' | 'info' | 'good', title, detail, link }
 */
const { budgetReport, monthAdd } = require('./reports');
const cashflow = require('./cashflow');
const { reportTx } = require('./db');
const { listFunds } = require('./funds');

const r2 = n => Math.round((n || 0) * 100) / 100;
const fmtDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const money = n => `$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const mName = ym => MONTHS[+ym.slice(5) - 1];
const todayStr = () => new Date().toISOString().slice(0, 10);
const roundUp50 = n => Math.ceil(n / 50) * 50;

function insights(db, { today = todayStr() } = {}) {
  const out = [];
  const month = today.slice(0, 7);
  const dim = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate();
  const frac = +today.slice(8) / dim;
  const cur = budgetReport(db, month, { today });
  const past = [1, 2, 3].map(k => budgetReport(db, monthAdd(month, -k), { today }));
  const funds = listFunds(db, { today });
  const fundCats = new Set(funds.map(f => f.category));
  const hasHistory = past.some(p => p.totalSpent > 0);
  const billCats = new Set(db.prepare(`SELECT DISTINCT category FROM recurring WHERE direction = 'out' AND active = 1 AND category IS NOT NULL`).all().map(r => r.category));

  // This month: over budget, and on pace to go over (variable categories only).
  for (const r of cur.rows) {
    if (r.fund) continue; // checked below
    if (r.available === null || (r.available <= 0 && !r.rolloverOn)) continue;
    const cap = r.available; // includes any rollover
    if (r.spent > cap) {
      out.push({ level: 'alert', title: `${r.category} is ${money(r.spent - cap)} over budget`,
        detail: `${money(r.spent)} spent of ${cap < 0 ? '−' : ''}${money(cap)} in ${mName(month)}.`, link: `#transactions?category=${encodeURIComponent(r.category)}` });
    } else if (!billCats.has(r.category) && frac >= 0.2 && frac < 0.95 && r.spent / frac > cap * 1.1) {
      out.push({ level: 'warn', title: `${r.category} is on pace to go over`,
        detail: `${money(r.spent)} spent ${Math.round(frac * 100)}% of the way through ${mName(month)}; at this pace ≈ ${money(r.spent / frac)} vs ${money(cap)} budget. ${money(cap - r.spent)} left.`,
        link: `#transactions?category=${encodeURIComponent(r.category)}` });
    }
  }

  if (hasHistory) {
    // Budgets that don't match reality, over the last 3 full months.
    const cats = new Set(past.flatMap(p => p.rows.map(r => r.category)));
    const under = [];
    for (const cat of cats) {
      if (fundCats.has(cat)) continue;
      const rows = past.map(p => p.rows.find(r => r.category === cat)).filter(Boolean);
      const budgeted = rows.filter(r => r.budget > 0);
      if (budgeted.length < 2) continue;
      const avg = r2(rows.reduce((s, r) => s + r.spent, 0) / 3);
      const over = budgeted.filter(r => r.spent > r.budget * 1.05).length;
      const budget = budgeted[0].budget;
      if (over >= 2 && !billCats.has(cat)) {
        out.push({ level: 'warn', title: `${cat}: over budget in ${over} of the last 3 months`,
          detail: `Averaging ${money(avg)}/month against a ${money(budget)} budget. Either a realistic budget is about ${money(roundUp50(avg))}, or this is the category to rein in.`,
          link: '#budgets' });
      } else if (budget >= 150 && !billCats.has(cat) && past.every(p => p.totalSpent > 0) && budgeted.every(r => r.spent < r.budget * 0.6)
        && !out.some(i => i.title.startsWith(`${cat} is`))) {
        under.push({ cat, avg, budget, spare: budget - avg });
      }
    }
    // One combined note, biggest gaps first, so a quiet quarter doesn't flood the list.
    if (under.length) {
      under.sort((a, b) => b.spare - a.spare);
      const spare = under.reduce((s, u) => s + u.spare, 0);
      out.push({ level: 'info', title: `${under.length === 1 ? under[0].cat + ' has' : under.length + ' categories have'} run well under budget`,
        detail: under.slice(0, 6).map(u => `${u.cat} ${money(u.avg)}/mo vs ${money(u.budget)}`).join(', ')
          + `${under.length > 6 ? ', …' : ''}. About ${money(spare)} a month could be reassigned (or it's a yearly cost that hasn't hit yet).`, link: '#budgets' });
    }
    // Spending in categories with no budget.
    const last = past[0];
    const unbudgeted = last.rows.filter(r => r.budget === null && r.spent >= 50).sort((a, b) => b.spent - a.spent);
    if (unbudgeted.length) {
      out.push({ level: 'info', title: `${money(unbudgeted.reduce((s, r) => s + r.spent, 0))} of ${mName(last.month)} spending had no budget`,
        detail: unbudgeted.slice(0, 5).map(r => `${r.category} ${money(r.spent)}`).join(', ') + '. Give these a budget, even a small one, so they stop being surprises.', link: '#budgets' });
    }
    // Last full month: income − spending.
    if (last.income.totalActual > 0 || last.totalSpent > 0) {
      const net = r2(last.income.totalActual - last.totalSpent);
      out.push({ level: net >= 0 ? 'good' : 'warn',
        title: net >= 0 ? `${mName(last.month)}: ${money(net)} more came in than went out` : `${mName(last.month)}: spent ${money(net)} more than came in`,
        detail: `Income ${money(last.income.totalActual)} (planned ${money(last.income.totalPlanned)}), spending${funds.length ? ' and set-asides' : ''} ${money(last.totalSpent)} (planned ${money(last.totalBudget)}).`, link: '#budgets' });
    }
  }

  // Set-aside funds.
  for (const f of funds) {
    if (f.toMove > 0) {
      out.push({ level: 'warn', title: `Move ${money(f.toMove)} out of your ${f.name} vault`,
        detail: `The bill has been paid, so this money is free to ${f.returnsToCash ? 'move to checking and pay the card' : 'use'}. It's marked done when the transfer shows up${f.tracked ? '' : ', or mark it yourself'}.`, link: '#goals' });
    }
    if (f.lastDeposit && f.lastDeposit.status === 'missing') {
      const d = f.lastDeposit;
      out.push({ level: 'warn', title: `No ${f.name} deposit seen since ${fmtDay(d.date)}`,
        detail: d.received > 0 ? `Only ${money(d.received)} of ${money(f.monthly_amount)} has reached ${f.account_name}.` : `${money(f.monthly_amount)} was planned, but nothing has reached ${f.account_name}. If you did move it, check that the transaction is categorized as a transfer.`, link: '#goals' });
    }
    if (f.available < 0) {
      out.push({ level: 'alert', title: `${f.name} fund came up ${money(f.available)} short`, detail: 'More was spent than had been set aside. The next deposits make up the difference.', link: '#goals' });
    }
    if (f.shortfall) {
      const s = f.shortfall;
      out.push({ level: 'warn', title: `${f.name} fund will be ${money(s.amount)} short on ${fmtDay(s.date)}`,
        detail: f.suggestedMonthly ? `Add ${money(f.topUp)} once, or set aside ${money(f.suggestedMonthly)}/month instead of ${money(f.monthly_amount)}.` : `No deposits are left before then, so add ${money(f.topUp)} yourself.`, link: '#goals' });
    } else if (f.nextBill && f.nextBill.date <= cashflow.addDays(today, 30)) {
      out.push({ level: 'good', title: `${f.nextBill.name} (${money(f.nextBill.amount)}) is covered`, detail: `Due ${fmtDay(f.nextBill.date)}, paid from your ${f.name} fund.`, link: '#goals' });
    }
    if (f.misfiled) {
      out.push({ level: 'warn', title: `Is this your ${f.name} payment?`,
        detail: `${f.misfiled.description} (${money(f.misfiled.amount)}, ${f.misfiled.date}) is filed under ${f.misfiled.category}. Change it to ${f.category} so the fund counts it.`,
        link: `#transactions?category=${encodeURIComponent(f.misfiled.category)}` });
    }
  }
  // The vaults can't hold more than the savings account they're in.
  for (const id of new Set(funds.map(f => f.account_id).filter(Boolean))) {
    const inIt = funds.filter(f => f.account_id === id), total = r2(inIt.reduce((s, f) => s + f.vault, 0)), bal = inIt[0].account_balance;
    if (bal !== null && total > bal + 1) {
      out.push({ level: 'warn', title: `${inIt[0].account_name} holds less than your set-aside funds`,
        detail: `Funds add up to ${money(total)}, but the account has ${money(bal)}. Check what each vault really holds and update it.`, link: '#goals' });
    }
  }

  // Reimbursable spending vs reimbursements received (last 90 days).
  const reimb = db.prepare(`SELECT c.role, SUM(t.amount) total FROM transactions t JOIN categories c ON c.name = t.category
    WHERE ${reportTx('t')} AND t.date >= date(?, '-90 day') AND c.role IN ('reimbursable', 'reimbursement') GROUP BY c.role`).all(today);
  const spentR = -(reimb.find(r => r.role === 'reimbursable')?.total || 0), gotR = reimb.find(r => r.role === 'reimbursement')?.total || 0;
  if (spentR - gotR > 50) {
    out.push({ level: 'info', title: `About ${money(spentR - gotR)} in reimbursable spending isn't reimbursed yet`,
      detail: `Last 90 days: ${money(spentR)} spent on reimbursable items, ${money(gotR)} reimbursed. Worth checking for receipts you haven't submitted.`, link: '#transactions' });
  }

  // Subscriptions: annual renewals and new ones.
  const subCat = db.prepare(`SELECT name FROM categories WHERE kind = 'expense' AND archived = 0 AND name LIKE '%subscri%'`).get()?.name;
  if (subCat) {
    const subs = db.prepare(`SELECT date, -amount amt, COALESCE(merchant, description) who FROM transactions
      WHERE ${reportTx()} AND category = ? AND amount < 0 AND date >= date(?, '-13 month') ORDER BY date`).all(subCat, today);
    const byWho = new Map();
    for (const s of subs) { const k = s.who.toLowerCase().replace(/[^a-z ]/g, '').trim().split(' ').slice(0, 2).join(' '); if (!byWho.has(k)) byWho.set(k, []); byWho.get(k).push(s); }
    const annual = [], fresh = [];
    for (const [, list] of byWho) {
      const big = list.filter(s => s.amt >= 50);
      if (big.length === 1 && list.length <= 2) annual.push(big[0]);
      if (list[0].date >= monthAdd(month, -1) + '-01' && list.length <= 2 && hasHistory) fresh.push(list[0]);
    }
    if (annual.length) {
      out.push({ level: 'info', title: `${annual.length} yearly subscription charge(s): ${money(annual.reduce((s, a) => s + a.amt, 0))} a year`,
        detail: annual.map(a => `${a.who} ${money(a.amt)} (${mName(a.date.slice(0, 7))})`).join(', ') + `. These land in one month and blow that month's budget. Set aside about ${money(annual.reduce((s, a) => s + a.amt, 0) / 12)}/month, or add them as yearly bills.`,
        link: '#recurring' });
    }
    if (fresh.length) {
      out.push({ level: 'info', title: `New subscription(s) since last month`, detail: fresh.map(a => `${a.who} ${money(a.amt)}`).join(', ') + '. Still want them?', link: `#transactions?category=${encodeURIComponent(subCat)}` });
    }
  }

  // Income: extra paydays and no-paycheck months coming up.
  const inc = cashflow.incomeBySource(db, { today });
  for (const s of inc.sources) {
    if (!s.schedule) continue;
    const nm = s.nextMonth;
    if (s.schedule.frequency === 'biweekly' && nm.paydays === 3) {
      out.push({ level: 'good', title: `${mName(nm.month)} has 3 paydays from ${s.name}`,
        detail: `About ${money(s.schedule.amount)} more than a usual month. Decide now where the extra goes (savings, a bill, the summer cushion).`, link: '#income' });
    }
    if (nm.paydays === 0 && s.schedule.frequency !== 'irregular') {
      out.push({ level: 'warn', title: `No ${s.name} paycheck expected in ${mName(nm.month)}`,
        detail: `${money(s.schedule.amount)} less income than a normal month. Make sure the cushion is set aside.`, link: '#income' });
    }
  }

  // Cash flow: card payments and the lowest projected balance.
  const proj = cashflow.projection(db, { days: 45, today });
  if (proj.lowest.balance < 0) {
    out.push({ level: 'alert', title: `Spending cash is projected to go negative on ${fmtDay(proj.lowest.date)}`,
      detail: `Lowest projected balance −${money(proj.lowest.balance)} after scheduled bills and card payments. Move money in before then.`, link: '#forecast' });
  } else if (proj.startBalance > 0 && proj.lowest.balance < Math.max(500, proj.startBalance * 0.1)) {
    out.push({ level: 'warn', title: `Checking gets thin around ${proj.lowest.date}`,
      detail: `Projected low point ${money(proj.lowest.balance)}.`, link: '#forecast' });
  }
  const soon = proj.events.filter(e => e.kind === 'card' && e.date <= cashflow.addDays(today, 7) && !/still open/.test(e.label));
  for (const e of soon) out.push({ level: 'info', title: `${e.label.replace(' payment', '')} payment due ${e.date}`, detail: `About ${money(-e.amount)} (estimated from your statement).`, link: '#forecast' });

  const unc = db.prepare(`SELECT COUNT(*) n FROM transactions WHERE ${reportTx()} AND category = 'Uncategorized' AND date >= date(?, '-60 day')`).get(today).n;
  if (unc) out.push({ level: 'info', title: `${unc} transaction(s) need a category`, detail: 'Budgets are only as accurate as the categories.', link: '#transactions?category=Uncategorized' });

  const order = { alert: 0, warn: 1, good: 2, info: 3 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

module.exports = { insights };
