'use strict';
const { getSettings } = require('./db');

/**
 * Trial slot accounting. Every Item ever created in this environment counts — active, removed,
 * or discarded duplicates — because removing an Item does not give the slot back.
 */
function slotStatus(db, config) {
  const created = db.prepare('SELECT COUNT(*) n FROM items').get().n;
  const elsewhere = Math.max(0, parseInt(getSettings(db).slots_used_elsewhere || '0', 10) || 0);
  const used = created + elsewhere;
  const byStatus = Object.fromEntries(db.prepare('SELECT status, COUNT(*) n FROM items GROUP BY status').all().map(r => [r.status, r.n]));
  return {
    env: config.plaidEnv,
    limit: config.itemLimit,
    used,
    createdByApp: created,
    usedElsewhere: elsewhere,
    remaining: Math.max(0, config.itemLimit - used),
    canLink: used < config.itemLimit,
    byStatus,
  };
}

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Pre-Link check, before Plaid Link is opened: does an Item for a bank with this name already exist?
 * A match isn't automatically wrong (your wife's own login at the same bank is a separate Item),
 * so the UI asks for explicit confirmation rather than blocking.
 */
function precheckInstitutionName(db, typedName) {
  const t = norm(typedName);
  if (!t) return [];
  return db.prepare(`SELECT i.id, i.institution_name, i.status,
      (SELECT group_concat(a.name || ' ••' || IFNULL(a.mask, '?'), ', ') FROM accounts a WHERE a.item_id = i.id) AS accounts
    FROM items i WHERE i.status IN ('active', 'login_required')`).all()
    .filter(i => { const n = norm(i.institution_name); return n && (n.includes(t) || t.includes(n)); });
}

/**
 * Post-Link check, from Plaid Link's onSuccess metadata, before the public_token is exchanged.
 * Same institution + any matching account mask = the same login linked twice.
 */
function findDuplicateItem(db, institutionId, accounts) {
  if (!institutionId) return null;
  const masks = new Set((accounts || []).map(a => a.mask).filter(Boolean));
  const items = db.prepare(`SELECT * FROM items WHERE institution_id = ? AND status IN ('active', 'login_required')`).all(institutionId);
  for (const item of items) {
    const existing = db.prepare('SELECT name, mask FROM accounts WHERE item_id = ?').all(item.id);
    const overlap = existing.filter(a => a.mask && masks.has(a.mask));
    if (overlap.length) return { item, overlappingAccounts: overlap };
  }
  return null;
}

module.exports = { slotStatus, precheckInstitutionName, findDuplicateItem };
