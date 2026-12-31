'use strict';
const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid/legacy');
const { applyPlaidChanges, unknownAccountIds, UnknownAccountError } = require('./ledger');
const { slotStatus, findDuplicateItem } = require('./slots');

/*
 * Cost guardrails (Trial plan): this app only ever calls
 *   /link/token/create, /item/public_token/exchange, /transactions/sync, /accounts/get, /item/get, /item/remove (+ /sandbox/public_token/create in sandbox)
 * (/item/get is only used by scripts/diagnose-account.js; it's an Item-management call, not a billed product.)
 * and requests the single product "transactions". Balances come from /accounts/get (the balance Plaid
 * refreshes along with transactions), NOT /accounts/balance/get, and it never calls /transactions/refresh —
 * both of those are separately billed. No webhooks, no Auth, no Identity, no Investments, no Liabilities.
 */
const PRODUCTS = ['transactions'];

function createPlaidClient(config) {
  if (!config.plaidConfigured) return null;
  return new PlaidApi(new Configuration({
    basePath: PlaidEnvironments[config.plaidEnv],
    baseOptions: { headers: { 'PLAID-CLIENT-ID': config.clientId, 'PLAID-SECRET': config.secret, 'Plaid-Version': '2020-09-14' } },
  }));
}

function plaidError(err) {
  const d = err && err.response && err.response.data;
  if (d && d.error_code) {
    const e = new Error(`${d.error_code}: ${d.error_message || d.display_message || 'Plaid error'}`);
    e.plaidCode = d.error_code;
    e.status = 502;
    return e;
  }
  return err;
}

class PlaidService {
  constructor(db, config, client = createPlaidClient(config)) {
    this.db = db;
    this.config = config;
    this.client = client;
  }

  requireClient() {
    if (!this.client) {
      const e = new Error(`Plaid keys for "${this.config.plaidEnv}" are not set. Fill in PLAID_CLIENT_ID and PLAID_SECRET_${this.config.plaidEnv.toUpperCase()} in .env, then restart.`);
      e.status = 400;
      throw e;
    }
    return this.client;
  }

  /** New-Item link token. Refuses once the slot cap is reached. Pass itemId for update mode (re-login; uses no slot). */
  async createLinkToken({ itemId } = {}) {
    const client = this.requireClient();
    const req = {
      user: { client_user_id: 'local-budget-user' },
      client_name: 'Personal Budget',
      country_codes: ['US'],
      language: 'en',
    };
    if (itemId) {
      const item = this.db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
      if (!item || !item.access_token) throw Object.assign(new Error('Unknown Item'), { status: 404 });
      req.access_token = item.access_token; // update mode: repairs the existing Item, never creates a new one
    } else {
      const slots = slotStatus(this.db, this.config);
      if (!slots.canLink) {
        throw Object.assign(new Error(`All ${slots.limit} Plaid slots are used. Linking another bank would exceed the Trial plan. Use CSV import instead.`), { status: 409 });
      }
      req.products = PRODUCTS;
      req.transactions = { days_requested: 730 };
    }
    try {
      const { data } = await client.linkTokenCreate(req);
      return data.link_token;
    } catch (err) { throw plaidError(err); }
  }

