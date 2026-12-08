# Personal Budget (local, Plaid Trial + CSV)

A budgeting app that runs only on your computer. It connects long-term accounts through Plaid's free Trial plan, and brings in churn (bonus) accounts by CSV import so they never use a Plaid slot.

- Node + Express, listening on **127.0.0.1 only**. Nothing is hosted anywhere.
- SQLite database in `data/`, with automatic daily backups in `data/backups/` (the newest 14 are kept).
- Sandbox and Production each keep their **own** database file, so test data never mixes with real data.

## 1. Install

Requires Node.js 20 or newer (LTS recommended).

```bash
cd budget-app
npm install
cp .env.example .env
```

Open `.env` in a text editor and fill in your keys from <https://dashboard.plaid.com/developers/keys>. **Don't paste your keys into a chat, email or issue.** `.env` and `data/` are in `.gitignore`.

```bash
npm start
```

Then open <http://localhost:3000>. If keys are missing, the app still runs in CSV-only mode.

## 2. Build and test in Sandbox first

With `PLAID_ENV=sandbox`:

- **Accounts → "+ Sandbox test bank"** creates a test Item without opening Link.
- **"Link a long-term bank…"** opens real Plaid Link. In Sandbox, pick any bank and log in with `user_good` / `pass_good`.
- Try the duplicate guard: link the same Sandbox bank twice. The second attempt is detected and discarded.
- Sandbox has its own slot counter, so experimenting there never touches Production slots.

Run the automated tests (they use a mocked Plaid client, so no keys or network are needed):

```bash
npm test
```

## 3. Switch to Production (Trial)

1. Stop the app (Ctrl+C).
2. In `.env`, set `PLAID_ENV=production` and fill in `PLAID_SECRET_PRODUCTION`.
3. `npm start`. The header badge turns red: **PRODUCTION (Trial): real data**.

Before linking, check **Plaid Dashboard → Usage/Billing** to see how many Production Items already exist, for example from testing in Plaid's Quickstart. Enter that number in **Settings → Plaid slots → "used outside this app"** so the counter is accurate. Plaid has no API that reports Trial usage, so the app counts locally and errs on the side of caution.

Some large banks (Chase, for example) connect through OAuth, and Plaid may require you to complete your application profile and company information in the Dashboard before they work in Production. If Link shows an OAuth or institution-not-enabled error, look in the Dashboard first. Retrying won't help, and every completed Link session can use a slot.

## How slots are protected

