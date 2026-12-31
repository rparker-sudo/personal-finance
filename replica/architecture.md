# Architecture

Stack unchanged: Express + SQLite on 127.0.0.1, plain HTML/CSS/JS, no build step, no new dependencies.

## Schema changes (additive, applied by `migrate()` in src/db.js)

| table | change |
| --- | --- |
| transactions | `is_split`, `split_parent_id`, `reviewed`, `excluded` |
| categories | `grp`, `bucket` (fixed, nonmonthly, flex), `rollover_from` |
| tags, transaction_tags | new |
| goals, goal_contributions | new |
| balance_snapshots | new, one row per account per day |

Everything already in the database is marked reviewed, so the review queue starts empty.

## The parts that bite

- **Splits**: the original row stays (sync and dedupe need it) but is left out of totals; its parts are ordinary rows.
  Parts are deleted with the original. If the bank changes the amount, a trigger undoes the split, because the parts no
  longer add up. When a pending charge posts, or Plaid replaces a CSV row, splits, tags and notes move across.
- **Net worth history**: walks back from today's balance using transactions; saved daily snapshots win where they exist.
- **Rollover**: starts in the month you turn it on, never retroactively.
