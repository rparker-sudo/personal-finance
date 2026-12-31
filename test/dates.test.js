'use strict';
// "Today" must be the computer's local date. Runs as a US Pacific user in the evening, when UTC is already
// on the next day (and here the next month). node --test gives each file its own process, so TZ stays here.
process.env.TZ = 'America/Los_Angeles';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb, backupDb } = require('../src/db');
const { createApp } = require('../src/app');
const { todayStr, thisMonthStr } = require('../src/dates');
const ui = require('../public/dates');
const cf = require('../src/cashflow');
const reports = require('../src/reports');
const { insights } = require('../src/insights');
const { applySetupFileIfPresent } = require('../src/setup');
const { diagnoseAccount } = require('../src/diagnose');

const EVENING = '2026-11-30T17:30:00-08:00'; // = 2026-12-01T01:30Z
const at = (t, iso) => t.mock.timers.enable({ apis: ['Date'], now: Date.parse(iso) });
const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-dates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const addBill = db => db.prepare(`INSERT INTO recurring (direction, name, amount, frequency, anchor_date)
  VALUES ('out', 'Rent', 100, 'monthly', '2026-11-30')`).run();

for (const [name, iso, day] of [
  ['evening, standard time', EVENING, '2026-11-30'],
  ['evening, daylight time', '2026-07-31T17:05:00-07:00', '2026-07-31'],
  ["New Year's Eve, last minute", '2026-12-31T23:59:00-08:00', '2026-12-31'],
  ['just after midnight', '2026-12-01T00:00:00-08:00', '2026-12-01'],
]) {
  test(`today is the local date on both sides: ${name}`, t => {
    at(t, iso);
    assert.equal(todayStr(), day);
    assert.equal(thisMonthStr(), day.slice(0, 7));
    assert.equal(ui.today(), day);
    assert.equal(ui.thisMonth(), day.slice(0, 7));
  });
}

test('UI shows stored UTC timestamps in local time', () => {
  assert.equal(ui.localStamp('2026-12-01 01:30:05'), '2026-11-30 17:30:05');
  assert.equal(ui.localStamp('2026-08-01 00:05:00'), '2026-07-31 17:05:00');
  assert.equal(ui.localStamp(null), '');
});

test('evening: API defaults use the local day and month', async t => {
  const db = openDb(':memory:');
  addBill(db);
  const app = createApp({ db, config: { plaidEnv: 'sandbox', dataDir: tmp(t) }, plaid: {} });
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => server.close());
  at(t, EVENING);
  const call = async (method, url, body) => {
    const res = await fetch(`http://localhost:${server.address().port}/api${url}`, {
      method, headers: { 'Content-Type': 'application/json', 'X-Budget-App': '1' }, body: body && JSON.stringify(body) });
    assert.equal(res.status, 200, url);
    return res.json();
  };

  assert.equal((await call('GET', '/budgets')).month, '2026-11');
  assert.equal((await call('GET', '/overview')).thisMonth, '2026-11');
  assert.equal((await call('GET', '/cashflow')).today, '2026-11-30');
  assert.equal((await call('GET', '/recurring'))[0].next.date, '2026-11-30');
  const rent = (await call('GET', '/calendar')).find(r => r.date === '2026-11-30');
  assert.equal(rent.status, 'upcoming', 'a bill due today is not late yet');

  const { id } = await call('POST', '/recurring', { name: 'Side gig', direction: 'in', frequency: 'irregular' });
  assert.equal(db.prepare('SELECT anchor_date FROM recurring WHERE id = ?').get(id).anchor_date, '2026-11-30');
});

test('evening: report, insight and diagnosis defaults use the local day', async t => {
  const db = openDb(':memory:');
  addBill(db);
  at(t, EVENING);
  assert.deepEqual(insights(db), insights(db, { today: '2026-11-30' }));
  const current = reports.incomeReport(db).years.flatMap(y => y.months).filter(m => m.current);
  assert.deepEqual(current.map(m => m.month), ['2026-11']);
  const bonus = { status: 'opened', deadline_date: '2026-11-30' };
  assert.deepEqual(reports.bonusInsights(db, bonus, {}), reports.bonusInsights(db, bonus, {}, '2026-11-30'));
  assert.equal(cf.scheduleWithStatus(db, db.prepare('SELECT * FROM recurring').get(), '2026-11-30', '2026-11-30')[0].status, 'upcoming');

  // Newest Plaid transaction is from yesterday (local), so Plaid isn't reported as behind.
  db.prepare(`INSERT INTO items (id, plaid_item_id, access_token, institution_name) VALUES (1, 'it', 'tok', 'Bank')`).run();
  db.prepare(`INSERT INTO accounts (id, item_id, plaid_account_id, source, name, institution_name) VALUES (1, 1, 'a', 'plaid', 'Checking', 'Bank')`).run();
  db.prepare(`INSERT INTO transactions (account_id, source, plaid_transaction_id, date, amount, description) VALUES (1, 'plaid', 't', '2026-11-29', -5, 'X')`).run();
  const client = {
    itemGet: async () => ({ data: { item: {}, status: {} } }),
    accountsGet: async () => ({ data: { accounts: [{ account_id: 'a', name: 'Checking' }] } }),
    transactionsSync: async () => ({ data: { added: [{ transaction_id: 't', account_id: 'a', date: '2026-11-29', amount: 5, name: 'X' }], modified: [], removed: [], next_cursor: '1', has_more: false } }),
  };
  const { verdict } = await diagnoseAccount(db, client, 'Checking');
  assert.ok(verdict.some(v => /Every transaction Plaid has/.test(v)));
  assert.ok(!verdict.some(v => /has not received the missing transaction/.test(v)));
});

test('evening: backup and applied-setup files are named with the local date', async t => {
  const dir = tmp(t), db = openDb(path.join(dir, 'x.db'));
  t.after(() => db.close());
  at(t, EVENING);
  assert.equal(path.basename(await backupDb(db, dir, 'sandbox')), 'budget-sandbox-2026-11-30.db');
  fs.writeFileSync(path.join(dir, 'budget-setup.json'), '{}');
  applySetupFileIfPresent(db, dir, () => {});
  assert.ok(fs.existsSync(path.join(dir, 'budget-setup.applied-2026-11-30.json')));
});

test('no source file takes today from UTC', () => {
  const root = path.join(__dirname, '..');
  const js = dir => fs.readdirSync(path.join(root, dir), { recursive: true }).filter(f => f.endsWith('.js')).map(f => path.join(dir, f));
  for (const f of ['server.js', ...js('src'), ...js('public')]) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    // A full timestamp (slice(0, 19), or no slice) is fine; a date or month cut from the current UTC time is not.
    assert.doesNotMatch(src, /new Date\((Date\.now\(\))?\)\s*\.(toISOString\(\)\s*\.(slice|substring|substr)\(0,\s*(7|10)\)|toISOString\(\)\s*\.split|toJSON|getUTC)/, f);
    assert.doesNotMatch(src, /\bdate\('now'|CURRENT_DATE/i, f);
  }
});
