'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { openDb } = require('../src/db');
const { PlaidService } = require('../src/plaidService');
const { applyPlaidChanges, UnknownAccountError } = require('../src/ledger');
const { diagnoseAccount, ALLOWED_CALLS } = require('../src/diagnose');

// Plaid methods the app is allowed to call. Anything else (e.g. transactionsRefresh, accountsBalanceGet,
// liabilitiesGet) would throw from the mock, failing the test.
const FREE_CALLS = new Set(['linkTokenCreate', 'itemPublicTokenExchange', 'transactionsSync', 'accountsGet', 'itemGet', 'itemRemove']);

const acct = (id, name, mask, subtype = 'checking') => ({ account_id: id, name, mask, type: 'depository', subtype, balances: { current: 100, available: 100 } });
const ptx = (id, account, date, amount, name, extra = {}) => ({ transaction_id: id, account_id: account, date, amount, name, pending: false, ...extra });

/**
 * Mock Plaid. `history` is the full list of transactions Plaid has; `pages` are the incremental pages
 * served from cursor 0..n. A sync with no cursor returns all of `history` in one page.
 */
function mockPlaid({ accounts, syncAccounts, pages = [], history = [], itemStatus } = {}) {
  const calls = [];
  const state = { accounts, syncAccounts: syncAccounts || accounts, pages, history };
  const impl = {
    async accountsGet() { return { data: { accounts: state.accounts } }; },
    async itemGet() {
      return { data: { item: { item_id: 'item-1', institution_id: 'ins_cu', products: ['transactions'], billed_products: ['transactions'], error: null },
        status: { transactions: itemStatus || { last_successful_update: '2026-12-09T14:00:00Z', last_failed_update: null } } } };
    },
    async transactionsSync(req) {
      if (!req.cursor) {
        return { data: { added: state.history, modified: [], removed: [], accounts: state.syncAccounts,
          next_cursor: String(state.pages.length), has_more: false, transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE' } };
      }
      const idx = +req.cursor;
      const page = state.pages[idx] || {};
      return { data: { added: [], modified: [], removed: [], ...page, accounts: state.syncAccounts,
        next_cursor: String(Math.min(idx + 1, Math.max(state.pages.length, idx))), has_more: idx + 1 < state.pages.length } };
    },
  };
  const client = new Proxy({}, {
    get(_, name) {
      if (name === 'then') return undefined;
      return async req => {
        calls.push(name);
        assert.ok(FREE_CALLS.has(name), `app called a Plaid method that is not allowed on the free plan: ${name}`);
        assert.ok(impl[name], `mock has no ${name}`);
        return impl[name](req);
      };
    },
  });
  return { client, calls, state };
}

function setup(t, plaidOpts, { cursor = '0' } = {}) {
  const db = openDb(':memory:');
  const config = { plaidEnv: 'sandbox', plaidConfigured: true, itemLimit: 10, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'budget-')) };
  const mock = mockPlaid(plaidOpts);
  const plaid = new PlaidService(db, config, mock.client);
  db.prepare(`INSERT INTO items (id, plaid_item_id, access_token, institution_name, status, cursor) VALUES (1, 'item-1', 'access-secret-xyz', 'SchoolsFirst FCU', 'active', ?)`).run(cursor);
  return { db, plaid, ...mock };
}
const txCount = (db, where = '1=1') => db.prepare(`SELECT COUNT(*) n FROM transactions WHERE ${where}`).get().n;

test('applyPlaidChanges refuses (throws, writes nothing) when an account is unknown', () => {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO items (id, access_token, institution_name) VALUES (1, 'x', 'Bank')`).run();
  const id = Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, source, name) VALUES (1, 'chk', 'plaid', 'Checking')`).run().lastInsertRowid);
  assert.throws(
    () => applyPlaidChanges(db, { chk: id }, { added: [ptx('t1', 'chk', '2026-12-01', 5, 'A'), ptx('t2', 'share', '2026-12-09', 20, 'B')] }),
    e => e instanceof UnknownAccountError && e.plaidAccountIds.includes('share'));
  assert.equal(txCount(db), 0, 'not even the known-account transaction was written');
});

