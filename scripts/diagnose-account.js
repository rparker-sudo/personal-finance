#!/usr/bin/env node
'use strict';
/*
 * Diagnose a missing transaction for one account, without any paid Plaid call.
 *
 *   npm run diagnose -- "Primary share"            read-only report (database is opened read-only)
 *   npm run diagnose -- "Primary share" --resync   then re-sync that bank from the beginning to recover
 *                                                  anything an older version of the app skipped
 *
 * Uses the same .env as the app (PLAID_ENV picks the database). Keys are read from .env only; nothing secret is printed.
 * The full report is written to data/diagnose-<time>.json (data/ is git-ignored).
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { loadConfig } = require('../src/config');
const { createPlaidClient, PlaidService } = require('../src/plaidService');
const { diagnoseAccount, findAccounts } = require('../src/diagnose');

async function main() {
  const args = process.argv.slice(2);
  const resync = args.includes('--resync');
  const query = args.filter(a => !a.startsWith('--')).join(' ');
  if (!query) {
    console.error('Usage: npm run diagnose -- "<account name, mask or id>" [--resync]');
    process.exit(2);
  }
  const config = loadConfig();
  const dbFile = path.join(config.dataDir, `budget-${config.plaidEnv}.db`);
  if (!fs.existsSync(dbFile)) { console.error(`No database at ${dbFile} (PLAID_ENV=${config.plaidEnv}).`); process.exit(1); }
  const client = createPlaidClient(config);
  console.log(`Environment: ${config.plaidEnv}   Database: ${dbFile}`);

  if (resync) {
    const { openDb, backupDb } = require('../src/db');
    const db = openDb(dbFile);
    const backup = await backupDb(db, config.dataDir, config.plaidEnv);
    console.log(`Backup written first: ${backup}`);
    const itemIds = [...new Set(findAccounts(db, query).filter(a => a.item_id).map(a => a.item_id))];
    if (!itemIds.length) { console.error(`No Plaid account matches "${query}".`); process.exit(1); }
    const plaid = new PlaidService(db, config, client);
    for (const id of itemIds) {
      const r = await plaid.resyncItem(id);
      console.log(`Re-synced Item #${id} from the beginning: +${r.added} recovered/new, ${r.modified} updated, `
        + `${r.removed} removed, ${r.stalePendingDeleted} stale pending deleted, ${r.postedNotAtPlaid} older posted rows kept.`);
    }
    db.close();
    console.log('Running the diagnosis again:\n');
  }

  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  const report = await diagnoseAccount(db, client, query);
  db.close();

  for (const a of report.accounts) {
    const acc = a.local_account;
    console.log(`\n=== Local account #${acc.id}: ${acc.name}${acc.mask ? ' …' + acc.mask : ''} (${acc.type}/${acc.subtype || '-'}, hidden=${acc.hidden}) ===`);
    console.log(`plaid_account_id: ${acc.plaid_account_id || '-'}   balance: ${acc.current_balance} (updated ${acc.balance_updated_at || '-'})`);
    if (a.local_item) console.log(`Item #${a.local_item.id} ${a.local_item.institution_name}: status=${a.local_item.status}, last_synced_at=${a.local_item.last_synced_at}, error=${a.local_item.error || 'none'}`);
    console.log(`Local transactions: ${a.local_counts.total} (pending ${a.local_counts.pending || 0}, hidden duplicates ${a.local_counts.hidden_duplicates || 0}), newest ${a.local_counts.latest_date || '-'}`);
    console.table(a.local_latest_transactions.map(t => ({ date: t.date, amount: t.amount, description: t.description.slice(0, 40), pending: t.pending, dup_of: t.duplicate_of, saved: t.created_at })));
    if (a.plaid_item) console.log('Plaid /item/get:', a.plaid_item);
    if (a.plaid_item_error) console.log('Plaid /item/get error:', a.plaid_item_error);
    if (a.plaid_accounts) console.table(a.plaid_accounts.map(x => ({ name: x.name, mask: x.mask, subtype: x.subtype, current: x.balances && x.balances.current, in_local_db: x.in_local_db, this_one: x.is_this_account })));
    if (a.plaid_accounts_error) console.log('Plaid /accounts/get error:', a.plaid_accounts_error);
    if (a.next_sync_would_bring) console.log(`Next Sync would bring for this account: ${a.next_sync_would_bring.added.length} added, ${a.next_sync_would_bring.modified.length} modified`);
    if (a.plaid_full_history) {
      const h = a.plaid_full_history;
      console.log(`Plaid has ${h.total_for_account} transactions for this account, newest ${h.latest_date || '-'} (update status: ${h.transactions_update_status || '-'}). Latest:`);
      console.table(h.latest_transactions.map(t => ({ date: t.date, amount: t.amount_app_sign, name: (t.name || '').slice(0, 40), pending: t.pending, in_local_db: t.in_local_db })));
      if (h.missing_from_local_db.length) { console.log('Missing from your database:'); console.table(h.missing_from_local_db.map(t => ({ date: t.date, amount: t.amount_app_sign, name: t.name, pending: t.pending, elsewhere: t.stored_under_other_account }))); }
    }
    if (a.plaid_full_history_error) console.log('Plaid /transactions/sync error:', a.plaid_full_history_error);
  }
  console.log('\n--- Findings ---');
  for (const v of report.verdict) console.log('• ' + v);

  const out = path.join(config.dataDir, `diagnose-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\nFull report: ${out}`);
}

main().catch(e => {
  const d = e && e.response && e.response.data;
  console.error('Diagnosis failed:', d && d.error_code ? `${d.error_code}: ${d.error_message}` : e.message);
  process.exit(1);
});
