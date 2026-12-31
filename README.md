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

To look around without touching your own data, run `npm run demo` and open <http://localhost:3001>. It fills a temporary database with made-up accounts and never opens `data/` or contacts Plaid.

Run the automated tests (they use a mocked Plaid client, so no keys or network are needed):

```bash
npm test
```

## 3. Switch to Production (Trial)

1. Stop the app (Ctrl+C).
2. In `.env`, set `PLAID_ENV=production` and fill in `PLAID_SECRET_PRODUCTION`.
3. `npm start`. The badge at the bottom of the sidebar turns red: **PRODUCTION (Trial): real data**.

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

`/link/token/create`, `/item/public_token/exchange`, `/transactions/sync`, `/accounts/get`, `/item/remove`, and, in Sandbox only, `/sandbox/public_token/create`. The diagnose script (below) also calls `/item/get`, an Item-management call that isn't a billed product.

It never calls `/accounts/balance/get` (real-time Balance) or `/transactions/refresh`, which are billed separately. It also uses no webhooks, Auth, Identity, Investments or Liabilities. Balances come from `/accounts/get`, which Plaid updates when it refreshes transactions (typically a few times a day), so they may lag the bank's website by a few hours. Don't add products in the Dashboard or in `src/plaidService.js` unless you've confirmed they're free on your plan.

## Using it

The sidebar holds every page. On a phone-sized window it opens from the menu button. The button at the bottom switches between light and dark, and the one beside the title shrinks the sidebar to icons.

**Dashboard**: net worth, spending against last month, budget, cash until payday, latest transactions, what's coming up, goals and insights. **Customize** hides and reorders them.

