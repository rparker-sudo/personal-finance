# Recon map: Monarch (web)

Scope: the day-to-day loop (dashboard, accounts, transactions, cash flow, reports, budget, recurring, goals).
For: one household's private, localhost-only app. Not for sale or hosting.
Date: 2026-12-31

## Sources

Read as search-result extracts only: help.monarch.com was not reachable from the build environment, and no account
or screenshots were available. Layout details are therefore lower confidence than feature behaviour.

| # | source | URL |
| --- | --- | --- |
| 1 | Dashboard | https://help.monarch.com/hc/en-us/articles/360058127551-Customizing-Your-Dashboard |
| 2 | Getting started (section roles) | https://help.monarch.com/hc/en-us/articles/360048393272-Getting-Started-with-Monarch |
| 3 | Flex budgeting | https://help.monarch.com/hc/en-us/articles/32125337244052-Using-Flex-Budgeting |
| 4 | Rollovers | https://help.monarch.com/hc/en-us/articles/4411119762196-Rollover-Budgets |
| 5 | Editing transactions | https://help.monarch.com/hc/en-us/articles/360048393532-Editing-Transactions |
| 6 | Splitting | https://help.monarch.com/hc/en-us/articles/360050178492-Splitting-Transactions |
| 7 | Cash flow | https://help.monarch.com/hc/en-us/articles/20504904768020-Cash-Flow |
| 8 | Reports | https://help.monarch.com/hc/en-us/articles/21846787088916-Using-Reports |
| 9 | Recurring | https://help.monarch.com/hc/en-us/articles/4890751141908-Tracking-Recurring-Expenses-and-Bills |
| 10 | Save up / pay down goals | https://help.monarch.com/hc/en-us/articles/44373182867476-Using-Save-Up-Goals |

## Core loop

New transactions arrive, you review and categorise them, and the budget and dashboard tell you where you stand.

## Screens

| ID | screen | route | purpose | key components |
| --- | --- | --- | --- | --- |
| S01 | Dashboard | #dashboard | where do I stand | customisable widgets |
| S02 | Accounts | #accounts | what do I have and owe | net worth chart, grouped accounts, summary |
| S03 | Transactions | #transactions | review and fix | day groups, filters, detail drawer, split, bulk edit |
| S04 | Cash flow | #cash-flow | in vs out | period bars, metrics, Sankey, breakdown |
| S05 | Reports | #reports | slice history | range, group-by, filters |
| S06 | Budget | #budgets | plan the month | category groups, flex buckets, rollover, summary |
| S07 | Recurring | #recurring | what is due | calendar, list, manage |
| S08 | Goals | #goals | plan ahead | save up, pay down |

Existing screens with no counterpart, kept: Forecast, Income, Bonuses, Rules, Settings.

## Flows

```
F01 Review new transactions    S01 -> S03 (Needs review) -> mark reviewed          3 clicks
F02 Split a transaction        S03 -> detail -> split -> save
    edge: parts don't add up; the bank later changes the amount; pending becomes posted
F03 Set this month's budget    S06 -> type an amount
    edge: this-month override; rollover; no budget yet (fill from averages)
F04 See where money went       S04 -> pick period -> flow / category -> S03
F05 Create and fund a goal     S08 -> new goal -> add money
F06 Check what's due           S07 -> calendar
```

## Out of scope

Their aggregator network, hosted accounts and sharing, AI assistant, bill sync, credit score. Investment holdings
need a paid Plaid product, which this app deliberately does not request.

## Size

8 screens, 6 flows, 6 new tables. Hard parts: splits that survive bank updates, net worth history. Size: M.
