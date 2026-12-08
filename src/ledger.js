'use strict';
const { categorize, loadContext } = require('./categorize');

const MATCH_WINDOW_DAYS = 3;

/**
 * Find a transaction from the *other* source in the same account with the same amount within ±3 days
 * that hasn't already been matched. Used for Plaid <-> CSV dedupe (e.g. you imported older history
 * as CSV for an account you later linked through Plaid).
 */
function findCrossSourceMatch(db, { accountId, date, amount, otherSource }) {
  const rows = db.prepare(`
    SELECT t.* FROM transactions t
    WHERE t.account_id = ? AND t.source = ? AND t.duplicate_of IS NULL AND t.pending = 0
      AND abs(t.amount - ?) < 0.005
      AND abs(julianday(t.date) - julianday(?)) <= ?
      ${otherSource === 'plaid'
        ? 'AND NOT EXISTS (SELECT 1 FROM transactions c WHERE c.duplicate_of = t.id)'
        : ''}
    ORDER BY abs(julianday(t.date) - julianday(?)) ASC, t.id ASC LIMIT 1
  `).all(accountId, otherSource, amount, date, MATCH_WINDOW_DAYS, date);
  return rows[0] || null;
}

/** Import CSV transactions into an account. Plaid stays canonical when both sources have the same transaction. */
function importCsvTransactions(db, accountId, txs) {
  const rules = loadContext(db);
  const exists = db.prepare('SELECT 1 FROM transactions WHERE import_hash = ?');
  const ins = db.prepare(`INSERT INTO transactions (account_id, source, import_hash, date, amount, description, category, duplicate_of)
                          VALUES (?, 'csv', ?, ?, ?, ?, ?, ?)`);
  const result = { added: 0, alreadyImported: 0, matchedPlaid: 0 };
  db.transaction(() => {
    for (const t of txs) {
      if (exists.get(t.import_hash)) { result.alreadyImported++; continue; }
      const match = findCrossSourceMatch(db, { accountId, date: t.date, amount: t.amount, otherSource: 'plaid' });
      ins.run(accountId, t.import_hash, t.date, t.amount, t.description, categorize(rules, t), match ? match.id : null);
      if (match) result.matchedPlaid++; else result.added++;
    }
  })();
  return result;
}

function plaidTxToRow(t) {
  return {
    plaid_transaction_id: t.transaction_id,
    date: t.date,
    // Plaid: positive = money out. Ours: positive = money in.
    amount: Math.round(-t.amount * 100) / 100,
    description: t.original_description || t.name || '(no description)',
    merchant: t.merchant_name || null,
    plaid_category: t.personal_finance_category ? JSON.stringify(t.personal_finance_category) : null,
    pending: t.pending ? 1 : 0,
  };
}

/** Apply one /transactions/sync page (added / modified / removed). accountMap: plaid_account_id -> local account id. */
function applyPlaidChanges(db, accountMap, { added = [], modified = [], removed = [] }) {
  const rules = loadContext(db);
  const getByPid = db.prepare('SELECT * FROM transactions WHERE plaid_transaction_id = ?');
  const ins = db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description, merchant, plaid_category, pending, category, category_locked)
                          VALUES (@account_id, 'plaid', @plaid_transaction_id, @date, @amount, @description, @merchant, @plaid_category, @pending, @category, @category_locked)`);
  const upd = db.prepare(`UPDATE transactions SET date=@date, amount=@amount, description=@description, merchant=@merchant,
                          plaid_category=@plaid_category, pending=@pending, category=@category WHERE id=@id`);
  const markDup = db.prepare('UPDATE transactions SET duplicate_of = ? WHERE id = ?');
  const counts = { added: 0, modified: 0, removed: 0, matchedCsv: 0 };

  db.transaction(() => {
    for (const t of added) {
      const account_id = accountMap[t.account_id];
      if (!account_id) continue;
      const row = { ...plaidTxToRow(t), account_id };
      const existing = getByPid.get(row.plaid_transaction_id);
      if (existing) { modified.push(t); continue; }
      // When a pending transaction posts, Plaid removes the pending one and adds a new one:
      // carry over a category you set by hand on the pending version.
      const pendingPrev = t.pending_transaction_id ? getByPid.get(t.pending_transaction_id) : null;
      let category = categorize(rules, row), category_locked = 0;
      if (pendingPrev && pendingPrev.category_locked) { category = pendingPrev.category; category_locked = 1; }
      let csvMatch = null;
      if (!row.pending) {
        csvMatch = findCrossSourceMatch(db, { accountId: account_id, date: row.date, amount: row.amount, otherSource: 'csv' });
        if (csvMatch && csvMatch.category_locked) { category = csvMatch.category; category_locked = 1; }
      }
      const info = ins.run({ ...row, category, category_locked });
      if (csvMatch) { markDup.run(info.lastInsertRowid, csvMatch.id); counts.matchedCsv++; }
      counts.added++;
    }
    for (const t of modified) {
      const existing = getByPid.get(t.transaction_id);
      if (!existing) continue;
      const row = plaidTxToRow(t);
      const category = existing.category_locked ? existing.category : categorize(rules, row);
      upd.run({ ...row, category, id: existing.id });
      counts.modified++;
    }
    for (const r of removed) {
      const pid = typeof r === 'string' ? r : r.transaction_id;
      const existing = getByPid.get(pid);
      if (!existing) continue;
      // Any CSV rows hidden as duplicates of this one become visible again.
      db.prepare('UPDATE transactions SET duplicate_of = NULL WHERE duplicate_of = ?').run(existing.id);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(existing.id);
      counts.removed++;
    }
  })();
  return counts;
}

module.exports = { importCsvTransactions, applyPlaidChanges, findCrossSourceMatch, plaidTxToRow };
