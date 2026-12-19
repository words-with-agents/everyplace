# Everyplace

## Where data lives

Every stored value belongs to one of three layers. Decide the layer before you add a table, a column or a file, and write its retention budget in the same change.

| Layer | Where | What belongs there |
| --- | --- | --- |
| Hosted | Cloudflare D1 on everyplace.dev (`server/databases/default/`), with cold months in `vite-hub/blob` | The control plane: profiles, items, grants, pairings, tokens. The profile's event history: typed events (kind, version, data) through `vite-hub/events`. Short-lived queues between the web and computers, such as webhook deliveries and reset requests, with a short lifetime. The current state of each computer, one row per computer, overwritten on each report (`teleproxy_reports`, `computer_jobs`). |
| Primary computer | The computer in `primaryMachineId`, local SQLite under `~/.local/share/everyplace/` | High-frequency history that only this computer produces, such as Teleproxy quota snapshots. The web reads it from that computer over FleetLink and never copies it to D1. |
| Every computer | Local files on each paired computer | Credentials and secrets, caches, usage databases, scan cursors and short-lived state, such as cooldowns, recovery claims and the sync revision. |

Why: D1 is billed per row read and written and is capped per database. The profile's event history is worth keeping, so it moves instead of expiring: each profile keeps up to 2 GB of recent months in D1, and older months move compressed to `vite-hub/blob`. Nothing in that history is deleted by age. A profile's history stops at 25 GB: Everyplace then stops recording high-volume events, such as sessions and summaries, keeps recording configuration changes, and says so in the UI. A sample taken every few minutes would fill that budget fast, so samples stay on the primary computer, where they cost megabytes the user already owns.

To place a new value, ask in order:

1. Does the web or another computer need it to act, such as a setting, a grant, a queued request or a sign-in? Store it in D1.
2. Is it something that happened in the profile, such as a change, a publish or a session? Record it as a typed event in the profile's history.
3. Is it a sample taken on a schedule by one computer, such as a quota reading? Store it on the primary computer and add a FleetLink reader (see below).
4. Does only this computer use it? Keep it in a local file on that computer.

## Storage rules

These hold for D1 and local SQLite alike. The profile's event history follows its own budget above: it moves to cold storage instead of being deleted by age.

1. **Record transitions.** Write a row when something changes: an account switched, a quota crossed a threshold, a skill was published. A poller that writes the same value every minute fills a table with duplicates. Compare with the last stored value and skip the write when nothing changed.
2. **Compact series by age.** Keep hourly samples for 30 to 90 days, then fold each day into one row with its minimum, maximum and final value. `compactDaily` in `packages/ai-recovery/local-store.mjs` does this.
3. **Store metadata, not payloads.** Keep kinds, counts, outcomes, times and hashes. Prompts, transcripts, paths, error text and request bodies stay on the computer that produced them. For the same reason, `webhook_deliveries.payload` is cleared once a computer reports on the delivery or it expires.
4. **Give every table a budget.** Next to the schema, a named constant or a one-line SQL comment states how long rows live, how many are kept or where they move, and why that fits its readers. A table that holds one row per key and overwrites it says so instead. A table with no written budget does not merge.

## Reuse these

- **The primary computer.** `primaryMachineId` is chosen in **Computers** and through `everyplace.primary`. Read it; don't add a second "main computer" setting.
- **FleetLink history.** The web reads the primary computer's local history through `history.describe` and `history.read` (`cli/src/link-history.mjs`), served by `everyplace link serve`. In the browser, `usePrimaryMachine(primaryMachineId)` finds the paired connection that is the primary and calls `read(reader, params)`. To expose a new history, add one function to `readers` in `link-history.mjs`. It inherits the 200-row and 256 KB cap and the `read` scope. Don't open a second channel or add a D1 endpoint for the same data.
- **Local SQLite.** Open every file the CLI or Teleproxy writes with `openLocalStore` and call `maintain` with the file's budgets (`@everyplace/ai-recovery/local-store`). It sets WAL limits and runs batched deletes, `PRAGMA optimize` and a WAL truncate at most once an hour per file. `actions.db` holds automatic actions and recovery state, and `workflows.db` holds workflow runs.
- **Pruning in D1.** Only queues, sign-in state and other short-lived rows are pruned. Prune on write, 100 rows per statement, inside the same batch as the insert: `rowid IN (SELECT rowid FROM t WHERE <expired> LIMIT 100)`. See `createPairing` in `server/utils/everyplace.ts` and `server/utils/sessions.ts`.

## Current budgets

| Table or file | Budget |
| --- | --- |
| Profile event history | up to 2 GB per profile in D1, older months compressed to `vite-hub/blob`, 25 GB in total, never deleted by age |
| `webhook_deliveries` | 14 days, payload cleared once a computer reports on it |
| `loadout_pairings`, `session` | used or expired rows swept 100 at a time when a new one is created |
| `teleproxy_reports`, `computer_jobs`, `connection_inventory` | one row per computer or profile |
| `actions.db` | actions 90 days, recovery deaths and claims 7 days, closed threads 3 days |
| `teleproxy.db` | 90 days of daily counters |
| `claude-rotation.db` | cooldowns 7 days after they end, newest 10,000 session owners |
| `usage/usage.db` | 2 years of events |
| `workflows.db`, `*-shared.db` | 90 days |

Tables that still expire activity by age (`computer_actions`, `computer_sessions`, `loadout_usage`, `workflow_days`, `limitation_days`, `direct_limitations`) are moving into the profile's event history. Don't add another table like them.

Change a budget here and beside the schema in the same commit.
