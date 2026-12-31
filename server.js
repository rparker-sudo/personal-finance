'use strict';
const path = require('path');
const { loadConfig } = require('./src/config');
const { openDb, backupDb } = require('./src/db');
const { PlaidService } = require('./src/plaidService');
const { createApp } = require('./src/app');
const { snapshotBalances } = require('./src/analytics');
const { applySetupFileIfPresent } = require('./src/setup');

const config = loadConfig();
const dbFile = path.join(config.dataDir, `budget-${config.plaidEnv}.db`);
const db = openDb(dbFile);
const plaid = new PlaidService(db, config);
const app = createApp({ db, config, plaid });

const HOST = '127.0.0.1'; // never listen on the network
app.listen(config.port, HOST, () => {
  console.log(`Budget app: http://localhost:${config.port}`);
  console.log(`Plaid environment: ${config.plaidEnv.toUpperCase()}${config.plaidConfigured ? '' : ' (keys not set: CSV-only mode)'}`);
  console.log(`Database: ${dbFile}`);
});

const doBackup = () => { snapshotBalances(db); return backupDb(db, config.dataDir, config.plaidEnv)
  .then(f => console.log(`Backup written: ${path.basename(f)}`))
  .catch(e => console.error('Backup failed:', e.message)); };
// Back up first, then apply a one-time data/budget-setup.json if you've put one there.
doBackup().then(() => {
  try { applySetupFileIfPresent(db, config.dataDir); } catch (e) { console.error('budget-setup.json was not applied:', e.message); }
});
setInterval(doBackup, 24 * 60 * 60 * 1000).unref();

const shutdown = () => { try { db.close(); } finally { process.exit(0); } };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
