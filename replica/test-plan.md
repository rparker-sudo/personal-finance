# Test plan

Automated: `npm test`.

By browser (`npm run demo`), last run 2026-12-31 in Chromium, all passing:

- Every page at 1440 px light and dark and 390 px light: no script errors, no sideways scrolling, no failed loads. Repeated with an empty database.
- F01 review: mark one reviewed, the badge drops, the queue shortens.
- F02 split: second part fills in, save, reopen, remove.
- F03 budget: edit in place, one-month override, rollover, flex number, fill from averages.
- F04 cash flow: pick a period with the keyboard, drill down to its transactions.
- F05 goals: create and add money.
- F06 recurring: open from the calendar, change month, add a suggestion.
- Also: search, tags, bulk tag, category with a rule, CSV and account dialogs, customize, theme and sidebar kept after reload, phone menu, old addresses.

Not covered: real Plaid Link (its CDN was blocked where this was built), Safari, Firefox, screen readers.