**Accounts**: link long-term banks, Sync, Reconnect, or Disconnect (with a warning that the slot isn't returned). Add churn accounts with **Add CSV account**. **Import CSV** works on any account:
- The column mapping (date, description, single amount or debit/credit, sign convention, date format, optional running balance) is **remembered per bank**, so next month's import from the same bank, or your wife's account there, maps itself.
- Summary lines that some banks put above the header are skipped automatically.
- Re-importing an overlapping date range is safe: already-imported rows are skipped. Two identical rows on the same day (two $5 coffees) are both kept.

The net worth chart uses the balances the app records each day. For days before it started recording, it works backwards from your transactions, and accounts without transactions are held flat.

**Dedupe across Plaid and CSV**: if a CSV row and a Plaid transaction in the same account have the same amount within ±3 days, Plaid's copy is kept and the CSV row is hidden (Transactions → "Show hidden duplicates" → "Not a duplicate" to undo).

**Transactions**: change a category from the dropdown, and optionally create a "description contains…" rule in the same step. Hand-set categories are never overwritten by rules. Choose a transaction's name to open its details:
- **Split** it across categories. The parts always add up to the original, and stay in place if the bank later posts or corrects it.
- **Tags** and notes. Reports can be filtered by tag, for example everything from one trip.
- **Reviewed**: new transactions count in the sidebar badge until you mark them. **Needs review** lists them.
- **Count in budgets and reports**: turn off to leave one out without deleting it.
- **Let rules decide** hands a category you set by hand back to the rules.

**Select** changes many at once. Filters are kept in the address, so you can bookmark a view.

**Cash flow**: income, spending and net by month, quarter or year. Choose a period to see where its money went, as a flow diagram or by category, group or merchant. **Reports** does the same for any dates, account or tag, compared with the period before.

**Rules**: first match wins (priority, then longest pattern). A rule can apply only to money going out, only to money coming in, or both, so a refund doesn't land in a spending category. With no matching rule, Plaid's category is mapped to one of your categories; anything left is Uncategorized.

**Categories** (Settings): your own spending categories and income sources. You can add, rename (history follows the new name), archive (hidden from pickers, history kept) and restore them. Each income source is tracked separately. Roles:
- **Paycheck**: counts as salary on the Income page and for bonus direct deposits.
- **Reimbursable spending** and **Reimbursement**: compared with each other so you can see what you're still owed.

*Transfer* and *Credit Card Payment* (and any category you set to Transfer, such as Savings) are never counted as spending or income. Moving money between accounts or paying a card therefore isn't double-counted. Bonuses go in **Bank Bonus**, which is kept separate from salary.

**Budget**: two styles, and you can switch at any time.
- **By category**: a budget for each category, in groups like Home, Bills and Food.
- **Flex**: fixed and non-monthly costs are planned by category, and one number covers everything flexible.
- **Rollover** (choose a category's name): what's left, or overspent, carries into the next month. Changing the every-month amount also changes what earlier months carried.
- **Fill in from my averages** suggests amounts for categories without a budget.
- **Income** table: planned, received and difference per source, plus what each source's schedule expects that month. A biweekly source shows its 3-payday months.
- Planned and actual net for the month.
- Amounts apply every month. Choose a category's name to override one month only, for example a 3-paycheck month, a holiday or a yearly bill. $0 means nothing is planned that month.

**Recurring**: bills and income for the month as a calendar or list, marked paid, late, missed or a different amount. **Manage** is where you set them up.

**Set-aside funds** (Goals): for bills that come once or twice a year, such as property tax or insurance, that you save for monthly in a savings vault.
1. **Set aside for a bill**: the monthly amount, the savings account, and what the vault holds now. If you've paid the bill but haven't moved the money yet, enter the vault's balance as of the day *before* you paid.
2. **Add the bill** from the fund's card. If the due dates aren't exactly six months apart, choose *Monthly* and check only the due months. The fund shows whether you're on track and what would fix a shortfall.
3. Each month's deposit is added on its day. If the vault is an account of its own, check **This account holds only this fund**: the app then uses its real balance, deposits and transfers, and tells you if a month's deposit doesn't show up within a week. Otherwise the app assumes it happened; under **Edit** you can enter what the vault really holds or set a skipped deposit to 0.
4. When the bill is charged (in the fund's category), the fund pays for it: the budget doesn't go over, and "Cash after cards" doesn't drop. You're reminded to move the money out of the vault. A matching transfer out of savings marks that done, or press **I moved it**.

In the budget, the month's cost is the amount you set aside, not the bill. The Dashboard, Cash flow and Reports still show the bill in the month it was charged.

**Goals**: save toward a target, or plan when a card or loan is paid off and what the interest will cost. Adding to a goal only keeps track; it doesn't move money. You're warned if goals count more than an account holds.

**Forecast**:
- **Spending cash** is your checking balance (savings and churn accounts are left out; change this per account).
- **Owed on credit cards** counts card purchases the moment you make them. **Cash after cards** is what's really yours today.
- **Safe to spend** is what's left before the next paycheck after bills and card payments due before then.
- A 60-day projection adds each income source on its paydays, subtracts bills on their due dates, and subtracts each card's payment on its due date.
- **Credit cards**: on each card, choose *Set days* and enter its statement closing day, its payment due day, and the account it's paid from. The app estimates the statement balance and amount due from your balance and transactions; charges after the closing date roll into the next due date.
- **Bills** and **Income sources** (Recurring → Manage): weekly, every 2 weeks, twice a month, monthly, quarterly, every 6 months, yearly, or irregular. You can also limit them to certain months. Each payment is matched by description or category and marked paid, late or missed. "Found in your transactions" suggests repeating charges and deposits you haven't set up yet.

**Insights** (Dashboard and Budget):
- categories over budget or on pace to go over, and budgets that are always over or always under
- spending with no budget
- last month's net, and reimbursements still owed
- new and yearly subscriptions
- 3-payday and no-payday months
- set-aside funds that are short, covered, or ready to be moved
- low or negative projected cash, and card payments due soon
- uncategorized transactions

**Starting from your own budget**: drop a `budget-setup.json` file into `data/` and start the app. It's applied once and then renamed to `budget-setup.applied-<date>.json`. It creates your categories, budgets, income sources with schedules and rules, and archives the starter categories you don't use. The format is documented at the top of `src/setup.js`. After that, everything is managed in the app. Like everything else in `data/`, the file is gitignored.

**Income**: a **By source** table shows each source month by month, with its 12-month total and average and what's expected next month. The page is also built for a 10-month pay schedule. July and August are marked "no paycheck expected" instead of looking like missing income. Each Jul–Jun year shows total paychecks, a projected total for the year in progress, and the 12-month average. The page also shows the summer cushion you need and how much to set aside each paycheck month. Pay months, frequency, payday and year start are in **Settings**.

**Bonuses**: amount, DD count/total, other requirements, opened date, deadline, minimum days to keep open, posted date and status, with computed:
- **Switch DD by**: assumes a DD change takes one pay cycle (the first payday after you submit still goes to the old account) and skips no-paycheck months. If too few paydays remain before the deadline, as with a summer deadline, you get a warning.
- **Safe to close**: the later of the bonus posting date and opened + minimum days.
- **Next step**, DD deposits actually seen in the linked CSV account, and bonuses posted per year (usually reported on a 1099-INT).

## Your data

- `data/budget-<env>.db`: everything, including Plaid access tokens. They're stored unencrypted, so keep full-disk encryption (FileVault or BitLocker) turned on.
- `data/backups/`: daily copies. To restore, stop the app and copy a backup over the database file.
- `data/backups/before-redesign-*.db`: a copy made once, just before the 2026 redesign upgraded your database. It's never deleted automatically.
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
src/cashflow.js        bills/income schedules, card statements, cash projection
src/funds.js           set-aside funds for occasional bills
src/insights.js        budget insights
src/analytics.js       net worth, cash flow, reports, spending pace
src/groups.js          category groups and flex budget types
src/goals.js           goals and debt payoff
src/setup.js           one-time budget-setup.json import
src/paySchedule.js     paydays on a 10-month schedule
src/reports.js         overview, budgets, income, bonus tracker
src/app.js             HTTP API
public/                the UI (plain HTML/CSS/JS, no build step): views/ has one file per page,
                       tokens.css the colours and sizes, charts.js the charts
scripts/demo.js        made-up data for npm run demo
replica/               design notes and feature comparison behind the 2026 redesign
test/                  tests with a mocked Plaid client
```

## Troubleshooting: a transaction is missing

```bash
npm run diagnose -- "Primary share"
```

Use any part of the account name, its last 4 digits, or its local id. The script opens the database **read-only** and asks Plaid (no paid calls) for:

- the account's database row and its newest transactions;
- `/item/get`: when Plaid last pulled transactions from the bank (`last_successful_update`) and whether its last attempt failed;
- `/accounts/get`: the accounts Plaid has for that login, and whether each one has a row in the app;
- `/transactions/sync` from your saved position (what the next Sync would bring) and from the beginning (everything Plaid has), compared with your database.

It ends with findings. "Every transaction Plaid has … is in your database" means Plaid hasn't received the transaction from the bank yet; wait for Plaid's next refresh and Sync again. "APP PROBLEM: Plaid has N transaction(s) … NOT in your database" means the app missed them; recover with:

```bash
npm run diagnose -- "Primary share" --resync
```

That backs up the database first, then re-syncs that bank from the beginning. Existing transactions keep their categories and notes. The full report is saved as `data/diagnose-<time>.json`.

Sync never skips a transaction: if Plaid sends one for an account the app doesn't have yet, the app adds the account (from `/accounts/get`). If Plaid can't identify the account, the sync fails with a message, saves nothing, and keeps its position, so the next Sync tries again with nothing lost.
