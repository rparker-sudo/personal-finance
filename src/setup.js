'use strict';
/*
 * One-time setup of your own categories, budgets, income sources and rules.
 *
 * Put a budget-setup.json in the data/ folder (which is never committed) and start the app: it is applied
 * once and renamed to budget-setup.applied-<date>.json. After that, everything is managed in the app.
 *
 * Format:
 * {
 *   "expenseCategories": [{ "name": "Groceries", "budget": 1000, "monthBudgets": { "2026-11": 1200 }, "role": null }],
 *   "incomeSources": [{ "name": "My paycheck", "budget": 6000, "role": "paycheck" | "reimbursement" | null,
 *                       "kind": "income" | "transfer",
 *                       "schedule": { "frequency": "monthly", "anchor_date": "2026-11-30", "amount": 6000,
 *                                     "active_months": "1,2,3,4,5,6,9,10,11,12" } }],
 *   "rules": [{ "pattern": "\\bcostco\\b", "match_type": "regex", "category": "Groceries", "direction": "out" }],
 *   "archiveUnused": true
 * }
 */
const fs = require('fs');
const path = require('path');
const { reapplyRules } = require('./categorize');
const { todayStr } = require('./dates');

// Plaid category codes -> your categories, chosen by keywords in your category names.
const PFC_KEYWORDS = [
  [['FOOD_AND_DRINK_GROCERIES'], /grocer/i],
  [['FOOD_AND_DRINK_FAST_FOOD', 'FOOD_AND_DRINK_COFFEE', 'FOOD_AND_DRINK_RESTAURANT', 'FOOD_AND_DRINK_VENDING_MACHINES',
    'FOOD_AND_DRINK_OTHER_FOOD_AND_DRINK', 'FOOD_AND_DRINK'], /fast food|dining|restaurant|eating out|take ?out/i],
  [['TRANSPORTATION_GAS'], /^gas|gas\/|fuel|charging/i],
  [['TRANSPORTATION_PARKING'], /parking/i],
  [['TRANSPORTATION_TOLLS'], /toll/i],
  [['GENERAL_SERVICES_AUTOMOTIVE', 'TRANSPORTATION'], /car maint|auto|vehicle/i],
  [['LOAN_PAYMENTS_CAR_PAYMENT'], /car pay|auto loan|car loan/i],
  [['LOAN_PAYMENTS_MORTGAGE_PAYMENT', 'RENT_AND_UTILITIES_RENT'], /mortgage|\brent\b/i],
  [['RENT_AND_UTILITIES_GAS_AND_ELECTRICITY'], /electric/i],
  [['RENT_AND_UTILITIES_INTERNET_AND_CABLE'], /internet|cable|wifi/i],
  [['RENT_AND_UTILITIES_WATER', 'RENT_AND_UTILITIES_SEWAGE_AND_WASTE_MANAGEMENT'], /water|trash|sewer/i],
  [['RENT_AND_UTILITIES_TELEPHONE'], /phone|cell|mobile/i],
  [['GENERAL_SERVICES_INSURANCE'], /insurance/i],
  [['MEDICAL'], /medical|health|doctor/i],
  [['PERSONAL_CARE_HAIR_AND_BEAUTY', 'PERSONAL_CARE'], /hair|beauty|personal/i],
  [['ENTERTAINMENT_TV_AND_MOVIES', 'ENTERTAINMENT_MUSIC_AND_AUDIO', 'PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS'], /subscri|streaming/i],
  [['ENTERTAINMENT'], /entertain/i],
  [['GENERAL_MERCHANDISE'], /shopping/i],
  [['HOME_IMPROVEMENT'], /^home|house/i],
  [['GENERAL_SERVICES_CHILDCARE', 'GENERAL_SERVICES_EDUCATION'], /preschool|child ?care|daycare|tuition|school/i],
  [['GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT'], /tax/i],
  [['TRAVEL'], /travel|vacation|trip/i],
  [['BANK_FEES'], /fee/i],
];
const KEEP = new Set(['Uncategorized', 'Bank Bonus', 'Transfer', 'Credit Card Payment']);

/** Point Plaid's category codes at matching categories of yours (only codes not already mapped). */
function mapPlaidCodes(db, overwrite = false) {
  const names = db.prepare(`SELECT name FROM categories WHERE kind = 'expense' AND archived = 0 ORDER BY sort, name`).all().map(r => r.name);
  let n = 0;
  for (const [codes, re] of PFC_KEYWORDS) {
    const target = names.find(x => re.test(x));
    if (!target) continue;
    for (const code of codes) {
      const sql = overwrite
        ? 'INSERT INTO category_map (plaid_code, category) VALUES (?, ?) ON CONFLICT(plaid_code) DO UPDATE SET category = excluded.category'
        : 'INSERT OR IGNORE INTO category_map (plaid_code, category) VALUES (?, ?)';
      n += db.prepare(sql).run(code, target).changes;
    }
  }
  return n;
}