test('applyPlaidChanges stores a "modified" transaction it never had instead of ignoring it', () => {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO items (id, access_token, institution_name) VALUES (1, 'x', 'Bank')`).run();
  const id = Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, source, name) VALUES (1, 'share', 'plaid', 'Primary share')`).run().lastInsertRowid);
  const c = applyPlaidChanges(db, { share: id }, { modified: [ptx('t9', 'share', '2026-12-09', 20, 'DIVIDEND')] });
  assert.equal(c.added, 1);
  assert.equal(txCount(db, `plaid_transaction_id = 't9'`), 1);
});

test('sync creates an account that only /accounts/get knows about, and keeps its transaction', async t => {
  const share = acct('share', 'Primary share', '0001', 'savings');
  const { db, plaid, calls } = setup(t, {
    accounts: [acct('chk', 'Checking', '0002'), share],
    syncAccounts: [acct('chk', 'Checking', '0002')], // sync page omits the savings account
    pages: [{ added: [ptx('t1', 'chk', '2026-12-08', 10, 'COFFEE'), ptx('t2', 'share', '2026-12-09', -25, 'TRANSFER IN')] }],
  });
  const r = await plaid.syncItem(1);
  assert.equal(r.added, 2);
  const row = db.prepare(`SELECT a.name, t.amount FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.plaid_transaction_id = 't2'`).get();
  assert.deepEqual({ ...row }, { name: 'Primary share', amount: 25 });
  assert.ok(calls.includes('accountsGet'));
});

test('sync fails without losing anything when Plaid cannot identify the account, then recovers', async t => {
  const { db, plaid, state } = setup(t, {
    accounts: [acct('chk', 'Checking', '0002')],
    pages: [
      { added: [ptx('t1', 'chk', '2026-12-08', 10, 'COFFEE')] },
      { added: [ptx('t2', 'share', '2026-12-09', -25, 'TRANSFER IN')] }, // second page: unknown account
    ],
  });
  await assert.rejects(plaid.syncItem(1), e => e.code === 'UNKNOWN_ACCOUNT' && /share/.test(e.message));
  const item = db.prepare('SELECT cursor, error FROM items WHERE id = 1').get();
  assert.equal(item.cursor, '0', 'cursor was not moved forward');
  assert.match(item.error, /doesn't know about/);
  assert.equal(txCount(db), 0, 'page 1 was rolled back too, so nothing is half-applied');

  // The account shows up at Plaid; the next sync gets both transactions.
  state.accounts = [acct('chk', 'Checking', '0002'), acct('share', 'Primary share', '0001', 'savings')];
  const r = await plaid.syncItem(1);
  assert.equal(r.added, 2);
  assert.equal(txCount(db, `plaid_transaction_id = 't2'`), 1);
  const after = db.prepare('SELECT cursor, error FROM items WHERE id = 1').get();
  assert.equal(after.cursor, '2');
  assert.equal(after.error, null);
});

test('syncing the same page twice does not duplicate (a failed run can be retried safely)', async t => {
  const accounts = [acct('chk', 'Checking', '0002')];
  const { db, plaid } = setup(t, { accounts, pages: [{ added: [ptx('t1', 'chk', '2026-12-08', 10, 'COFFEE')] }] });
  await plaid.syncItem(1);
  db.prepare(`UPDATE items SET cursor = '0' WHERE id = 1`).run();
  const r = await plaid.syncItem(1);
  assert.equal(r.added, 0);
  assert.equal(r.modified, 1);
  assert.equal(txCount(db), 1);
});

test('resyncItem recovers a transaction an older version skipped, keeps hand-set categories, drops stale pending', async t => {
  const accounts = [acct('chk', 'Checking', '0002'), acct('share', 'Primary share', '0001', 'savings')];
  const history = [ptx('t1', 'chk', '2026-12-08', 10, 'COFFEE'), ptx('t2', 'share', '2026-12-09', -25, 'TRANSFER IN')];
  const { db, plaid } = setup(t, { accounts, history }, { cursor: '5' });
  plaid.upsertAccounts({ id: 1, institution_name: 'SchoolsFirst FCU' }, accounts);
  const chk = db.prepare(`SELECT id FROM accounts WHERE plaid_account_id = 'chk'`).get().id;
  // State left by the old bug: t1 stored (with a hand-set category), t2 skipped, cursor already past it.
  db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description, category, category_locked)
              VALUES (?, 'plaid', 't1', '2026-12-08', -10, 'COFFEE', 'Dining', 1)`).run(chk);
  db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description, pending)
              VALUES (?, 'plaid', 'old-pending', '2026-12-01', -3, 'GONE', 1)`).run(chk);

  const r = await plaid.resyncItem(1);
  assert.equal(r.added, 1);
  assert.equal(r.modified, 1);
  assert.equal(r.stalePendingDeleted, 1);
  assert.equal(txCount(db, `plaid_transaction_id = 't2'`), 1);
  assert.equal(db.prepare(`SELECT category FROM transactions WHERE plaid_transaction_id = 't1'`).get().category, 'Dining');
  assert.equal(txCount(db), 2);
});

