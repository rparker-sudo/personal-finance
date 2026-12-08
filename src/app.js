'use strict';
const path = require('path');
const express = require('express');
const { getSettings, setSetting, backupDb } = require('./db');
const { slotStatus, precheckInstitutionName } = require('./slots');
const csv = require('./csv');
const { importCsvTransactions } = require('./ledger');
const { reapplyRules, loadRules, categorize } = require('./categorize');
const reports = require('./reports');

const bankKey = s => String(s || '').trim().toLowerCase();
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isMonth = s => typeof s === 'string' && /^\d{4}-\d{2}$/.test(s);
const bad = msg => Object.assign(new Error(msg), { status: 400 });

function createApp({ db, config, plaid }) {
  const app = express();
  app.disable('x-powered-by');

  // Only answer requests addressed to this machine (blocks DNS-rebinding attacks from web pages).
  app.use((req, res, next) => {
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return res.status(403).send('Forbidden');
    next();
  });
  // State-changing API calls must carry a custom header. Another website can't add one to a
  // cross-origin request without a CORS preflight, and this server never approves preflights.
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.get('X-Budget-App') !== '1') return res.status(403).json({ error: 'Missing X-Budget-App header' });
    next();
  });
  app.use(express.json({ limit: '25mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  const h = fn => (req, res, next) => Promise.resolve(fn(req, res)).then(d => { if (!res.headersSent) res.json(d ?? { ok: true }); }).catch(next);

  // ---- Status / settings ----
  app.get('/api/status', h(() => ({
    env: config.plaidEnv, plaidConfigured: config.plaidConfigured, slots: slotStatus(db, config), settings: getSettings(db),
  })));
  app.put('/api/settings', h(req => {
    const allowed = ['pay_months', 'income_year_start_month', 'pay_frequency', 'pay_day', 'slots_used_elsewhere'];
    for (const [k, v] of Object.entries(req.body || {})) if (allowed.includes(k)) setSetting(db, k, v);
    return getSettings(db);
  }));
  app.post('/api/backup', h(async () => ({ file: path.basename(await backupDb(db, config.dataDir, config.plaidEnv)) })));

  // ---- Plaid ----
  app.post('/api/plaid/precheck', h(req => ({ slots: slotStatus(db, config), matches: precheckInstitutionName(db, req.body.institutionName) })));
  app.post('/api/plaid/link-token', h(async req => ({ linkToken: await plaid.createLinkToken({ itemId: req.body.itemId }) })));
  app.post('/api/plaid/exchange', h(async req => {
    if (!req.body.publicToken) throw bad('publicToken required');
    return plaid.exchangePublicToken(req.body.publicToken, req.body.metadata || {});
  }));
  app.post('/api/plaid/repaired/:id', h(async req => { plaid.markRepaired(+req.params.id); return plaid.syncItem(+req.params.id); }));
  app.post('/api/plaid/sync', h(async () => ({ results: await plaid.syncAll() })));
  app.post('/api/plaid/items/:id/sync', h(async req => plaid.syncItem(+req.params.id)));
  app.post('/api/plaid/items/:id/remove', h(async req => { await plaid.removeItem(+req.params.id); }));
  app.post('/api/plaid/sandbox-item', h(async () => plaid.sandboxCreateTestItem()));
  app.get('/api/plaid/items', h(() => db.prepare(`SELECT id, institution_name, institution_id, status, error, created_at, last_synced_at,
      (SELECT COUNT(*) FROM accounts a WHERE a.item_id = items.id) account_count FROM items ORDER BY id`).all()));

  // ---- Accounts ----
  app.get('/api/accounts', h(() => db.prepare(`SELECT a.*, i.status item_status,
      (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id AND t.duplicate_of IS NULL) tx_count,
      (SELECT MAX(date) FROM transactions t WHERE t.account_id = a.id) last_tx_date,
      (SELECT 1 FROM csv_profiles p WHERE p.bank_key = lower(trim(a.institution_name))) has_csv_profile
    FROM accounts a LEFT JOIN items i ON i.id = a.item_id ORDER BY a.source DESC, a.is_churn, a.institution_name, a.name`).all()));
  app.post('/api/accounts', h(req => {
    const b = req.body || {};
    if (!b.name || !b.institution_name) throw bad('Name and bank are required');
    const info = db.prepare(`INSERT INTO accounts (source, name, institution_name, mask, type, owner, is_churn, current_balance, balance_updated_at)
      VALUES ('csv', ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END)`)
      .run(b.name, b.institution_name, b.mask || null, b.type || 'depository', b.owner || null, b.is_churn ? 1 : 0,
        b.current_balance ?? null, b.current_balance ?? null);
    return { id: Number(info.lastInsertRowid) };
  }));
  app.put('/api/accounts/:id', h(req => {
    const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(+req.params.id);
    if (!a) throw bad('Unknown account');
    const b = req.body || {};
    const fields = { owner: b.owner, is_churn: b.is_churn === undefined ? undefined : (b.is_churn ? 1 : 0), hidden: b.hidden === undefined ? undefined : (b.hidden ? 1 : 0) };
    if (a.source === 'csv') Object.assign(fields, { name: b.name, institution_name: b.institution_name, mask: b.mask, type: b.type });
    if (a.source === 'csv' && b.current_balance !== undefined) {
      fields.current_balance = b.current_balance === '' || b.current_balance === null ? null : Number(b.current_balance);
      fields.balance_updated_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
    }
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) db.prepare(`UPDATE accounts SET ${k} = ? WHERE id = ?`).run(v, a.id);
  }));
  app.delete('/api/accounts/:id', h(req => {
    const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(+req.params.id);
    if (!a || a.source !== 'csv') throw bad('Only CSV accounts can be deleted (Plaid accounts can be hidden)');
    db.transaction(() => {
      db.prepare('UPDATE bonuses SET account_id = NULL WHERE account_id = ?').run(a.id);
      db.prepare('UPDATE transactions SET duplicate_of = NULL WHERE duplicate_of IN (SELECT id FROM transactions WHERE account_id = ?)').run(a.id);
      db.prepare('DELETE FROM transactions WHERE account_id = ?').run(a.id);
      db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
    })();
  }));

  // ---- CSV import ----
  function accountOr400(id) {
    const a = db.prepare('SELECT * FROM accounts WHERE id = ?').get(+id);
    if (!a) throw bad('Choose an account');
    return a;
  }
  app.post('/api/csv/preview', h(req => {
    const a = accountOr400(req.body.accountId);
    const rows = csv.parseCsv(req.body.text);
    if (!rows.length) throw bad('That file has no rows');
    const headerRow = csv.detectHeaderRow(rows);
    const headers = rows[headerRow];
    const sig = csv.headerSignature(headers);
    let saved = db.prepare('SELECT * FROM csv_profiles WHERE bank_key = ?').get(bankKey(a.institution_name));
    let savedFrom = saved ? 'bank' : null;
    if (!saved) { saved = db.prepare('SELECT * FROM csv_profiles WHERE header_signature = ?').get(sig); if (saved) savedFrom = `same columns as ${saved.bank_key}`; }
    const mapping = saved ? { ...JSON.parse(saved.mapping), headerRow: null } : csv.suggestMapping(headers);
    return { headers, headerRow, sample: rows.slice(headerRow + 1, headerRow + 11), mapping, savedFrom, rowCount: rows.length - headerRow - 1 };
  }));
  app.post('/api/csv/import', h(req => {
    const a = accountOr400(req.body.accountId);
    const mapping = req.body.mapping;
    if (!mapping || mapping.date < 0 || mapping.description < 0) throw bad('Map the date and description columns');
    if (mapping.amountMode === 'split' ? (mapping.debit < 0 && mapping.credit < 0) : mapping.amount < 0) throw bad('Map the amount column(s)');
    const parsed = csv.rowsToTransactions(req.body.text, mapping, a.id);
    if (req.body.dryRun) return { preview: parsed.transactions.slice(0, 15), count: parsed.transactions.length, errors: parsed.errors.slice(0, 20) };
    const result = importCsvTransactions(db, a.id, parsed.transactions);
    if (req.body.remember !== false) {
      db.prepare(`INSERT INTO csv_profiles (bank_key, header_signature, mapping, updated_at) VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(bank_key) DO UPDATE SET header_signature = excluded.header_signature, mapping = excluded.mapping, updated_at = excluded.updated_at`)
        .run(bankKey(a.institution_name), csv.headerSignature(parsed.headers), JSON.stringify({ ...mapping, headerRow: null }));
    }
    if (a.source === 'csv' && parsed.lastBalance !== null) {
      db.prepare(`UPDATE accounts SET current_balance = ?, balance_updated_at = datetime('now') WHERE id = ?`)
        .run(a.type === 'credit' ? Math.abs(parsed.lastBalance) : parsed.lastBalance, a.id);
    }
    return { ...result, skippedLines: parsed.errors.length, errors: parsed.errors.slice(0, 20) };
  }));
  app.get('/api/csv/profiles', h(() => db.prepare('SELECT bank_key, updated_at FROM csv_profiles ORDER BY bank_key').all()));
  app.delete('/api/csv/profiles/:key', h(req => { db.prepare('DELETE FROM csv_profiles WHERE bank_key = ?').run(req.params.key); }));

  // ---- Transactions ----
  app.get('/api/transactions', h(req => {
    const q = req.query, where = [], args = [];
    if (q.showDuplicates !== '1') where.push('t.duplicate_of IS NULL');
    if (q.accountId) { where.push('t.account_id = ?'); args.push(+q.accountId); }
    if (q.category) { where.push('t.category = ?'); args.push(q.category); }
    if (isMonth(q.month)) { where.push('substr(t.date, 1, 7) = ?'); args.push(q.month); }
    if (q.search) { where.push('(t.description LIKE ? OR t.merchant LIKE ? OR t.notes LIKE ?)'); const s = `%${q.search}%`; args.push(s, s, s); }
    const limit = Math.min(parseInt(q.limit || '500', 10) || 500, 5000);
    const sql = `SELECT t.*, a.name account_name, a.institution_name, a.mask FROM transactions t JOIN accounts a ON a.id = t.account_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.date DESC, t.id DESC LIMIT ${limit}`;
    return db.prepare(sql).all(...args);
  }));
  app.put('/api/transactions/:id', h(req => {
    const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(+req.params.id);
    if (!t) throw bad('Unknown transaction');
    const b = req.body || {};
    let ruleId = null;
    if (b.category !== undefined) {
      if (!db.prepare('SELECT 1 FROM categories WHERE name = ?').get(b.category)) throw bad('Unknown category');
      db.prepare('UPDATE transactions SET category = ?, category_locked = 1 WHERE id = ?').run(b.category, t.id);
      if (b.createRule && b.rulePattern) {
        ruleId = Number(db.prepare('INSERT INTO rules (pattern, match_type, category) VALUES (?, ?, ?)').run(String(b.rulePattern).trim(), 'contains', b.category).lastInsertRowid);
        reapplyRules(db);
      }
    }
    if (b.notes !== undefined) db.prepare('UPDATE transactions SET notes = ? WHERE id = ?').run(b.notes, t.id);
    if (b.unlock) {
      db.prepare('UPDATE transactions SET category_locked = 0, category = ? WHERE id = ?').run(categorize(loadRules(db), t), t.id);
    }
    if (b.notDuplicate) db.prepare('UPDATE transactions SET duplicate_of = NULL WHERE id = ?').run(t.id);
    return { ok: true, ruleId };
  }));

  // ---- Categories & rules ----
  app.get('/api/categories', h(() => db.prepare('SELECT * FROM categories ORDER BY kind, sort, name').all()));
  app.post('/api/categories', h(req => {
    const { name, kind } = req.body || {};
    if (!name || !['income', 'expense', 'transfer'].includes(kind)) throw bad('Name and kind (income/expense/transfer) required');
    db.prepare('INSERT INTO categories (name, kind, sort) VALUES (?, ?, 100)').run(String(name).trim(), kind);
  }));
  app.get('/api/rules', h(() => db.prepare('SELECT * FROM rules ORDER BY priority DESC, length(pattern) DESC, id').all()));
  app.post('/api/rules', h(req => {
    const { pattern, category, match_type = 'contains', priority = 0 } = req.body || {};
    if (!pattern || !category) throw bad('Pattern and category required');
    if (match_type === 'regex') { try { new RegExp(pattern); } catch { throw bad('Invalid regular expression'); } }
    const id = Number(db.prepare('INSERT INTO rules (pattern, match_type, category, priority) VALUES (?, ?, ?, ?)').run(pattern.trim(), match_type, category, +priority || 0).lastInsertRowid);
    return { id, changed: reapplyRules(db) };
  }));
  app.put('/api/rules/:id', h(req => {
    const { pattern, category, match_type, priority } = req.body || {};
    db.prepare(`UPDATE rules SET pattern = COALESCE(?, pattern), category = COALESCE(?, category), match_type = COALESCE(?, match_type),
      priority = COALESCE(?, priority) WHERE id = ?`).run(pattern ?? null, category ?? null, match_type ?? null, priority ?? null, +req.params.id);
    return { changed: reapplyRules(db) };
  }));
  app.delete('/api/rules/:id', h(req => { db.prepare('DELETE FROM rules WHERE id = ?').run(+req.params.id); return { changed: reapplyRules(db) }; }));
  app.post('/api/rules/reapply', h(() => ({ changed: reapplyRules(db) })));

  // ---- Budgets ----
  app.get('/api/budgets', h(req => reports.budgetReport(db, isMonth(req.query.month) ? req.query.month : new Date().toISOString().slice(0, 7))));
  app.put('/api/budgets', h(req => {
    const { category, month = null, amount } = req.body || {};
    if (!category || (month !== null && !isMonth(month))) throw bad('category and optional YYYY-MM month required');
    const del = db.prepare('DELETE FROM budgets WHERE category = ? AND IFNULL(month, \'\') = IFNULL(?, \'\')');
    del.run(category, month);
    if (amount !== null && amount !== '' && amount !== undefined) db.prepare('INSERT INTO budgets (category, month, amount) VALUES (?, ?, ?)').run(category, month, Number(amount));
  }));

  // ---- Reports ----
  app.get('/api/overview', h(() => reports.overview(db)));
  app.get('/api/income', h(() => reports.incomeReport(db)));

  // ---- Bonus tracker ----
  const BONUS_FIELDS = ['bank', 'owner', 'account_id', 'bonus_amount', 'dd_required_total', 'dd_required_count', 'requirements',
    'opened_date', 'deadline_date', 'min_open_days', 'bonus_posted_date', 'closed_date', 'status', 'notes'];
  function cleanBonus(b) {
    const out = {};
    for (const f of BONUS_FIELDS) {
      if (b[f] === undefined) continue;
      let v = b[f] === '' ? null : b[f];
      if (f.endsWith('_date') && v !== null && !isDate(v)) throw bad(`${f} must be YYYY-MM-DD`);
      if (['bonus_amount', 'dd_required_total'].includes(f) && v !== null) v = Number(v);
      if (['dd_required_count', 'min_open_days', 'account_id'].includes(f) && v !== null) v = parseInt(v, 10);
      if (f === 'status' && !reports.BONUS_STATUSES.includes(v)) throw bad('Unknown status');
      out[f] = v;
    }
    return out;
  }
  app.get('/api/bonuses', h(() => reports.bonusList(db)));
  app.post('/api/bonuses', h(req => {
    const b = cleanBonus(req.body || {});
    if (!b.bank) throw bad('Bank is required');
    const cols = Object.keys(b);
    return { id: Number(db.prepare(`INSERT INTO bonuses (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => b[c])).lastInsertRowid) };
  }));
  app.put('/api/bonuses/:id', h(req => {
    const b = cleanBonus(req.body || {});
    const cols = Object.keys(b);
    if (cols.length) db.prepare(`UPDATE bonuses SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => b[c]), +req.params.id);
  }));
  app.delete('/api/bonuses/:id', h(req => { db.prepare('DELETE FROM bonuses WHERE id = ?').run(+req.params.id); }));

  // ---- Export ----
  app.get('/api/export/transactions.csv', (req, res) => {
    const rows = db.prepare(`SELECT t.date, a.institution_name bank, a.name account, t.description, t.amount, t.category, t.source, t.pending, t.notes
      FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.duplicate_of IS NULL ORDER BY t.date`).all();
    const esc = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const cols = ['date', 'bank', 'account', 'description', 'amount', 'category', 'source', 'pending', 'notes'];
    res.type('text/csv').attachment('transactions.csv').send([cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n'));
  });

  app.use((err, req, res, _next) => {
    const status = err.status || (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ? 409 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message, code: err.plaidCode });
  });
  return app;
}

module.exports = { createApp };
