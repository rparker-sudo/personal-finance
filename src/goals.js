'use strict';
/* Goals: saving toward something, or paying a debt down. */
const r2 = n => Math.round((n || 0) * 100) / 100;
const todayStr = () => new Date().toISOString().slice(0, 10);

function addMonths(date, n) {
  const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/** Month-by-month payoff at a fixed payment. months is null when the payment never covers the interest. */
function payoff(balance, apr, payment) {
  if (balance <= 0) return { months: 0, interest: 0 };
  const rate = (apr || 0) / 1200;
  if (!payment || payment <= balance * rate) return { months: null, interest: null };
  let months = 0, interest = 0;
  while (balance > 0.005 && months < 1200) {
    const i = balance * rate;
    interest += i;
    balance = balance + i - Math.min(payment, balance + i);
    months++;
  }
  return balance > 0.005 ? { months: null, interest: null } : { months, interest: r2(interest) };
}

function describe(g, today) {
  if (g.kind === 'paydown') {
    const owed = r2(Math.max(0, g.account_balance || 0));
    const start = Math.max(g.start_balance || 0, owed);
    const plan = payoff(owed, g.apr, g.monthly || g.min_payment);
    const min = g.min_payment && g.monthly > g.min_payment ? payoff(owed, g.apr, g.min_payment) : null;
    return { owed, paid: r2(start - owed), start: r2(start), progress: start > 0 ? (start - owed) / start : 1,
      status: owed <= 0 ? 'done' : !(g.monthly || g.min_payment) ? 'no_plan' : plan.months === null ? 'at_risk' : 'on_track',
      months: plan.months, interest: plan.interest, doneBy: plan.months ? addMonths(today, plan.months) : null,
      interestSaved: min && min.interest !== null && plan.interest !== null ? r2(min.interest - plan.interest) : null };
  }
  const saved = r2(g.use_balance ? Math.max(0, g.account_balance || 0) : g.contributed);
  const target = g.target_amount || 0, left = r2(Math.max(0, target - saved));
  // Contributions left before the target date, counting this month.
  const monthsLeft = g.target_date ? (+g.target_date.slice(0, 4) - +today.slice(0, 4)) * 12 + (+g.target_date.slice(5, 7) - +today.slice(5, 7)) + 1 : null;
  const needed = monthsLeft === null ? null : r2(left / Math.max(1, monthsLeft));
  const plan = g.monthly || 0;
  let status = 'no_plan';
  if (target > 0 && left <= 0) status = 'done';
  else if (g.target_date && g.target_date < today) status = 'at_risk';
  else if (needed !== null && plan > 0) status = plan >= needed * 1.1 ? 'ahead' : plan >= needed - 0.01 ? 'on_track' : 'at_risk';
  return { saved, left, progress: target > 0 ? Math.min(1, Math.max(0, saved / target)) : null, neededPerMonth: needed, status,
    doneBy: left > 0 && plan > 0 ? addMonths(today, Math.ceil(left / plan) - 1) : null };
}

function goalList(db, today = todayStr()) {
  const goals = db.prepare(`SELECT g.*, a.name account_name, a.institution_name, a.current_balance account_balance,
      (SELECT IFNULL(SUM(amount), 0) FROM goal_contributions c WHERE c.goal_id = g.id) contributed
    FROM goals g LEFT JOIN accounts a ON a.id = g.account_id ORDER BY g.kind DESC, g.id`).all()
    .map(g => ({ ...g, contributed: r2(g.contributed), ...describe(g, today),
      contributions: db.prepare('SELECT * FROM goal_contributions WHERE goal_id = ? ORDER BY date DESC, id DESC').all(g.id) }));
  // Money promised to goals can't exceed what the account holds.
  const accounts = {};
  for (const g of goals) if (g.kind === 'save' && g.account_id) {
    const a = accounts[g.account_id] ||= { id: g.account_id, name: `${g.institution_name} · ${g.account_name}`, balance: r2(g.account_balance), allocated: 0 };
    a.allocated = r2(a.allocated + g.saved);
  }
  for (const f of require('./funds').listFunds(db, { today })) if (f.account_id) {
    const a = accounts[f.account_id] ||= { id: f.account_id, name: `${f.institution_name} · ${f.account_name}`, balance: r2(f.account_balance), allocated: 0 };
    a.allocated = r2(a.allocated + f.vault);
  }
  return { goals, accounts: Object.values(accounts).map(a => ({ ...a, available: r2(a.balance - a.allocated) })) };
}

module.exports = { goalList, payoff };