| Protection | What it does |
|---|---|
| Slot counter | Every Item ever created counts, including disconnected Items and discarded duplicates, because removing an Item never frees a slot. |
| Hard stop | The server refuses to create a link token once `used ≥ PLAID_ITEM_LIMIT` (10). |
| Pre-Link check | You type the bank name before Link opens. If you already have that bank, you're pointed to **Reconnect** and must confirm it's a *different login* (e.g. your wife's own username). |
| Post-Link check | Before the token is exchanged, institution + account masks are compared with existing Items. A duplicate is **not** exchanged or synced and is recorded as a used slot. (Plaid creates the Item as soon as Link finishes, so it still counts.) |
| Reconnect = update mode | A broken login (`ITEM_LOGIN_REQUIRED`) is repaired with Link *update mode* on the existing Item. It never creates a new one. |
| Churn checkbox | The link dialog asks you to confirm the account is long-term. Churn accounts are added as CSV accounts. |

## Staying on the free plan

The app only requests the **Transactions** product and only calls:

`/link/token/create`, `/item/public_token/exchange`, `/transactions/sync`, `/accounts/get`, `/item/remove`, and, in Sandbox only, `/sandbox/public_token/create`.

It never calls `/accounts/balance/get` (real-time Balance) or `/transactions/refresh`, which are billed separately. It also uses no webhooks, Auth, Identity, Investments or Liabilities. Balances come from `/accounts/get`, which Plaid updates when it refreshes transactions (typically a few times a day), so they may lag the bank's website by a few hours. Don't add products in the Dashboard or in `src/plaidService.js` unless you've confirmed they're free on your plan.

## Using it

**Accounts**: link long-term banks, Sync, Reconnect, or Disconnect (with a warning that the slot isn't returned). Add churn accounts with **+ Add CSV account**. **Import CSV** works on any account:
- The column mapping (date, description, single amount or debit/credit, sign convention, date format, optional running balance) is **remembered per bank**, so next month's import from the same bank, or your wife's account there, maps itself.
- Summary lines that some banks put above the header are skipped automatically.
- Re-importing an overlapping date range is safe: already-imported rows are skipped. Two identical rows on the same day (two $5 coffees) are both kept.

**Dedupe across Plaid and CSV**: if a CSV row and a Plaid transaction in the same account have the same amount within ±3 days, Plaid's copy is kept and the CSV row is hidden (Transactions → "Show hidden duplicates" → "Not a duplicate" to undo).

**Transactions**: change a category from the dropdown, and optionally create a "description contains…" rule in the same step. Hand-set categories (✎) are never overwritten by rules; ↺ hands one back to the rules.

**Rules**: first match wins (priority, then longest pattern). With no matching rule, Plaid's category is used; unmatched CSV rows are Uncategorized. Make a rule mapping your district's payroll description to **Paycheck**.

**Categories**: *Transfer* and *Credit Card Payment* are transfer categories and are excluded from spending and income. Moving churn money between accounts or paying a card therefore isn't double-counted. Bonuses go in **Bank Bonus**, which is kept separate from salary.

**Budgets**: a monthly amount per category, plus optional one-month overrides.

**Income**: built for a 10-month pay schedule. July and August are marked "no paycheck expected" instead of looking like missing income. Each Jul–Jun year shows total paychecks, a projected total for the year in progress, and the 12-month average. The page also shows the summer cushion you need and how much to set aside each paycheck month. Pay months, frequency, payday and year start are in **Settings**.

**Bonuses**: amount, DD count/total, other requirements, opened date, deadline, minimum days to keep open, posted date and status, with computed:
- **Switch DD by**: assumes a DD change takes one pay cycle (the first payday after you submit still goes to the old account) and skips no-paycheck months. If too few paydays remain before the deadline, as with a summer deadline, you get a warning.
- **Safe to close**: the later of the bonus posting date and opened + minimum days.
- **Next step**, DD deposits actually seen in the linked CSV account, and bonuses posted per year (usually reported on a 1099-INT).

## Your data

- `data/budget-<env>.db`: everything, including Plaid access tokens. They're stored unencrypted, so keep full-disk encryption (FileVault or BitLocker) turned on.
- `data/backups/`: daily copies. To restore, stop the app and copy a backup over the database file.
- **Settings → Export transactions** downloads a CSV of all transactions.

## Security notes

- The server binds to 127.0.0.1 and rejects requests whose Host isn't localhost, which blocks DNS-rebinding attacks.
- State-changing API calls require a custom header that other websites can't send, which blocks cross-site requests.
- The only external script is Plaid Link from `cdn.plaid.com`, which Plaid requires to be loaded from its CDN.

## Project layout

```
server.js              entry point (localhost only, daily backups)
src/config.js          .env loading; PLAID_ENV switch
src/db.js              schema, default categories/settings, backups
src/plaidService.js    all Plaid calls (link, exchange, sync, balances, remove)
src/slots.js           slot counting + duplicate detection
src/ledger.js          inserting Plaid/CSV transactions with dedupe
src/csv.js             CSV parsing, date/amount parsing, mapping
src/categorize.js      rules + Plaid category mapping
src/paySchedule.js     paydays on a 10-month schedule
src/reports.js         overview, budgets, income, bonus tracker
src/app.js             HTTP API
public/                the UI (plain HTML/CSS/JS, no build step)
test/app.test.js       tests with a mocked Plaid client
```
