'use strict';

// Plaid personal_finance_category -> app category. Detailed codes are checked before primary codes.
const PFC_DETAILED = {
  INCOME_WAGES: 'Paycheck',
  INCOME_INTEREST_EARNED: 'Interest',
  INCOME_DIVIDENDS: 'Interest',
  LOAN_PAYMENTS_CREDIT_CARD_PAYMENT: 'Credit Card Payment',
  FOOD_AND_DRINK_GROCERIES: 'Groceries',
  TRANSPORTATION_GAS: 'Gas',
  RENT_AND_UTILITIES_RENT: 'Housing',
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'Housing',
  GENERAL_SERVICES_INSURANCE: 'Insurance',
  GENERAL_SERVICES_EDUCATION: 'Education',
  GOVERNMENT_AND_NON_PROFIT_DONATIONS: 'Gifts & Donations',
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: 'Taxes',
};
const PFC_PRIMARY = {
  INCOME: 'Other Income',
  TRANSFER_IN: 'Transfer',
  TRANSFER_OUT: 'Transfer',
  LOAN_PAYMENTS: 'Loans',
  BANK_FEES: 'Fees',
  ENTERTAINMENT: 'Entertainment',
  FOOD_AND_DRINK: 'Dining',
  GENERAL_MERCHANDISE: 'Shopping',
  HOME_IMPROVEMENT: 'Home',
  MEDICAL: 'Health',
  PERSONAL_CARE: 'Personal Care',
  GENERAL_SERVICES: 'Services',
  GOVERNMENT_AND_NON_PROFIT: 'Taxes',
  TRANSPORTATION: 'Transportation',
  TRAVEL: 'Travel',
  RENT_AND_UTILITIES: 'Utilities',
};

function pfcToCategory(pfc) {
  if (!pfc) return null;
  const detailed = pfc.detailed || '';
  const primary = pfc.primary || '';
  return PFC_DETAILED[detailed] || PFC_PRIMARY[primary] || null;
}

function compileRule(rule) {
  if (rule.match_type === 'regex') {
    try { return { ...rule, re: new RegExp(rule.pattern, 'i') }; } catch { return null; }
  }
  return { ...rule, needle: rule.pattern.toLowerCase() };
}

function loadRules(db) {
  // Higher priority first; among equals, the longer (more specific) pattern wins.
  return db.prepare('SELECT * FROM rules ORDER BY priority DESC, length(pattern) DESC, id ASC').all()
    .map(compileRule).filter(Boolean);
}

function matchRule(rules, text, amount) {
  const hay = (text || '').toLowerCase();
  const dir = amount === undefined || amount === null ? null : amount > 0 ? 'in' : 'out';
  for (const r of rules) {
    if (r.direction && dir && r.direction !== dir) continue;
    if (r.re ? r.re.test(text || '') : hay.includes(r.needle)) return r;
  }
  return null;
}

/**
 * Rules, Plaid-code mapping and the list of usable categories, loaded once per batch.
 * (Older call sites pass a plain rules array; that still works.)
 */
function loadContext(db) {
  return {
    rules: loadRules(db),
    map: Object.fromEntries(db.prepare('SELECT plaid_code, category FROM category_map').all().map(r => [r.plaid_code, r.category])),
    active: new Set(db.prepare('SELECT name FROM categories WHERE archived = 0').all().map(r => r.name)),
  };
}

/** Pick a category: your rules, then your Plaid-code mapping, then the built-in Plaid mapping, then Uncategorized. */
function categorize(ctx, tx) {
  if (Array.isArray(ctx)) ctx = { rules: ctx, map: {}, active: null };
  const text = [tx.merchant, tx.description].filter(Boolean).join(' | ');
  const rule = matchRule(ctx.rules, text, tx.amount);
  if (rule) return rule.category;
  let pfc = null;
  if (tx.plaid_category) { try { pfc = JSON.parse(tx.plaid_category); } catch { pfc = null; } }
  if (pfc) {
    const mapped = ctx.map[pfc.detailed] || ctx.map[pfc.primary];
    if (mapped) return mapped;
  }
  const builtIn = pfcToCategory(pfc);
  if (builtIn && (!ctx.active || ctx.active.has(builtIn))) return builtIn;
  return 'Uncategorized';
}

/** Re-run rules over every transaction whose category was not set by hand. Returns number changed. */
function reapplyRules(db) {
  const rules = loadContext(db);
  const rows = db.prepare('SELECT id, description, merchant, plaid_category, category, amount FROM transactions WHERE category_locked = 0').all();
  const upd = db.prepare('UPDATE transactions SET category = ? WHERE id = ?');
  let changed = 0;
  db.transaction(() => {
    for (const r of rows) {
      const c = categorize(rules, r);
      if (c !== r.category) { upd.run(c, r.id); changed++; }
    }
  })();
  return changed;
}

module.exports = { categorize, loadRules, loadContext, matchRule, reapplyRules, pfcToCategory };
