'use strict';
const { plaidTxToRow } = require('./ledger');

/*
 * Read-only diagnosis for "a transaction is missing from account X".
 * Plaid calls (all included with the Transactions product on the Trial plan, none billed separately):
 *   /item/get            when Plaid last pulled data from the bank (status.transactions.last_successful_update)
 *   /accounts/get        which accounts Plaid has for the Item, and their account_ids
 *   /transactions/sync   twice: once from your saved cursor (what the next Sync would bring in) and once from the
 *                        beginning (everything Plaid currently has), compared with your database.
 * Nothing is written to the database and the saved cursor is not changed. Never calls /transactions/refresh
 * or /accounts/balance/get. The access token is never included in the output.
 */

const ALLOWED_CALLS = ['itemGet', 'accountsGet', 'transactionsSync'];

function findAccounts(db, query) {
  const q = String(query || '').trim();
  if (!q) throw new Error('Give an account name, mask or local id, e.g. "Primary share"');
  if (/^\d+$/.test(q)) {
    const rows = db.prepare('SELECT * FROM accounts WHERE id = ? OR mask = ?').all(+q, q);
    if (rows.length) return rows;
  }
  const like = `%${q}%`;
  return db.prepare('SELECT * FROM accounts WHERE name LIKE ? OR official_name LIKE ? OR mask = ? ORDER BY id').all(like, like, q);
}

async function fetchAllSync(client, accessToken, cursor) {
  for (let attempt = 0; ; attempt++) {
    const out = { added: [], modified: [], removed: [], accounts: [], pages: 0, transactions_update_status: null, next_cursor: null };
    let c = cursor || undefined, hasMore = true;
    try {
      while (hasMore) {
        const { data } = await client.transactionsSync({ access_token: accessToken, cursor: c, count: 500 });
        out.pages++;
        out.added.push(...(data.added || []));
        out.modified.push(...(data.modified || []));
        out.removed.push(...(data.removed || []));
        if (data.accounts && data.accounts.length) out.accounts = data.accounts;
        out.transactions_update_status = data.transactions_update_status || out.transactions_update_status;
        c = data.next_cursor; hasMore = data.has_more;
      }
      out.next_cursor = c;
      return out;
    } catch (err) {
      const code = err && err.response && err.response.data && err.response.data.error_code;
      if (code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && attempt < 2) continue;
      throw err;
    }
  }
}

function plaidErr(err) {
  const d = err && err.response && err.response.data;
  return d && d.error_code ? { error_code: d.error_code, error_message: d.error_message } : { error_message: String(err && err.message || err) };
}

const txView = t => ({
  transaction_id: t.transaction_id, account_id: t.account_id, date: t.date, authorized_date: t.authorized_date || null,
  amount_app_sign: plaidTxToRow(t).amount, name: t.name, pending: !!t.pending, pending_transaction_id: t.pending_transaction_id || null,
});
const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '') || String(b.transaction_id).localeCompare(String(a.transaction_id));

/**
 * @param db      better-sqlite3 handle (may be read-only)
 * @param client  Plaid client (or a mock); only itemGet / accountsGet / transactionsSync are called
 * @param query   account name / mask / local id
 */