  /**
   * Called with Plaid Link's onSuccess(public_token, metadata). The Item already exists at Plaid at this
   * point, so it uses a slot no matter what happens next. It's always recorded. If it duplicates an
   * existing login, the token is NOT exchanged and the slot is shown as burned.
   */
  async exchangePublicToken(publicToken, metadata = {}) {
    const client = this.requireClient();
    const inst = metadata.institution || {};
    const dup = findDuplicateItem(this.db, inst.institution_id, metadata.accounts);
    if (dup) {
      this.db.prepare(`INSERT INTO items (institution_id, institution_name, status, error, link_session_id)
                       VALUES (?, ?, 'duplicate_discarded', ?, ?)`)
        .run(inst.institution_id, inst.name, `Duplicate of item #${dup.item.id}; token not exchanged`, metadata.link_session_id || null);
      return { duplicate: true, existingItemId: dup.item.id, overlappingAccounts: dup.overlappingAccounts };
    }
    let data;
    try {
      ({ data } = await client.itemPublicTokenExchange({ public_token: publicToken }));
    } catch (err) {
      // Exchange failed, but the Item may still exist at Plaid, so record the slot conservatively.
      this.db.prepare(`INSERT INTO items (institution_id, institution_name, status, error, link_session_id) VALUES (?, ?, 'removed', ?, ?)`)
        .run(inst.institution_id, inst.name, `Token exchange failed: ${plaidError(err).message}`, metadata.link_session_id || null);
      throw plaidError(err);
    }
    const info = this.db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_id, institution_name, status, link_session_id)
                                  VALUES (?, ?, ?, ?, 'active', ?)`)
      .run(data.item_id, data.access_token, inst.institution_id || null, inst.name || 'Unknown bank', metadata.link_session_id || null);
    const itemId = Number(info.lastInsertRowid);
    await this.refreshAccounts(itemId);
    const sync = await this.syncItem(itemId);
    return { duplicate: false, itemId, sync };
  }

  upsertAccounts(item, accounts) {
    const ins = this.db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, source, name, official_name, institution_name, mask, type, subtype,
                                   current_balance, available_balance, balance_updated_at)
      VALUES (@item_id, @plaid_account_id, 'plaid', @name, @official_name, @institution_name, @mask, @type, @subtype, @current, @available, datetime('now'))
      ON CONFLICT(plaid_account_id) DO UPDATE SET name=excluded.name, official_name=excluded.official_name, mask=excluded.mask,
        type=excluded.type, subtype=excluded.subtype, current_balance=excluded.current_balance,
        available_balance=excluded.available_balance, balance_updated_at=excluded.balance_updated_at`);
    for (const a of accounts) {
      ins.run({
        item_id: item.id, plaid_account_id: a.account_id, name: a.name, official_name: a.official_name || null,
        institution_name: item.institution_name, mask: a.mask || null, type: String(a.type || ''), subtype: a.subtype ? String(a.subtype) : null,
        current: a.balances ? a.balances.current : null, available: a.balances ? a.balances.available : null,
      });
    }
  }

  /** Balances via /accounts/get (included with Transactions; not the separately billed /accounts/balance/get). */
  async refreshAccounts(itemId) {
    const client = this.requireClient();
    const item = this.db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
    try {
      const { data } = await client.accountsGet({ access_token: item.access_token });
      this.upsertAccounts(item, data.accounts);
    } catch (err) { throw this.handleItemError(item, err); }
  }

  handleItemError(item, err) {
    const e = plaidError(err);
    if (e.plaidCode === 'ITEM_LOGIN_REQUIRED' || e.plaidCode === 'PENDING_EXPIRATION' || e.plaidCode === 'PENDING_DISCONNECT') {
      this.db.prepare(`UPDATE items SET status = 'login_required', error = ? WHERE id = ?`).run(e.message, item.id);
    } else {
      this.db.prepare('UPDATE items SET error = ? WHERE id = ?').run(e.message, item.id);
    }
    return e;
  }

  activeItem(itemId) {
    const item = this.db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
    if (!item || !item.access_token || item.status === 'removed') throw Object.assign(new Error('Item is not active'), { status: 400 });
    return item;
  }

  /** Page through /transactions/sync from `startCursor` (undefined = from the beginning). Writes nothing. */
  async fetchSyncPages(item, startCursor) {
    const client = this.requireClient();
    let attempts = 0;
    for (;;) {
      let cursor = startCursor || undefined;
      const pages = [];
      try {
        let hasMore = true;
        while (hasMore) {
          const { data } = await client.transactionsSync({ access_token: item.access_token, cursor, count: 500 });
          pages.push(data);
          cursor = data.next_cursor;
          hasMore = data.has_more;
        }
        return { pages, cursor };
      } catch (err) {
        const e = plaidError(err);
        if (e.plaidCode === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && ++attempts < 3) continue;
        throw err;
      }
    }
  }

  /**
   * Make sure every account the pages mention has a local row, then return plaid_account_id -> local id.
   * Accounts come from the sync pages first; any still missing are fetched with /accounts/get (free, same
   * call refreshAccounts uses). If Plaid still doesn't list one, throws UnknownAccountError.
   */
  async ensureAccounts(item, pages) {
    for (const p of pages) if (p.accounts && p.accounts.length) this.upsertAccounts(item, p.accounts);
    const loadMap = () => Object.fromEntries(
      this.db.prepare('SELECT id, plaid_account_id FROM accounts WHERE item_id = ?').all(item.id).map(a => [a.plaid_account_id, a.id]));
    let map = loadMap();
    if (unknownAccountIds(map, pages).length) {
      const { data } = await this.requireClient().accountsGet({ access_token: item.access_token });
      this.upsertAccounts(item, data.accounts);
      map = loadMap();
      const missing = unknownAccountIds(map, pages);
      if (missing.length) throw new UnknownAccountError(missing);
    }
    return map;
  }

  /**
   * Fetch all pending changes and apply them. Everything (all pages + the new cursor) is written in one
   * database transaction: if anything fails, nothing is saved and the cursor stays put, so the next sync
   * gets the same changes again. A transaction is never skipped.
   */
  async syncItem(itemId) {
    const item = this.activeItem(itemId);
    const totals = { added: 0, modified: 0, removed: 0, matchedCsv: 0 };
    try {
      const { pages, cursor } = await this.fetchSyncPages(item, item.cursor);
      const accountMap = await this.ensureAccounts(item, pages);
      this.db.transaction(() => {
        for (const p of pages) {
          const c = applyPlaidChanges(this.db, accountMap, p);
          for (const k of Object.keys(totals)) totals[k] += c[k];
        }
        this.db.prepare(`UPDATE items SET cursor = ?, last_synced_at = datetime('now'), error = NULL,
                         status = CASE WHEN status = 'login_required' THEN 'active' ELSE status END WHERE id = ?`).run(cursor, item.id);
      })();
    } catch (err) { throw this.handleItemError(item, err); }
    await this.refreshAccounts(item.id);
    return totals;
  }

  /**
   * Recovery: sync this Item again from the beginning (no cursor) to pick up any transaction that an older
   * version of the app skipped. Uses only /transactions/sync and /accounts/get (no extra cost). Existing rows are
   * updated in place; hand-set categories and notes are kept. Pending rows that Plaid no longer has are deleted
   * (they're stale). Posted rows Plaid no longer returns are kept and only counted, since they may simply be older
   * than the history Plaid still serves.
   */
  async resyncItem(itemId) {
    const item = this.activeItem(itemId);
    const totals = { added: 0, modified: 0, removed: 0, matchedCsv: 0, stalePendingDeleted: 0, postedNotAtPlaid: 0 };
    try {
      const { pages, cursor } = await this.fetchSyncPages(item, undefined);
      const accountMap = await this.ensureAccounts(item, pages);
      const seen = new Set();
      for (const p of pages) for (const t of [...(p.added || []), ...(p.modified || [])]) seen.add(t.transaction_id);
      for (const p of pages) for (const r of p.removed || []) seen.delete(typeof r === 'string' ? r : r.transaction_id);
      this.db.transaction(() => {
        for (const p of pages) {
          const c = applyPlaidChanges(this.db, accountMap, p);
          for (const k of Object.keys(c)) totals[k] += c[k];
        }
        const local = this.db.prepare(`SELECT t.id, t.plaid_transaction_id, t.pending FROM transactions t JOIN accounts a ON a.id = t.account_id
                                       WHERE a.item_id = ? AND t.source = 'plaid' AND t.split_parent_id IS NULL`).all(item.id);
        for (const t of local) {
          if (seen.has(t.plaid_transaction_id)) continue;
          if (t.pending) {
            this.db.prepare('UPDATE transactions SET duplicate_of = NULL WHERE duplicate_of = ?').run(t.id);
            this.db.prepare('DELETE FROM transactions WHERE id = ?').run(t.id);
            totals.stalePendingDeleted++;
          } else totals.postedNotAtPlaid++;
        }
        this.db.prepare(`UPDATE items SET cursor = ?, last_synced_at = datetime('now'), error = NULL,
                         status = CASE WHEN status = 'login_required' THEN 'active' ELSE status END WHERE id = ?`).run(cursor, item.id);
      })();
    } catch (err) { throw this.handleItemError(item, err); }
    await this.refreshAccounts(item.id);
    return totals;
  }

  async syncAll() {
    const items = this.db.prepare(`SELECT id, institution_name FROM items WHERE status IN ('active', 'login_required') AND access_token IS NOT NULL`).all();
    const results = [];
    for (const it of items) {
      try { results.push({ itemId: it.id, institution: it.institution_name, ok: true, ...(await this.syncItem(it.id)) }); }
      catch (e) { results.push({ itemId: it.id, institution: it.institution_name, ok: false, error: e.message, code: e.plaidCode }); }
    }
    return results;
  }

  /** After a successful update-mode Link session. */
  markRepaired(itemId) {
    this.db.prepare(`UPDATE items SET status = 'active', error = NULL WHERE id = ? AND status = 'login_required'`).run(itemId);
  }

  /** Disconnects at Plaid. The slot is NOT returned; transactions are kept. */
  async removeItem(itemId) {
    const client = this.requireClient();
    const item = this.db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
    if (!item) throw Object.assign(new Error('Unknown Item'), { status: 404 });
    if (item.access_token) {
      try { await client.itemRemove({ access_token: item.access_token }); } catch (err) { throw plaidError(err); }
    }
    this.db.prepare(`UPDATE items SET status = 'removed', access_token = NULL, error = NULL WHERE id = ?`).run(itemId);
  }

  /** Sandbox only: create a test Item without Plaid Link (First Platypus Bank, user_good / pass_good). */
  async sandboxCreateTestItem() {
    if (this.config.plaidEnv !== 'sandbox') throw Object.assign(new Error('Only available in sandbox'), { status: 400 });
    const client = this.requireClient();
    try {
      const { data } = await client.sandboxPublicTokenCreate({
        institution_id: 'ins_109508', initial_products: PRODUCTS,
        options: { override_username: 'user_transactions_dynamic', override_password: 'pass_good' },
      });
      return this.exchangePublicToken(data.public_token, {
        institution: { institution_id: 'ins_109508', name: 'First Platypus Bank' }, accounts: [],
      });
    } catch (err) { throw plaidError(err); }
  }
}

module.exports = { PlaidService, createPlaidClient, PRODUCTS };
