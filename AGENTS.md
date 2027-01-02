# Everyplace

## Focused CLI tests

For `test/gateway.test.ts` or `test/workflows-local.test.ts` alone, a fresh worktree needs only `pnpm install --frozen-lockfile --ignore-scripts`. Both files run without Nuxt preparation or package builds. Use the normal install for other suites. For example, the unpair tests in `test/limitations-local.test.ts` load the built Teleproxy launcher.

On a busy Linux disk, flushing disposable SQLite databases can take minutes. If `TMPDIR` is unset and `XDG_RUNTIME_DIR` is a private, writable tmpfs with space and execution enabled, use it for that test process only. The gateway fixtures run a temporary executable.

```sh
env TMPDIR="$XDG_RUNTIME_DIR" node --test test/workflows-local.test.ts
```

Otherwise run `node --test test/workflows-local.test.ts`. For gateway tests, substitute `test/gateway.test.ts`.

If you use Fleetjobs, prefix the install command with `fj` and the test commands with `fj --light`.

## Sync simulator

`test/simulator/` runs the CLI and the device routes, unchanged, on simulated computers: their disk, clock, network, random numbers and SQLite files are in memory and come from a seed. The people in it edit, move and delete files, and the computers lose power, fill their disks, go offline and get answers late, twice or cut short. `world.ts` lists the five promises it checks. Run it after a change to `sync`, `pair`, `unpair` or a device route:

```sh
node --disable-warning=ExperimentalWarning test/simulator/run.ts --seed 1 --worlds 24 --workers 4 --days 45
```

One world is ten computers. A broken promise prints its seed. Run that seed without `--worlds` to see what happened before it. To compare versions, `--cli <folder>` takes the CLI from another checkout, and `--previous <folder>` gives some computers an older one. `--stories` adds a person whose own files and notes meet a sync that is cut short or still writing. It is off by default. `test/sync-simulator.test.ts` runs two small worlds in the normal suite. The simulator has no settings enrollment, model catalogs, connected services or project folders.

## Where data lives

Every stored value belongs to one of three layers. Decide the layer before you add a table, a column or a file, and write its retention budget in the same change.

| Layer | Where | What belongs there |
| --- | --- | --- |
| Hosted | Cloudflare D1 on everyplace.dev (`server/databases/default/`) | The control plane: profiles, items, grants, pairings, tokens. The profile's event history: typed events (kind, version, data) through `vite-hub/events`. Short-lived queues between the web and computers, such as webhook deliveries and reset requests, with a short lifetime. The current state of each computer, one row per computer, overwritten on each report (`teleproxy_reports`, `computer_jobs`). |
| Primary computer | The computer in `primaryMachineId`, local SQLite under `~/.local/share/everyplace/` | High-frequency history that only this computer produces, such as Teleproxy quota snapshots. The web reads it from that computer over FleetLink and never copies it to D1. |
| Every computer | Local files on each paired computer | Credentials and secrets, except those of the services a person connects online (see below), caches, usage databases, scan cursors and short-lived state, such as cooldowns, recovery claims and the sync revision. |

The services that a person connects online under `/services` are the exception for credentials. Their keys are in D1, sealed by `@vite-hub/connections` with `EVERYPLACE_SERVICES_KEYS`, because an assistant uses them while every computer is off. A paired computer with full access reads through the same keys with `POST /api/device/services`, and never gets one. Only `server/utils/service-connections.ts` opens them, and only `server/utils/service-vault.ts` uses that file, reads `services.url` or `services.tools`, and decides what may run. Everything else calls the vault through `openVault`, with the session, the access token or the key of the computer that calls and never with the id of a person. Nothing outside the vault takes or returns a key, so that it can move to a Worker of its own. `EVERYPLACE_SERVICES` keeps all of it off by default, and `docs/privacy.md` has to describe it, in words the owner approved, before anyone turns it on.

Profile events stay in D1 and do not expire by age. At 25 GB per profile, Everyplace stops recording high-volume events and continues recording configuration changes. We plan to keep up to 2 GB of recent months in D1 and move older months to compressed storage in `vite-hub/blob`. Archiving has not shipped.

To place a new value, ask in order:

1. Does the web or another computer need it to act, such as a setting, a grant, a queued request or a sign-in? Store it in D1.
2. Is it something that happened in the profile, such as a change, a publish or a session? Record it as a typed event in the profile's history.
3. Is it a sample taken on a schedule by one computer, such as a quota reading? Store it on the primary computer and add a FleetLink reader (see below).
4. Does only this computer use it? Keep it in a local file on that computer.

## Storage rules

These hold for D1 and local SQLite alike. The profile's event history follows its own budget above.

1. **Record transitions.** Write a row when something changes: an account switched, a quota crossed a threshold, a skill was published. A poller that writes the same value every minute fills a table with duplicates. Compare with the last stored value and skip the write when nothing changed.
2. **Compact series by age.** Keep hourly samples for 30 to 90 days, then fold each day into one row with its minimum, maximum and final value. `compactDaily` in `packages/ai-recovery/local-store.mjs` does this.
3. **Store metadata, not payloads.** Keep kinds, counts, outcomes, times and hashes. Prompts, transcripts, paths, error text and request bodies stay on the computer that produced them. For the same reason, `webhook_deliveries.payload` is cleared once a computer reports on the delivery or it expires.
4. **Give every table a budget.** Next to the schema, a named constant or a one-line SQL comment states how long rows live, how many are kept or where they move, and why that fits its readers. A table that holds one row per key and overwrites it says so instead. A table with no written budget does not merge.

