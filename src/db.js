'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DEFAULT_CATEGORIES = [
  // [name, kind]  kind: income | expense | transfer (transfers are excluded from spending and income)
  ['Paycheck', 'income'],
  ['Bank Bonus', 'income'],
  ['Interest', 'income'],
  ['Other Income', 'income'],
  ['Transfer', 'transfer'],
  ['Credit Card Payment', 'transfer'],
  ['Housing', 'expense'],
  ['Utilities', 'expense'],
  ['Groceries', 'expense'],
  ['Dining', 'expense'],
  ['Gas', 'expense'],
  ['Transportation', 'expense'],
  ['Shopping', 'expense'],
  ['Health', 'expense'],
  ['Personal Care', 'expense'],
  ['Entertainment', 'expense'],
  ['Subscriptions', 'expense'],
  ['Travel', 'expense'],
  ['Kids', 'expense'],
  ['Education', 'expense'],
  ['Gifts & Donations', 'expense'],
  ['Insurance', 'expense'],
  ['Home', 'expense'],
  ['Services', 'expense'],
  ['Loans', 'expense'],
  ['Fees', 'expense'],
  ['Taxes', 'expense'],
  ['Uncategorized', 'expense'],
];

const DEFAULT_SETTINGS = {
  // Months (1-12) in which a paycheck is expected. Teacher 10-month schedule: no July/August.
  pay_months: '1,2,3,4,5,6,9,10,11,12',
  // Month the income year starts (7 = July, so the year runs July-June like a school year).
  income_year_start_month: '7',
  // monthly | semimonthly | biweekly
  pay_frequency: 'monthly',
  // monthly: day of month (use 31 for "last day"); semimonthly: two days "15,31"; biweekly: an anchor payday YYYY-MM-DD
  pay_day: '31',
  // Production Items created outside this app (e.g. Plaid Quickstart or Dashboard tests) that still count toward the cap.
  slots_used_elsewhere: '0',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

-- Every Plaid Item ever created in this environment. Rows are never deleted, because
-- removing an Item does not free a Trial slot. status: active | login_required | removed | duplicate_discarded
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  plaid_item_id TEXT UNIQUE,
  access_token TEXT,
  institution_id TEXT,
  institution_name TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  cursor TEXT,
  error TEXT,
  link_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES items(id),
  plaid_account_id TEXT UNIQUE,
  source TEXT NOT NULL,                 -- plaid | csv
  name TEXT NOT NULL,
  official_name TEXT,
  institution_name TEXT,
  mask TEXT,
  type TEXT,                            -- depository | credit | loan | investment | other
  subtype TEXT,
  owner TEXT,
  is_churn INTEGER NOT NULL DEFAULT 0,
  current_balance REAL,
  available_balance REAL,
  balance_updated_at TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- amount is signed: positive = money in, negative = money out.
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  source TEXT NOT NULL,                 -- plaid | csv
  plaid_transaction_id TEXT UNIQUE,
  import_hash TEXT UNIQUE,
  date TEXT NOT NULL,
  amount REAL NOT NULL,
  description TEXT NOT NULL,
  merchant TEXT,
  plaid_category TEXT,
  category TEXT NOT NULL DEFAULT 'Uncategorized',
  category_locked INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  duplicate_of INTEGER REFERENCES transactions(id),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_account_date ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);

