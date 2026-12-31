'use strict';
const path = require('path');
const express = require('express');
const { getSettings, setSetting, backupDb, liveTx } = require('./db');
const { slotStatus, precheckInstitutionName } = require('./slots');
const csv = require('./csv');
const { importCsvTransactions } = require('./ledger');
const { reapplyRules, loadContext, categorize } = require('./categorize');
const reports = require('./reports');
const cashflow = require('./cashflow');
const funds = require('./funds');
const { insights } = require('./insights');
const analytics = require('./analytics');
const { goalList } = require('./goals');
const { GROUPS, BUCKETS, groupOf, bucketOf } = require('./groups');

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
    const allowed = ['pay_months', 'income_year_start_month', 'pay_frequency', 'pay_day', 'slots_used_elsewhere', 'budget_mode', 'flex_budget', 'dashboard'];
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
      (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.id AND t.duplicate_of IS NULL AND t.split_parent_id IS NULL) tx_count,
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
    const day = v => (v === undefined ? undefined : v === '' || v === null ? null : Math.min(31, Math.max(1, parseInt(v, 10) || 1)));
    const fields = { owner: b.owner, is_churn: b.is_churn === undefined ? undefined : (b.is_churn ? 1 : 0), hidden: b.hidden === undefined ? undefined : (b.hidden ? 1 : 0),
      statement_close_day: day(b.statement_close_day), payment_due_day: day(b.payment_due_day),
      pay_from_account_id: b.pay_from_account_id === undefined ? undefined : (b.pay_from_account_id ? +b.pay_from_account_id : null),
      counts_as_cash: b.counts_as_cash === undefined ? undefined : (b.counts_as_cash === null || b.counts_as_cash === 'auto' ? null : (b.counts_as_cash ? 1 : 0)) };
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
      for (const f of db.prepare('SELECT id FROM funds WHERE account_id = ? AND track_account = 1').all(a.id)) funds.stopTracking(db, f.id);
      db.prepare('UPDATE funds SET account_id = NULL WHERE account_id = ?').run(a.id);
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
  const TX_SELECT = `SELECT t.*, a.name account_name, a.institution_name, a.mask FROM transactions t JOIN accounts a ON a.id = t.account_id`;
  const tagsOf = db.prepare('SELECT g.id, g.name FROM transaction_tags x JOIN tags g ON g.id = x.tag_id WHERE x.transaction_id = ? ORDER BY g.name');
  const withTags = t => ({ ...t, tags: tagsOf.all(t.id) });
  const categoryExists = c => Boolean(db.prepare('SELECT 1 FROM categories WHERE name = ?').get(c));

  function txFilter(q) {
    const where = [q.showDuplicates === '1' ? 't.is_split = 0' : liveTx('t')], args = [];
    const add = (sql, ...a) => { where.push(sql); args.push(...a); };
    if (q.accountId) add('t.account_id = ?', +q.accountId);
    if (q.category) add('t.category = ?', q.category);
    if (q.group) {
      const names = db.prepare('SELECT * FROM categories').all().filter(c => groupOf(c) === q.group).map(c => c.name);
      add(`t.category IN (${names.map(() => '?').join(',') || "''"})`, ...names);
    }
    if (isMonth(q.month)) add('substr(t.date, 1, 7) = ?', q.month);
    if (isDate(q.from)) add('t.date >= ?', q.from);
    if (isDate(q.to)) add('t.date <= ?', q.to);
    if (q.tagId) add('EXISTS (SELECT 1 FROM transaction_tags x WHERE x.transaction_id = t.id AND x.tag_id = ?)', +q.tagId);
    if (q.review === '1') add('t.reviewed = 0');
    if (q.direction === 'in') add('t.amount > 0');
    if (q.direction === 'out') add('t.amount < 0');
    if (q.min) add('abs(t.amount) >= ?', Number(q.min) || 0);
    if (q.max) add('abs(t.amount) <= ?', Number(q.max) || 0);
    if (q.search) { const s = `%${q.search}%`; add('(t.description LIKE ? OR t.merchant LIKE ? OR t.notes LIKE ?)', s, s, s); }
    return { where: where.join(' AND '), args };
  }
  app.get('/api/transactions', h(req => {
    const { where, args } = txFilter(req.query);
    const limit = Math.min(parseInt(req.query.limit || '500', 10) || 500, 5000);
    return db.prepare(`${TX_SELECT} WHERE ${where} ORDER BY t.date DESC, t.id DESC LIMIT ${limit}`).all(...args).map(withTags);
  }));
  // Totals for the same filters, over every match (not just the rows on screen).
  app.get('/api/transactions/summary', h(req => {
    const { where, args } = txFilter(req.query);
    return db.prepare(`SELECT COUNT(*) count, IFNULL(SUM(CASE WHEN t.duplicate_of IS NULL AND t.amount > 0 THEN t.amount END), 0) inflow,
      IFNULL(-SUM(CASE WHEN t.duplicate_of IS NULL AND t.amount < 0 THEN t.amount END), 0) outflow FROM transactions t WHERE ${where}`).get(...args);
  }));
  app.get('/api/transactions/review-count', h(() => ({ count: db.prepare(`SELECT COUNT(*) n FROM transactions WHERE ${liveTx()} AND reviewed = 0`).get().n })));
  // One transaction with everything the detail panel shows. For a part of a split, also the original and its other parts.
  app.get('/api/transactions/:id', h(req => {
    const t = db.prepare(`${TX_SELECT} WHERE t.id = ?`).get(+req.params.id);
    if (!t) throw bad('Unknown transaction');
    const original = t.split_parent_id ? db.prepare(`${TX_SELECT} WHERE t.id = ?`).get(t.split_parent_id) : t.is_split ? t : null;
    return { ...withTags(t), original, parts: original ? db.prepare('SELECT * FROM transactions WHERE split_parent_id = ? ORDER BY id').all(original.id) : [] };
  }));

  function setTags(id, tagIds) {
    db.prepare('DELETE FROM transaction_tags WHERE transaction_id = ?').run(id);
    for (const t of tagIds) db.prepare('INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) SELECT ?, id FROM tags WHERE id = ?').run(id, +t);
  }
  // The same change on many transactions at once.
  app.post('/api/transactions/bulk', h(req => {
    const b = req.body || {}, ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger);
    if (!ids.length) throw bad('Select at least one transaction');
    if (b.category !== undefined && !categoryExists(b.category)) throw bad('Unknown category');
    if (b.addTag && !db.prepare('SELECT 1 FROM tags WHERE id = ?').get(+b.addTag)) throw bad('Unknown tag');
    db.transaction(() => {
      for (const id of ids) {
        if (b.category !== undefined) db.prepare('UPDATE transactions SET category = ?, category_locked = 1, reviewed = 1 WHERE id = ?').run(b.category, id);
        if (b.reviewed !== undefined) db.prepare('UPDATE transactions SET reviewed = ? WHERE id = ?').run(b.reviewed ? 1 : 0, id);
        if (b.excluded !== undefined) db.prepare('UPDATE transactions SET excluded = ? WHERE id = ?').run(b.excluded ? 1 : 0, id);
        if (b.addTag) db.prepare('INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) SELECT id, ? FROM transactions WHERE id = ?').run(+b.addTag, id);
      }
    })();
    return { changed: ids.length };
  }));
  app.put('/api/transactions/:id', h(req => {
    const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(+req.params.id);
    if (!t) throw bad('Unknown transaction');
    const b = req.body || {};
    if (b.category !== undefined && !categoryExists(b.category)) throw bad('Unknown category');
    let ruleId = null;
    db.transaction(() => {
      if (b.category !== undefined) {
        db.prepare('UPDATE transactions SET category = ?, category_locked = 1, reviewed = 1 WHERE id = ?').run(b.category, t.id);
        if (b.createRule && b.rulePattern) {
          ruleId = Number(db.prepare('INSERT INTO rules (pattern, match_type, category) VALUES (?, ?, ?)').run(String(b.rulePattern).trim(), 'contains', b.category).lastInsertRowid);
          reapplyRules(db);
        }
      }
      if (b.notes !== undefined) db.prepare('UPDATE transactions SET notes = ? WHERE id = ?').run(b.notes || null, t.id);
      if (b.reviewed !== undefined) db.prepare('UPDATE transactions SET reviewed = ? WHERE id = ?').run(b.reviewed ? 1 : 0, t.id);
      if (b.excluded !== undefined) db.prepare('UPDATE transactions SET excluded = ? WHERE id = ?').run(b.excluded ? 1 : 0, t.id);
      if (Array.isArray(b.tagIds)) setTags(t.id, b.tagIds);
      if (b.unlock) db.prepare('UPDATE transactions SET category_locked = 0, category = ? WHERE id = ?').run(categorize(loadContext(db), t), t.id);
      if (b.notDuplicate) db.prepare('UPDATE transactions SET duplicate_of = NULL WHERE id = ?').run(t.id);
    })();
    return { ok: true, ruleId };
  }));
  // Split into parts (each with its own category). Replaces any earlier split; the parts must add up exactly.
  app.put('/api/transactions/:id/split', h(req => {
    const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(+req.params.id);
    if (!t || t.split_parent_id) throw bad('Split the original transaction');
    if (t.duplicate_of) throw bad('A hidden duplicate can\'t be split');
    const parts = ((req.body || {}).parts || []).map(p => ({ amount: Math.round(Number(p.amount) * 100), category: p.category, notes: p.notes || null }));
    if (parts.length < 2) throw bad('A split needs at least two parts');
    if (parts.some(p => !Number.isFinite(p.amount) || p.amount === 0)) throw bad('Every part needs an amount');
    if (parts.some(p => !categoryExists(p.category))) throw bad('Every part needs a category');
    const off = Math.round(t.amount * 100) - parts.reduce((s, p) => s + p.amount, 0);
    if (off) throw bad(`The parts are off by $${(Math.abs(off) / 100).toFixed(2)}. They must add up to the original amount.`);
    db.transaction(() => {
      const tags = tagsOf.all(t.id).map(x => x.id);
      db.prepare('DELETE FROM transactions WHERE split_parent_id = ?').run(t.id);
      const ins = db.prepare(`INSERT INTO transactions (account_id, source, date, amount, description, merchant, plaid_category, category, category_locked, pending, notes, reviewed, excluded, split_parent_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?)`);
      for (const p of parts) setTags(Number(ins.run(t.account_id, t.source, t.date, p.amount / 100, t.description, t.merchant, t.plaid_category, p.category, t.pending, p.notes, t.excluded, t.id).lastInsertRowid), tags);
      db.prepare('UPDATE transactions SET is_split = 1, reviewed = 1 WHERE id = ?').run(t.id);
    })();
  }));
  app.delete('/api/transactions/:id/split', h(req => {
    db.transaction(() => {
      db.prepare('DELETE FROM transactions WHERE split_parent_id = ?').run(+req.params.id);
      db.prepare('UPDATE transactions SET is_split = 0 WHERE id = ?').run(+req.params.id);
    })();
  }));

  // ---- Tags ----
  app.get('/api/tags', h(() => db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM transaction_tags x JOIN transactions t ON t.id = x.transaction_id
    WHERE x.tag_id = g.id AND ${liveTx('t')}) tx_count FROM tags g ORDER BY g.name`).all()));
  app.post('/api/tags', h(req => {
    const name = String((req.body || {}).name || '').trim();
    if (!name) throw bad('Name the tag');
    if (db.prepare('SELECT 1 FROM tags WHERE name = ?').get(name)) throw bad(`The tag "${name}" already exists`);
    return { id: Number(db.prepare('INSERT INTO tags (name) VALUES (?)').run(name).lastInsertRowid), name };
  }));
  app.delete('/api/tags/:id', h(req => { db.prepare('DELETE FROM tags WHERE id = ?').run(+req.params.id); }));

  // ---- Categories & rules ----
  app.get('/api/categories', h(() => db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM transactions t WHERE t.category = c.name) tx_count
    FROM categories c ORDER BY c.archived, c.kind, c.sort, c.name`).all().map(c => ({ ...c, group: groupOf(c), bucket: bucketOf(c) }))));
  app.get('/api/groups', h(() => [...new Set([...GROUPS, ...db.prepare(`SELECT DISTINCT grp FROM categories WHERE grp IS NOT NULL AND kind = 'expense'`).all().map(r => r.grp)])]));
  // Rename, archive/unarchive, change kind or role. A rename carries over to transactions, budgets, rules and schedules.
  app.put('/api/categories/:name', h(req => {
    const old = req.params.name, b = req.body || {};
    const cat = db.prepare('SELECT * FROM categories WHERE name = ?').get(old);
    if (!cat) throw bad('Unknown category');
    db.transaction(() => {
      if (b.kind && ['income', 'expense', 'transfer'].includes(b.kind)) db.prepare('UPDATE categories SET kind = ? WHERE name = ?').run(b.kind, old);
      if (b.role !== undefined) db.prepare('UPDATE categories SET role = ? WHERE name = ?').run(b.role || null, old);
      if (b.archived !== undefined) {
        if (b.archived && old === 'Uncategorized') throw bad('Uncategorized can\'t be archived');
        db.prepare('UPDATE categories SET archived = ? WHERE name = ?').run(b.archived ? 1 : 0, old);
      }
      if (b.group !== undefined) db.prepare('UPDATE categories SET grp = ? WHERE name = ?').run(String(b.group || '').trim() || null, old);
      if (b.bucket !== undefined) {
        if (b.bucket && !BUCKETS.includes(b.bucket)) throw bad('Unknown bucket');
        db.prepare('UPDATE categories SET bucket = ? WHERE name = ?').run(b.bucket || null, old);
      }
      // Turning rollover on starts it this month; turning it off forgets what had built up.
      if (b.rollover !== undefined && Boolean(b.rollover) !== Boolean(cat.rollover_from)) {
        db.prepare('UPDATE categories SET rollover_from = ? WHERE name = ?').run(b.rollover ? new Date().toISOString().slice(0, 7) : null, old);
      }
      if (b.sort !== undefined) db.prepare('UPDATE categories SET sort = ? WHERE name = ?').run(+b.sort || 0, old);
      const nn = b.newName && String(b.newName).trim();
      if (nn && nn !== old) {
        if (db.prepare('SELECT 1 FROM categories WHERE name = ?').get(nn)) throw bad(`"${nn}" already exists. Merge by moving transactions, then archive this one.`);
        db.prepare('UPDATE categories SET name = ? WHERE name = ?').run(nn, old);
        for (const t of ['transactions', 'budgets', 'rules', 'recurring', 'category_map', 'funds']) db.prepare(`UPDATE ${t} SET category = ? WHERE category = ?`).run(nn, old);
      }
    })();
  }));
  app.get('/api/category-map', h(() => db.prepare('SELECT * FROM category_map ORDER BY plaid_code').all()));
  app.put('/api/category-map', h(req => {
    const { plaid_code, category } = req.body || {};
    if (!plaid_code) throw bad('plaid_code required');
    if (!category) db.prepare('DELETE FROM category_map WHERE plaid_code = ?').run(plaid_code);
    else db.prepare('INSERT INTO category_map (plaid_code, category) VALUES (?, ?) ON CONFLICT(plaid_code) DO UPDATE SET category = excluded.category').run(plaid_code, category);
    return { changed: reapplyRules(db) };
  }));
  app.post('/api/categories', h(req => {
    const { name, kind } = req.body || {};
    if (!name || !['income', 'expense', 'transfer'].includes(kind)) throw bad('Name and kind (income/expense/transfer) required');
    db.prepare('INSERT INTO categories (name, kind, sort) VALUES (?, ?, 100)').run(String(name).trim(), kind);
  }));
  app.get('/api/rules', h(() => db.prepare('SELECT * FROM rules ORDER BY priority DESC, length(pattern) DESC, id').all()));
  app.post('/api/rules', h(req => {
    const { pattern, category, match_type = 'contains', priority = 0, direction = null } = req.body || {};
    if (!pattern || !category) throw bad('Pattern and category required');
    if (match_type === 'regex') { try { new RegExp(pattern); } catch { throw bad('Invalid regular expression'); } }
    const id = Number(db.prepare('INSERT INTO rules (pattern, match_type, category, priority, direction) VALUES (?, ?, ?, ?, ?)')
      .run(pattern.trim(), match_type, category, +priority || 0, ['in', 'out'].includes(direction) ? direction : null).lastInsertRowid);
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

  app.get('/api/budgets/suggestions', h(() => reports.budgetSuggestions(db)));

  // ---- Cash flow, reports, net worth ----
  const range = q => {
    if (!isDate(q.from) || !isDate(q.to) || q.from > q.to) throw bad('Choose a start date that is before the end date');
    return { from: q.from, to: q.to, accountId: q.accountId, tagId: q.tagId };
  };
  const pick = (v, list) => (list.includes(v) ? v : list[0]);
  app.get('/api/flow', h(req => analytics.cashFlow(db, { interval: pick(req.query.interval, ['month', 'quarter', 'year']) })));
  app.get('/api/flow/detail', h(req => analytics.flowDetail(db, range(req.query))));
  app.get('/api/reports', h(req => analytics.report(db, { ...range(req.query), kind: pick(req.query.kind, ['expense', 'income']), by: pick(req.query.by, ['category', 'group', 'merchant']) })));
  app.get('/api/spending-pace', h(() => analytics.spendingPace(db)));
  app.get('/api/networth', h(req => { analytics.snapshotBalances(db); return analytics.netWorth(db, { from: isDate(req.query.from) ? req.query.from : undefined }); }));

  // ---- Goals ----
  function cleanGoal(b) {
    const num = v => { if (v === '' || v === null) return null; const n = Number(v); if (!Number.isFinite(n) || n < 0) throw bad('Amounts must be positive numbers'); return n; };
    const out = {};
    if (b.name !== undefined) { out.name = String(b.name).trim(); if (!out.name) throw bad('Name the goal'); }
    for (const f of ['target_amount', 'monthly', 'apr', 'min_payment']) if (b[f] !== undefined) out[f] = num(b[f]);
    if (b.target_date !== undefined) { if (b.target_date && !isDate(b.target_date)) throw bad('Target date must be YYYY-MM-DD'); out.target_date = b.target_date || null; }
    if (b.account_id !== undefined) out.account_id = b.account_id ? +b.account_id : null;
    if (b.use_balance !== undefined) out.use_balance = b.use_balance ? 1 : 0;
    return out;
  }
  function checkGoal(g) {
    const a = g.account_id ? db.prepare('SELECT * FROM accounts WHERE id = ?').get(g.account_id) : null;
    const debt = a && ['credit', 'loan'].includes(a.type);
    if (g.kind === 'paydown' && !debt) throw bad('Choose the credit card or loan to pay down');
    if (g.kind === 'save' && !(g.target_amount > 0)) throw bad('Set a target amount');
    if (g.kind === 'save' && debt) throw bad('Savings can\'t be kept in a credit card or loan');
    if (g.kind === 'save' && g.use_balance && !a) throw bad('Choose the account whose balance counts');
    return a;
  }
  app.get('/api/goals', h(() => goalList(db)));
  app.post('/api/goals', h(req => {
    const g = { ...cleanGoal({ name: '', ...req.body }), kind: req.body.kind === 'paydown' ? 'paydown' : 'save' };
    const a = checkGoal(g);
    if (g.kind === 'paydown') g.start_balance = Math.max(0, a.current_balance || 0);
    const cols = Object.keys(g);
    return { id: Number(db.prepare(`INSERT INTO goals (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => g[c])).lastInsertRowid) };
  }));
  app.put('/api/goals/:id', h(req => {
    const old = db.prepare('SELECT * FROM goals WHERE id = ?').get(+req.params.id);
    if (!old) throw bad('Unknown goal');
    const g = cleanGoal(req.body || {});
    const a = checkGoal({ ...old, ...g });
    if (old.kind === 'paydown' && a.id !== old.account_id) g.start_balance = Math.max(0, a.current_balance || 0);
    const cols = Object.keys(g);
    if (cols.length) db.prepare(`UPDATE goals SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => g[c]), old.id);
  }));
  app.delete('/api/goals/:id', h(req => { db.prepare('DELETE FROM goals WHERE id = ?').run(+req.params.id); }));
  app.post('/api/goals/:id/contributions', h(req => {
    const { amount, date, note } = req.body || {}, n = Math.round(Number(amount) * 100) / 100;
    if (!db.prepare(`SELECT 1 FROM goals WHERE id = ? AND kind = 'save' AND use_balance = 0`).get(+req.params.id)) throw bad('Money can\'t be added to this goal by hand');
    if (!Number.isFinite(n) || n === 0) throw bad('Enter an amount');
    db.prepare('INSERT INTO goal_contributions (goal_id, date, amount, note) VALUES (?, ?, ?, ?)').run(+req.params.id, isDate(date) ? date : new Date().toISOString().slice(0, 10), n, note || null);
  }));
  app.delete('/api/goals/contributions/:id', h(req => { db.prepare('DELETE FROM goal_contributions WHERE id = ?').run(+req.params.id); }));

  // ---- Bills, income sources, cash flow ----
  const REC_FIELDS = ['direction', 'name', 'amount', 'amount_mode', 'frequency', 'anchor_date', 'second_day', 'active_months', 'account_id',
    'pay_method', 'category', 'match_pattern', 'autopay', 'owner', 'active', 'notes', 'end_date'];
  function cleanRecurring(b, isNew) {
    const out = {};
    for (const f of REC_FIELDS) {
      if (b[f] === undefined) continue;
      let v = b[f] === '' ? null : b[f];
      if (['amount'].includes(f) && v !== null) v = Math.abs(Number(v));
      if (['second_day', 'account_id'].includes(f) && v !== null) v = parseInt(v, 10);
      if (['autopay', 'active'].includes(f)) v = v ? 1 : 0;
      if (f === 'direction' && !['in', 'out'].includes(v)) throw bad('direction must be in or out');
      if (f === 'frequency' && !cashflow.FREQUENCIES.includes(v)) throw bad('Unknown frequency');
      if (f === 'pay_method' && !['cash', 'card'].includes(v)) throw bad('pay_method must be cash or card');
      if ((f === 'anchor_date' || f === 'end_date') && v !== null && !isDate(v)) throw bad(`${f} must be YYYY-MM-DD`);
      if (f === 'active_months' && v !== null && !/^(\d{1,2})(,\d{1,2})*$/.test(String(v))) throw bad('active_months must look like 1,2,3');
      out[f] = v;
    }
    if (isNew) {
      if (!out.name) throw bad('Name is required');
      if (!out.anchor_date && out.frequency !== 'irregular') throw bad('Pick a date it happens (any one real due date or payday)');
      if (!out.anchor_date) out.anchor_date = new Date().toISOString().slice(0, 10);
    }
    return out;
  }
  app.get('/api/recurring', h(() => {
    const items = db.prepare(`SELECT r.*, a.name account_name, a.institution_name, a.type account_type FROM recurring r
      LEFT JOIN accounts a ON a.id = r.account_id ORDER BY r.active DESC, r.direction, r.name`).all();
    const today = new Date().toISOString().slice(0, 10);
    return items.map(i => {
      const recent = cashflow.scheduleWithStatus(db, i, cashflow.addDays(today, -40), cashflow.addDays(today, 400), today);
      return { ...i, next: recent.find(o => o.date >= today && o.status === 'upcoming') || null, last: [...recent].reverse().find(o => o.transaction) || null };
    });
  }));
  app.post('/api/recurring', h(req => {
    const r = cleanRecurring(req.body || {}, true);
    const cols = Object.keys(r);
    return { id: Number(db.prepare(`INSERT INTO recurring (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => r[c])).lastInsertRowid) };
  }));
  app.put('/api/recurring/:id', h(req => {
    const r = cleanRecurring(req.body || {}, false);
    const cols = Object.keys(r);
    if (cols.length) db.prepare(`UPDATE recurring SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => r[c]), +req.params.id);
  }));
  app.delete('/api/recurring/:id', h(req => { db.prepare('DELETE FROM recurring WHERE id = ?').run(+req.params.id); }));
  app.get('/api/recurring/suggestions', h(() => cashflow.suggestRecurring(db)));
  app.get('/api/cashflow', h(req => cashflow.projection(db, { days: Math.min(Math.max(parseInt(req.query.days || '60', 10) || 60, 7), 180) })));
  app.get('/api/calendar', h(req => {
    const today = new Date().toISOString().slice(0, 10);
    const from = isDate(req.query.from) ? req.query.from : cashflow.addDays(today, -7);
    const to = isDate(req.query.to) ? req.query.to : cashflow.addDays(today, 45);
    return cashflow.calendar(db, { from, to, today });
  }));
  // ---- Set-aside funds ----
  const amountOf = (v, label) => { const n = Number(v); if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < 0) throw bad(`${label} must be a number, 0 or more`); return n; };
  const fundOr400 = id => { const f = db.prepare('SELECT * FROM funds WHERE id = ?').get(+id); if (!f) throw bad('Unknown fund'); return f; };
  function cleanFund(b, isNew) {
    const out = {};
    if (isNew || b.name !== undefined) { out.name = String(b.name || '').trim(); if (!out.name) throw bad('Name is required'); }
    if (isNew || b.monthly_amount !== undefined) out.monthly_amount = amountOf(b.monthly_amount, 'Monthly amount');
    if (b.contribution_day !== undefined) {
      out.contribution_day = Number(b.contribution_day);
      if (!Number.isInteger(out.contribution_day) || out.contribution_day < 1 || out.contribution_day > 31) throw bad('Day of the month must be 1 to 31');
    }
    if (b.account_id !== undefined) out.account_id = b.account_id ? accountOr400(b.account_id).id : null;
    for (const f of ['from_cash', 'to_cash', 'track_account']) if (b[f] !== undefined) out[f] = b[f] ? 1 : 0;
    return out;
  }
  // An account whose real balance is a fund's vault can't hold anything else.
  function checkTracking(f) {
    if (f.track_account) {
      if (!f.account_id) throw bad('Choose the vault\'s account first');
      if (accountOr400(f.account_id).current_balance === null) throw bad('That account has no balance yet. Sync it first.');
    }
    const other = f.account_id && db.prepare('SELECT name, track_account FROM funds WHERE account_id = ? AND id != ? ORDER BY track_account DESC').get(f.account_id, f.id || 0);
    if (other && (f.track_account || other.track_account)) throw bad(`The ${other.name} fund uses that account too, so it can't be only for one fund`);
  }
  app.get('/api/funds', h(() => funds.listFunds(db)));
  app.post('/api/funds', h(req => {
    const b = req.body || {}, today = new Date().toISOString().slice(0, 10);
    const f = cleanFund(b, true), category = String(b.category || '').trim();
    const opening = amountOf(b.opening_amount ?? 0, 'Amount in the vault'), date = b.opening_date || today;
    if (!category) throw bad('Category is required');
    if (!isDate(date) || date > today) throw bad('The opening date must be today or earlier');
    checkTracking(f);
    if (db.prepare('SELECT 1 FROM funds WHERE category = ?').get(category)) throw bad(`${category} already has a fund`);
    return db.transaction(() => {
      const cat = db.prepare('SELECT * FROM categories WHERE name = ?').get(category);
      if (cat && cat.kind !== 'expense') throw bad(`${category} is not a spending category`);
      if (cat) db.prepare('UPDATE categories SET archived = 0 WHERE name = ?').run(category);
      else db.prepare(`INSERT INTO categories (name, kind, sort) VALUES (?, 'expense', 100)`).run(category);
      // In a flex budget, a saved-for bill isn't day-to-day money.
      if (bucketOf(cat || { name: category }) === 'flex') db.prepare(`UPDATE categories SET bucket = 'nonmonthly' WHERE name = ?`).run(category);
      const row = { ...f, category }, cols = Object.keys(row);
      const id = Number(db.prepare(`INSERT INTO funds (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => row[c])).lastInsertRowid);
      db.prepare(`INSERT INTO fund_entries (fund_id, date, kind, amount) VALUES (?, ?, 'opening', ?)`).run(id, date, opening);
      return { id };
    })();
  }));
  app.put('/api/funds/:id', h(req => {
    const f = fundOr400(req.params.id), r = cleanFund(req.body || {}, false), cols = Object.keys(r);
    checkTracking({ ...f, ...r });
    funds.syncFund(db, f, new Date().toISOString().slice(0, 10)); // deposits already due keep the old amount
    if (f.track_account && r.track_account === 0) funds.stopTracking(db, f.id);
    if (cols.length) db.prepare(`UPDATE funds SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => r[c]), f.id);
  }));
  app.delete('/api/funds/:id', h(req => { db.prepare('DELETE FROM funds WHERE id = ?').run(+req.params.id); }));
  const byHand = id => { const f = fundOr400(id); if (f.track_account) throw bad('This fund follows its account, so there is nothing to enter by hand'); return f; };
  app.post('/api/funds/:id/release', h(req => { funds.release(db, byHand(req.params.id).id); }));
  app.post('/api/funds/:id/balance', h(req => { funds.setVaultBalance(db, byHand(req.params.id).id, amountOf(req.body.amount, 'Amount in the vault')); }));
  app.put('/api/funds/:id/entries/:entryId', h(req => {
    const e = db.prepare('SELECT * FROM fund_entries WHERE id = ? AND fund_id = ?').get(+req.params.entryId, +req.params.id);
    if (!e) throw bad('Unknown entry');
    byHand(req.params.id);
    const amount = e.kind === 'adjust' ? Number(req.body.amount) : amountOf(req.body.amount, 'Amount');
    if (!Number.isFinite(amount)) throw bad('Amount must be a number');
    // Kept even at $0, so a skipped month or an unmatched transfer isn't added again.
    db.prepare('UPDATE fund_entries SET amount = ? WHERE id = ?').run(amount, e.id);
  }));

  app.get('/api/income/sources', h(() => cashflow.incomeBySource(db)));
  app.get('/api/insights', h(() => insights(db)));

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
      FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE ${liveTx('t')} ORDER BY t.date`).all();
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