test('diagnoseAccount: finds a transaction Plaid has that the database lacks', async t => {
  const accounts = [acct('chk', 'Checking', '0002'), acct('share', 'Primary share', '0001', 'savings')];
  const history = [ptx('t1', 'share', '2026-12-01', -5, 'DIVIDEND'), ptx('t2', 'share', '2026-12-09', -25, 'TRANSFER IN')];
  const { db, plaid, client, calls } = setup(t, { accounts, history }, { cursor: '0' });
  plaid.upsertAccounts({ id: 1, institution_name: 'SchoolsFirst FCU' }, accounts);
  const share = db.prepare(`SELECT id FROM accounts WHERE plaid_account_id = 'share'`).get().id;
  db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description) VALUES (?, 'plaid', 't1', '2026-12-01', 5, 'DIVIDEND')`).run(share);

  const rep = await diagnoseAccount(db, client, 'Primary share', { today: '2026-12-10' });
  assert.equal(rep.accounts.length, 1);
  const a = rep.accounts[0];
  assert.equal(a.local_account.name, 'Primary share');
  assert.equal(a.local_latest_transactions.length, 1);
  assert.equal(a.plaid_item.transactions_last_successful_update, '2026-12-09T14:00:00Z');
  assert.ok(a.plaid_accounts.find(x => x.is_this_account && x.in_local_db));
  assert.deepEqual(a.plaid_full_history.missing_from_local_db.map(x => x.transaction_id), ['t2']);
  assert.ok(rep.verdict.some(v => /APP PROBLEM/.test(v)));
  assert.ok(!JSON.stringify(rep).includes('access-secret-xyz'), 'access token never appears in the report');
  assert.ok(calls.every(c => ALLOWED_CALLS.includes(c)), `only ${ALLOWED_CALLS} are called: ${calls}`);
  assert.equal(db.prepare('SELECT cursor FROM items WHERE id = 1').get().cursor, '0', 'diagnosis does not move the cursor');
});

test('diagnoseAccount: says Plaid has not collected it yet when nothing is missing', async t => {
  const accounts = [acct('share', 'Primary share', '0001', 'savings')];
  const history = [ptx('t1', 'share', '2026-12-05', -5, 'DIVIDEND')];
  const { db, plaid, client } = setup(t, { accounts, history, itemStatus: { last_successful_update: '2026-12-08T03:00:00Z', last_failed_update: '2026-12-09T03:00:00Z' } });
  plaid.upsertAccounts({ id: 1, institution_name: 'SchoolsFirst FCU' }, accounts);
  const share = db.prepare(`SELECT id FROM accounts WHERE plaid_account_id = 'share'`).get().id;
  db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description) VALUES (?, 'plaid', 't1', '2026-12-05', 5, 'DIVIDEND')`).run(share);

  const rep = await diagnoseAccount(db, client, 'primary', { today: '2026-12-10' });
  const text = rep.verdict.join('\n');
  assert.match(text, /Every transaction Plaid has/);
  assert.match(text, /Plaid itself has not received/);
  assert.match(text, /FAILED/);
});

test('diagnoseAccount: no match lists the local accounts', async t => {
  const { db, client } = setup(t, { accounts: [] });
  const rep = await diagnoseAccount(db, client, 'nope');
  assert.match(rep.verdict[0], /No local account matches/);
});