CREATE TABLE IF NOT EXISTS categories (name TEXT PRIMARY KEY, kind TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL,
  match_type TEXT NOT NULL DEFAULT 'contains',   -- contains | regex
  category TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- month NULL = default for every month; 'YYYY-MM' = override for that month.
CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY,
  category TEXT NOT NULL,
  month TEXT,
  amount REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_cat_month ON budgets(category, IFNULL(month, ''));

-- CSV column mapping remembered per bank (bank_key = lowercased institution name).
CREATE TABLE IF NOT EXISTS csv_profiles (
  bank_key TEXT PRIMARY KEY,
  header_signature TEXT,
  mapping TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Recurring money: bills going out (direction 'out') and income sources coming in (direction 'in').
CREATE TABLE IF NOT EXISTS recurring (
  id INTEGER PRIMARY KEY,
  direction TEXT NOT NULL DEFAULT 'out',      -- out | in
  name TEXT NOT NULL,
  amount REAL,                                -- expected amount, positive
  amount_mode TEXT NOT NULL DEFAULT 'fixed',  -- fixed | average (of the last 3 matched transactions)
  frequency TEXT NOT NULL DEFAULT 'monthly',  -- weekly | biweekly | semimonthly | monthly | quarterly | semiannual | yearly
  anchor_date TEXT NOT NULL,                  -- any one real due date / payday; the schedule is built from it
  second_day INTEGER,                         -- semimonthly: the other day of the month (e.g. 15 and 31)
  active_months TEXT NOT NULL DEFAULT '1,2,3,4,5,6,7,8,9,10,11,12',
  account_id INTEGER REFERENCES accounts(id), -- paid from / deposited into
  pay_method TEXT NOT NULL DEFAULT 'cash',    -- out only: cash (drafts from a bank account) | card (charged to a credit card)
  category TEXT,
  match_pattern TEXT,                         -- description contains… (to mark paid / received)
  autopay INTEGER NOT NULL DEFAULT 0,
  owner TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Plaid category code (detailed like FOOD_AND_DRINK_GROCERIES, or primary like FOOD_AND_DRINK) -> your category.
CREATE TABLE IF NOT EXISTS category_map (plaid_code TEXT PRIMARY KEY, category TEXT NOT NULL);

-- Set-aside funds: money saved monthly for an occasional bill. See src/funds.js.
CREATE TABLE IF NOT EXISTS funds (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL UNIQUE,              -- the spending category this fund pays for
  account_id INTEGER REFERENCES accounts(id), -- savings account that holds the vault
  monthly_amount REAL NOT NULL,
  contribution_day INTEGER NOT NULL DEFAULT 1,
  from_cash INTEGER NOT NULL DEFAULT 1,       -- the monthly amount leaves spending cash
  to_cash INTEGER NOT NULL DEFAULT 1,         -- the money returns to spending cash once the bill is charged
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS fund_entries (
  id INTEGER PRIMARY KEY,
  fund_id INTEGER NOT NULL REFERENCES funds(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- opening | contribution | adjust | release
  amount REAL NOT NULL,
  month TEXT,                                 -- contributions only: YYYY-MM, at most one per month
  transaction_id INTEGER,                     -- release matched to this transfer
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (fund_id, month)
);

CREATE TABLE IF NOT EXISTS bonuses (
  id INTEGER PRIMARY KEY,
  bank TEXT NOT NULL,
  owner TEXT,
  account_id INTEGER REFERENCES accounts(id),
  bonus_amount REAL,
  dd_required_total REAL,
  dd_required_count INTEGER,
  requirements TEXT,
  opened_date TEXT,
  deadline_date TEXT,
  min_open_days INTEGER,
  bonus_posted_date TEXT,
  closed_date TEXT,
  status TEXT NOT NULL DEFAULT 'planned',
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);
  seed(db);
  return db;
}

/** Add columns introduced after the first release to existing databases. */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name));
  const add = (name, def) => { if (!cols.has(name)) db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${def}`); };
  add('statement_close_day', 'INTEGER');   // credit cards: day the statement closes
  add('payment_due_day', 'INTEGER');       // credit cards: day the payment is due
  add('pay_from_account_id', 'INTEGER');   // credit cards: checking account that pays it
  add('counts_as_cash', 'INTEGER');        // NULL = automatic (checking yes, savings/churn no)
  const addTo = (table, name, def) => {
    const c = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(x => x.name));
    if (!c.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  addTo('categories', 'archived', 'INTEGER NOT NULL DEFAULT 0'); // hidden from pickers (replaced by your own categories)
  addTo('categories', 'role', 'TEXT');                           // reimbursable | reimbursement | NULL
  addTo('rules', 'direction', 'TEXT');                           // in | out | NULL (both)
  addTo('recurring', 'end_date', 'TEXT');
}

function seed(db) {
  const insCat = db.prepare('INSERT OR IGNORE INTO categories (name, kind, sort) VALUES (?, ?, ?)');
  DEFAULT_CATEGORIES.forEach(([name, kind], i) => insCat.run(name, kind, i));
  const insSet = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSet.run(k, v);
}

function getSettings(db) {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

/** Daily SQLite backups into <dataDir>/backups, keeping the newest `keep`. */
async function backupDb(db, dataDir, envName, keep = 14) {
  const dir = path.join(dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const dest = path.join(dir, `budget-${envName}-${stamp}.db`);
  await db.backup(dest);
  const mine = fs.readdirSync(dir).filter(f => f.startsWith(`budget-${envName}-`) && f.endsWith('.db')).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - keep))) fs.unlinkSync(path.join(dir, old));
  return dest;
}

/** Income categories that are paychecks: the built-in "Paycheck" plus any income source marked as a paycheck. */
function paycheckCategories(db) {
  return db.prepare(`SELECT name FROM categories WHERE kind = 'income' AND (role = 'paycheck' OR name = 'Paycheck')`).all().map(r => r.name);
}
const inList = names => `(${names.map(n => `'${String(n).replace(/'/g, "''")}'`).join(',') || "''"})`;

module.exports = { paycheckCategories, inList, openDb, getSettings, setSetting, backupDb, DEFAULT_CATEGORIES };