async function diagnoseAccount(db, client, query, { limit = 15, today = new Date().toISOString().slice(0, 10) } = {}) {
  const matches = findAccounts(db, query);
  const report = { query, generated_at: new Date().toISOString(), accounts: [] };
  if (!matches.length) {
    report.verdict = [`No local account matches "${query}". Local accounts: ` +
      db.prepare('SELECT id, name, mask FROM accounts ORDER BY id').all().map(a => `#${a.id} ${a.name}${a.mask ? ' …' + a.mask : ''}`).join(', ')];
    return report;
  }
  const localTxStmt = db.prepare(`SELECT id, plaid_transaction_id, source, date, amount, description, category, pending, duplicate_of, created_at
                                  FROM transactions WHERE account_id = ? AND split_parent_id IS NULL ORDER BY date DESC, id DESC LIMIT ?`);
  const plaidCache = {};

  for (const acct of matches) {
    const entry = { local_account: acct, local_latest_transactions: localTxStmt.all(acct.id, limit), findings: [] };
    entry.local_counts = db.prepare(`SELECT COUNT(*) total, SUM(pending) pending, SUM(duplicate_of IS NOT NULL) hidden_duplicates, MAX(date) latest_date
                                     FROM transactions WHERE account_id = ? AND split_parent_id IS NULL`).get(acct.id);
    report.accounts.push(entry);
    if (acct.hidden) entry.findings.push('This account is marked hidden (that only affects balances/reports, not the Transactions list).');
    if (acct.source !== 'plaid' || !acct.item_id) { entry.findings.push('This is a CSV account, not a Plaid account.'); continue; }

    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(acct.item_id);
    entry.local_item = item && {
      id: item.id, institution_name: item.institution_name, status: item.status, error: item.error, created_at: item.created_at,
      last_synced_at: item.last_synced_at, has_access_token: !!item.access_token, has_cursor: !!item.cursor,
    };
    if (!item || !item.access_token) { entry.findings.push('The Item has no access token (disconnected), so Plaid cannot be asked.'); continue; }
    if (!client) { entry.findings.push('Plaid keys are not set, so only the local database was checked.'); continue; }

    if (!plaidCache[item.id]) {
      const p = plaidCache[item.id] = {};
      const tok = { access_token: item.access_token };
      try { p.item = (await client.itemGet(tok)).data; } catch (e) { p.itemErr = plaidErr(e); }
      try { p.accounts = (await client.accountsGet(tok)).data.accounts; } catch (e) { p.accountsErr = plaidErr(e); }
      try { p.incremental = await fetchAllSync(client, item.access_token, item.cursor); } catch (e) { p.incrementalErr = plaidErr(e); }
      try { p.full = await fetchAllSync(client, item.access_token, undefined); } catch (e) { p.fullErr = plaidErr(e); }
    }
    const p = plaidCache[item.id];
    const pid = acct.plaid_account_id;

    // /item/get
    if (p.item) {
      const st = (p.item.status && p.item.status.transactions) || {};
      entry.plaid_item = {
        institution_id: p.item.item && p.item.item.institution_id, products: p.item.item && p.item.item.products,
        billed_products: p.item.item && p.item.item.billed_products, error: p.item.item && p.item.item.error,
        consent_expiration_time: p.item.item && p.item.item.consent_expiration_time,
        transactions_last_successful_update: st.last_successful_update || null,
        transactions_last_failed_update: st.last_failed_update || null,
      };
      if (st.last_successful_update) entry.findings.push(`Plaid last pulled transactions from the bank at ${st.last_successful_update} (UTC).`);
      if (st.last_failed_update && (!st.last_successful_update || st.last_failed_update > st.last_successful_update)) {
        entry.findings.push(`Plaid's most recent attempt to pull from the bank FAILED (${st.last_failed_update}).`);
      }
      if (p.item.item && p.item.item.error) entry.findings.push(`Plaid reports an Item error: ${p.item.item.error.error_code}.`);
    } else entry.plaid_item_error = p.itemErr;

    // /accounts/get
    if (p.accounts) {
      const knownIds = new Set(db.prepare('SELECT plaid_account_id FROM accounts WHERE item_id = ?').all(item.id).map(r => r.plaid_account_id));
      entry.plaid_accounts = p.accounts.map(a => ({
        account_id: a.account_id, name: a.name, official_name: a.official_name, mask: a.mask, type: a.type, subtype: a.subtype,
        balances: a.balances && { current: a.balances.current, available: a.balances.available }, in_local_db: knownIds.has(a.account_id),
        is_this_account: a.account_id === pid,
      }));
      const mine = p.accounts.find(a => a.account_id === pid);
      if (!mine) entry.findings.push(`Plaid no longer lists this account's id (${pid}). Plaid may have re-identified it; check plaid_accounts for one with the same mask.`);
      for (const a of entry.plaid_accounts) if (!a.in_local_db) entry.findings.push(`Plaid has an account the app has no row for: ${a.name} …${a.mask} (${a.account_id}).`);
    } else entry.plaid_accounts_error = p.accountsErr;

    // /transactions/sync from saved cursor: what the next Sync would bring
    if (p.incremental) {
      const f = t => t.account_id === pid;
      entry.next_sync_would_bring = {
        added: p.incremental.added.filter(f).map(txView), modified: p.incremental.modified.filter(f).map(txView),
        removed_total_for_item: p.incremental.removed.length, transactions_update_status: p.incremental.transactions_update_status,
      };
      if (entry.next_sync_would_bring.added.length) entry.findings.push(`Pressing Sync now would add ${entry.next_sync_would_bring.added.length} transaction(s) to this account.`);
    } else entry.next_sync_error = p.incrementalErr;

    // /transactions/sync from the beginning vs the database
    if (p.full) {
      const removedIds = new Set(p.full.removed.map(r => (typeof r === 'string' ? r : r.transaction_id)));
      const all = new Map();
      for (const t of [...p.full.added, ...p.full.modified]) if (!removedIds.has(t.transaction_id)) all.set(t.transaction_id, t);
      const plaidTxs = [...all.values()].filter(t => t.account_id === pid).sort(byDateDesc);
      const localIds = new Set(db.prepare(`SELECT plaid_transaction_id FROM transactions WHERE account_id = ? AND plaid_transaction_id IS NOT NULL`).all(acct.id).map(r => r.plaid_transaction_id));
      const anyLocal = db.prepare('SELECT t.account_id, a.name FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.plaid_transaction_id = ?');
      const missing = plaidTxs.filter(t => !localIds.has(t.transaction_id)).map(t => {
        const elsewhere = anyLocal.get(t.transaction_id);
        return { ...txView(t), stored_under_other_account: elsewhere ? `#${elsewhere.account_id} ${elsewhere.name}` : null };
      });
      const plaidIds = new Set(plaidTxs.map(t => t.transaction_id));
      const localNotAtPlaid = db.prepare(`SELECT id, plaid_transaction_id, date, amount, description, pending FROM transactions
                                          WHERE account_id = ? AND source = 'plaid' ORDER BY date DESC`).all(acct.id).filter(t => !plaidIds.has(t.plaid_transaction_id));
      const latest = plaidTxs[0];
      entry.plaid_full_history = {
        transactions_update_status: p.full.transactions_update_status, pages: p.full.pages,
        total_for_account: plaidTxs.length, latest_date: latest ? latest.date : null,
        latest_transactions: plaidTxs.slice(0, limit).map(t => ({ ...txView(t), in_local_db: localIds.has(t.transaction_id) })),
        missing_from_local_db: missing, local_rows_plaid_no_longer_has: localNotAtPlaid,
        unknown_account_ids: [...new Set([...all.values()].map(t => t.account_id))]
          .filter(id => !db.prepare('SELECT 1 FROM accounts WHERE plaid_account_id = ?').get(id)),
      };
      const realMissing = missing.filter(m => !m.stored_under_other_account);
      if (realMissing.length) {
        entry.findings.push(`APP PROBLEM: Plaid has ${realMissing.length} transaction(s) for this account that are NOT in your database `
          + `(newest ${realMissing[0].date}). Recover them with: npm run diagnose -- "${query}" --resync`);
      } else if (missing.length) {
        entry.findings.push(`${missing.length} of Plaid's transactions for this account are stored under a different local account (see missing_from_local_db).`);
      } else {
        entry.findings.push(`Every transaction Plaid has for this account (${plaidTxs.length}) is in your database. Newest at Plaid: ${latest ? latest.date : 'none'}.`);
        const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
        if (!latest || latest.date < yesterday) {
          entry.findings.push('So Plaid itself has not received the missing transaction from the bank yet. This is not an app bug: '
            + 'wait for Plaid\'s next scheduled bank refresh (see the last_successful_update time) and Sync again. '
            + '(/transactions/refresh would force it, but that is a paid call, so the app never uses it.)');
        }
      }
      if (p.full.transactions_update_status && p.full.transactions_update_status !== 'HISTORICAL_UPDATE_COMPLETE') {
        entry.findings.push(`Plaid says this Item's history is still loading (${p.full.transactions_update_status}).`);
      }
    } else entry.plaid_full_history_error = p.fullErr;
  }
  report.verdict = report.accounts.flatMap(a => a.findings.map(f => `[#${a.local_account.id} ${a.local_account.name}] ${f}`));
  if (matches.length > 1) report.verdict.unshift(`${matches.length} local accounts match "${query}"; each is shown.`);
  return report;
}

module.exports = { diagnoseAccount, findAccounts, ALLOWED_CALLS };
