'use strict';
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

function loadConfig(env = process.env) {
  const plaidEnv = (env.PLAID_ENV || 'sandbox').trim().toLowerCase();
  if (!['sandbox', 'production'].includes(plaidEnv)) {
    throw new Error(`PLAID_ENV must be "sandbox" or "production" (got "${plaidEnv}").`);
  }
  const secret = plaidEnv === 'production' ? env.PLAID_SECRET_PRODUCTION : env.PLAID_SECRET_SANDBOX;
  const limit = parseInt(env.PLAID_ITEM_LIMIT || '10', 10);
  return {
    plaidEnv,
    clientId: (env.PLAID_CLIENT_ID || '').trim(),
    secret: (secret || '').trim(),
    plaidConfigured: Boolean((env.PLAID_CLIENT_ID || '').trim() && (secret || '').trim()),
    itemLimit: Number.isFinite(limit) && limit > 0 ? limit : 10,
    port: parseInt(env.PORT || '3000', 10),
    dataDir: env.BUDGET_DATA_DIR || path.join(__dirname, '..', 'data'),
  };
}

module.exports = { loadConfig };