## Reuse these

- **The primary computer.** `primaryMachineId` is chosen in **Computers** and through `everyplace.primary`. Read it; don't add a second "main computer" setting.
- **FleetLink history.** The web reads the primary computer's local history through `history.describe` and `history.read` (`cli/src/link-history.mjs`), served by `everyplace link serve`. In the browser, `usePrimaryMachine(primaryMachineId)` finds the paired connection that is the primary and calls `read(reader, params)`. To expose a new history, add one function to `readers` in `link-history.mjs`. It inherits the 200-row and 256 KB cap and the `read` scope. Don't open a second channel or add a D1 endpoint for the same data.
- **Local SQLite.** Open every file the CLI or Teleproxy writes with `openLocalStore` and call `maintain` with the file's budgets (`@everyplace/ai-recovery/local-store`). It sets WAL limits and runs batched deletes, `PRAGMA optimize` and a WAL truncate at most once an hour per file. `actions.db` holds automatic actions and recovery state, and `workflows.db` holds workflow runs.
- **Pruning in D1.** Only queues, sign-in state and other short-lived rows are pruned. Prune on write, 100 rows per statement, inside the same batch as the insert: `rowid IN (SELECT rowid FROM t WHERE <expired> LIMIT 100)`. See `bindDevice` in `server/utils/everyplace.ts` and `server/utils/sessions.ts`.

## Current budgets

| Table or file | Budget |
| --- | --- |
| Profile event history | in D1, high-volume recording stops at 25 GB per profile, never deleted by age |
| `webhook_deliveries` | 14 days, payload cleared once a computer reports on it |
| `skill_links` | one active link per skill until revoked or the skill is deleted |
| `pairings`, `session` | used or expired rows swept 100 at a time when a new one is created |
| `verification` | one row per passkey check while connected services are on; it counts for 5 minutes. A session has one at a time, so a new check replaces it. Better Auth deletes all expired rows when somebody comes back from GitHub or Google, or when an assistant trades its code for a token, at most once a minute per Worker instance. With neither, they stay |
| `services` | one row per service a person connected, at most 50 per person, removed when they disconnect it or their account is deleted |
| `vitehub_owned_connection_*`, `vitehub_env_*` | the sealed key and state of each connected service, activity for 14 days and about 10,000 entries per person; each request to change something, sealed, at most 500 that wait per service, where one that nobody approved in 15 minutes goes with the next request. Triggers remove all of it with the row in `services`, and refuse what arrives after that |
| `teleproxy_reports`, `computer_jobs`, `connection_inventory` | one row per computer or profile |
| `machines.cua`, local `cua-enabled` | one preference per computer until disabled or removed, one discovery marker per profile replaced on sync |
| local `services-enabled` | one discovery marker per profile, replaced on sync. It holds no service, tool or key: the gateway reads those live and keeps none |
| `machines.load`, local `load.json` | the latest reading and day peaks per computer, overwritten on sync; the hourly readings behind them stay on the computer for 24 hours |
| local `unfinished-writes` | one line per temporary path the running sync or unpair creates under the store lock, removed when it ends; after a power cut, the next one removes those temporary files and removes it |
| local `codex-provider-*.json` | one probe config and provider hash pair per catalog, with models only for probe snapshots, overwritten on refresh and removed when rules are disabled |
| local `codex-bundled-cache.json` | one file per computer holding `codex debug models --bundled`, overwritten when the `codex` binary changes |
| `machines.blob_tag` | one 12-char digest or dirty sentinel per computer, overwritten lazily on read |
| `workspaces.logo_tag` | one 12-char digest or dirty sentinel per profile, set eagerly on logo write and overwritten lazily on read |
| `webhooks.row_version` | one monotonic integer per webhook or scheduled task, incremented in place on public field edits |
| `actions.db` | actions 90 days, recovery deaths and claims 7 days, closed threads 3 days |
| `teleproxy.db` | 90 days of daily counters |
| `teleproxy-history.sqlite` | hourly readings 90 days, daily summaries 2 years, reset and state events indefinitely, one baseline per retained account |
| `claude-rotation.db` | cooldowns 7 days after they end, newest 10,000 session owners |
| `usage/usage.db` | 2 years of events and daily rollups (`daily_summary`, `daily_tokens`, `daily_model_costs`) |
| `workflows.db`, `*-shared.db` | 90 days of runs, limitations and daily rollups (`day_summaries`, `limitation_day_summaries`). In `workflows.db`, `unrelated` keeps one resume cursor per transcript of 1 MiB or more: version 1 for a file that never entered a selected project, version 2 for one that did, which resumes at its open turn. It is overwritten as the file grows and removed with its `inputs` row, when a full read cannot be resumed, or by `--clear-workflows` |

Tables that still expire activity by age (`computer_actions`, `computer_sessions`, usage counters, `workflow_days`, `limitation_days`, `direct_limitations`) are candidates for migration into the profile's event history. Don't add another table like them.

Change a budget here and beside the schema in the same commit.