function applySetup(db, setup) {
  const report = { categories: 0, archived: [], budgets: 0, sources: 0, rules: 0, plaidMapped: 0 };
  db.transaction(() => {
    const upsert = db.prepare(`INSERT INTO categories (name, kind, sort, archived, role) VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(name) DO UPDATE SET kind = excluded.kind, sort = excluded.sort, archived = 0, role = excluded.role`);
    const setBudget = (cat, month, amount) => {
      db.prepare(`DELETE FROM budgets WHERE category = ? AND IFNULL(month, '') = IFNULL(?, '')`).run(cat, month);
      // A default of 0 means "no budget"; a month override of 0 means "nothing planned this month".
      if (amount !== null && amount !== undefined && (Number(amount) > 0 || (month && Number(amount) === 0))) {
        db.prepare('INSERT INTO budgets (category, month, amount) VALUES (?, ?, ?)').run(cat, month, Number(amount));
        report.budgets++;
      }
    };
    const yours = new Set();
    (setup.expenseCategories || []).forEach((c, i) => {
      upsert.run(c.name, 'expense', i, c.role || null); yours.add(c.name); report.categories++;
      setBudget(c.name, null, c.budget);
      for (const [m, a] of Object.entries(c.monthBudgets || {})) setBudget(c.name, m, a);
    });
    (setup.incomeSources || []).forEach((c, i) => {
      upsert.run(c.name, c.kind === 'transfer' ? 'transfer' : 'income', 200 + i, c.role || null); yours.add(c.name); report.categories++;
      if (c.kind !== 'transfer') {
        setBudget(c.name, null, c.budget);
        for (const [m, a] of Object.entries(c.monthBudgets || {})) setBudget(c.name, m, a);
      }
      const s = c.schedule;
      if (s && !db.prepare(`SELECT 1 FROM recurring WHERE direction = 'in' AND category = ?`).get(c.name)) {
        db.prepare(`INSERT INTO recurring (direction, name, amount, amount_mode, frequency, anchor_date, active_months, category, owner)
          VALUES ('in', ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.name, s.amount ?? c.budget ?? 0, s.amount_mode || 'average', s.frequency || 'monthly',
          s.anchor_date, s.active_months || '1,2,3,4,5,6,7,8,9,10,11,12', c.name, c.owner || null);
        report.sources++;
      }
    });
    if (setup.archiveUnused !== false && yours.size) {
      for (const c of db.prepare('SELECT name, kind FROM categories WHERE archived = 0').all()) {
        if (!yours.has(c.name) && !KEEP.has(c.name) && c.kind !== 'transfer') {
          db.prepare('UPDATE categories SET archived = 1 WHERE name = ?').run(c.name);
          report.archived.push(c.name);
        }
      }
    }
    const existing = new Set(db.prepare('SELECT lower(pattern) p FROM rules').all().map(r => r.p));
    for (const r of setup.rules || []) {
      if (!r.pattern || !r.category || existing.has(r.pattern.toLowerCase())) continue;
      if (r.match_type === 'regex') { try { new RegExp(r.pattern); } catch { continue; } }
      db.prepare('INSERT INTO rules (pattern, match_type, category, priority, direction) VALUES (?, ?, ?, ?, ?)')
        .run(r.pattern, r.match_type || 'contains', r.category, r.priority || 0, r.direction || null);
      existing.add(r.pattern.toLowerCase());
      report.rules++;
    }
    report.plaidMapped = mapPlaidCodes(db, true);
    report.recategorized = reapplyRules(db);
  })();
  return report;
}

/** Apply data/budget-setup.json if present, then rename it so it only runs once. */
function applySetupFileIfPresent(db, dataDir, log = console.log) {
  const file = path.join(dataDir, 'budget-setup.json');
  if (!fs.existsSync(file)) return null;
  const setup = JSON.parse(fs.readFileSync(file, 'utf8'));
  const report = applySetup(db, setup);
  fs.renameSync(file, path.join(dataDir, `budget-setup.applied-${todayStr()}.json`));
  log(`Applied budget-setup.json: ${report.categories} categories, ${report.budgets} budgets, ${report.sources} income schedules, ` +
    `${report.rules} rules; archived ${report.archived.length} starter categories; ${report.recategorized} transactions recategorized.`);
  return report;
}

module.exports = { applySetup, applySetupFileIfPresent, mapPlaidCodes };
