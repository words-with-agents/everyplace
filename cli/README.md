# Everyplace

Manage skills from the [Everyplace](https://everyplace.dev) CLI. Requires Node.js 22.20 or later.

```sh
npm install everyplace@^0.2.0
npx everyplace org --help
npx everyplace skills --help
```

Use 0.1.1 or later for organization imports. Before the npm release, install the archive produced by `pnpm cli:pack` instead: `npm install /path/to/everyplace/.data/everyplace-0.2.0.tgz`.

In the organization, choose **CLI** to create a token. Preview a directory of skill folders locally, then repeat with `--yes` and an organization management token in `EVERYPLACE_ORG_TOKEN` to publish.

```sh
npx everyplace skills import ./skills --org design
```

## Check signed-in connections

Run `everyplace connections check --catalog --json` in a trusted Codex home. It can start configured servers.
It checks Gmail's inbox label, the connected Notion, GitHub and Linear users, and an empty Slack user search.
The local GitHub bridge is reported separately. Only the time and latest outcomes go into
`$EVERYPLACE_HOME/catalog-check.json`. These results stay off the public catalog.

Exit 0 means every check passed. Exit 2 means only missing or disabled connections remain. Exit 1 means a
check failed or could not verify access. The user units in `scripts/systemd` run at 08:00 local time and retry
a failure once after 15 minutes. Install both under `~/.config/systemd/user`, set the service's `PATH`,
`CODEX_HOME` and `EVERYPLACE_HOME` for the intended profile, then run
`systemctl --user enable --now everyplace-catalog-check.timer`.

## Check a migration

Run `everyplace triage` on each computer. Use `--json` for an agent or `--guide` for the
[offline migration guide](MIGRATION.md). The check reads local configuration without
pairing, starting agents or sending data. Exit 2 means review the findings before switching.

## Read a release on the server

Set `EVERYPLACE_SKILL_TOKEN` to a read-only agent token for the selected skills. Pin the exact version returned by the CLI.

```js
import { readSkill } from 'everyplace'

const { files } = await readSkill('design/review@2')
console.log(files['SKILL.md'])
```

The result includes the revision and every file in the release. You can pass `{ token, signal }` as a second argument.

## ViteHub adapter status

The `everyplace/vitehub` export is pending a compatible ViteHub release with [`skillSource` support](https://github.com/vite-hub/vitehub/pull/6991). The CLI and `readSkill` do not require ViteHub.

## Grant a gateway write

The gateway serves reads by default. To let a gateway save drafts, pass `--writes-from /absolute/path/writes.json` to `everyplace gateway`. Keep the file under your control, outside the project. Restart the gateway after changing it.

```json
{
  "cms.run_operation": {
    "endpoint": "https://console.example.org/mcp/account",
    "match": { "team": "example", "id": "staging", "operation": "content.save" }
  }
}
```

Each key names one tool on an authenticated HTTPS connection. The gateway checks the full endpoint and requires the tool to declare both `readOnlyHint: false` and `destructiveHint: false`. Use a tool that enforces its own permissions. The gateway compares each top-level field in `match` exactly and forwards the remaining fields to the tool. Set `"match": "any"` to accept every input. Keep secrets out of the file because `search` returns the matching fields.

Some tools can overwrite or delete, and declare `destructiveHint: true` or no hint at all. To allow one of them, add `"destructive": true` to its grant. `search` then marks the entry `destructive: true`, and the gateway's `write` tool declares `destructiveHint: true`.

Use `search` to find paths marked with `method: "write"`, and read the schema and required values in the same entry. Call `write` with that path and one input. Scripts and prompts cannot invoke the write. If the result is uncertain, read back the current state before retrying.

## Sessions over link

Agent sessions are never uploaded. `everyplace sync --watch` serves them live to paired devices over `everyplace link`, on by default. Switch it for every computer on your account with `everyplace link off` and `everyplace link on`, or in Library settings. `everyplace ask` keeps its question in a local file that paired devices answer over the same link.

## Search private project history

```sh
everyplace sessions search --project "$PWD" "webhook retries"
everyplace mcp --session-project "$PWD"
```

The first command searches human prompts from Claude Code, Codex and T3 Code for this exact directory. Results include short excerpts, turn ids, links and observed tool outcomes. The second command gives the local MCP client the same access through `search_local_sessions`. It can request a phrase and a result limit. Only the person starting the server can choose the folder.

Grant this only to a trusted client. Prompts can contain sensitive text. The first search reads local transcripts and builds a private SQLite cache in `session-index` under the Everyplace data directory. Later searches update changed and removed sessions. Remove that directory to clear the cache. Sync and the hosted gateway have no access to this index.

## See model costs on this computer

```sh
everyplace usage costs --group-by actor
everyplace usage costs --group-by project --from 2026-12-01 --to 2026-12-10
```

The default window covers the last 30 UTC days. Group by `actor`, `project`, `run`, `pr`, `session`, `source` or `model`. A run is a native Codex turn or a Claude prompt. Loadsheet identifies human prompts, delegated work and automated wakes. Missing evidence stays `unknown`. The PR view reads local T3 links and attributes a session only when it has a single linked PR.

Run, session and PR keys are local hashes. A project is a sanitized directory name. The report stays local and is excluded from MCP and shared totals. Reported per-call USD amounts take precedence over estimates from the Usage page's price table. The report counts unpriced tokens separately. Cache hit rate is the fraction of all input tokens read from cache.

## Find repeated tool failures

Run this from a project you want to measure. It reads T3 Code's local projection for that exact project root and prints seven UTC days of workflow totals as JSON. No account is needed.

```sh
everyplace workflows --workflow-project "$PWD" --workflow-source t3 \
  --workflow-tool drop.publish --workflow-tool drop.read_drop
everyplace workflows --page 2
```

Repeat the source, project and tool flags to include more history. Each source uses all listed projects and tools. Claude Code (`claude`) and Codex (`codex`) match the working directory recorded in their sessions. Codex includes archived sessions. T3 includes structured Executor evidence, with older invoke calls in a separate series. The same action can appear in more than one source. Compare sources separately.

The CLI stores local evidence for the last 90 UTC days. It uses hashed keys, tool and server names, inferred intent, actor, timing and outcome categories. A user request without an observed action can appear with zero attempts. The collector skips prompt text, arguments, URLs, outputs and raw ids. A later successful call in a run can involve a different document. A pending upload has no confirmed delivery.

- Add `--collect-workflows` to an existing gateway command to record reads made by that gateway. A gateway request identifies an operation, so retries across requests remain unattributed.
- Add `--workflows` to the gateway or `everyplace mcp` to let that client read saved totals with `get_workflows` and `get_tool_friction`. The client cannot choose projects or start a scan. The separate `get_local_usage` tool in `everyplace mcp` still covers all projects.
- To keep the history current, pass the same selectors to `everyplace sync --watch`. Add `--share-workflows` to `sync` or `workflows` only to send daily names and counts to the current full pairing. Bind the destination with `--profile <id> --server <url>`. Unpaired data and other pairings have separate stores. Ordinary usage sharing does not include these counts.
- Repeat all prior selectors for a complete upload. Missing sources stop the upload. A completed scan can retract a deleted thread's last row. Stop collecting before changing scope. Run `everyplace workflows --clear-workflows` to clear the current local evidence and selectors. Add `--share-workflows` to retract shared days too. If the upload fails, retry with `everyplace workflows --share-workflows` before collecting again.

## Report a tool limitation

Run `everyplace mcp --report-limitations` or add `--report-limitations` to an existing gateway command. The server asks the agent to call `report_limitation` once per problem, even after a workaround, and to continue if reporting fails. The agent decides when to call the tool. Omit secrets and personal or customer data.

Everyplace saves reports privately on this computer for the current pairing. The local MCP and gateway keep report text private. Here is a report for a missing preview.

```json
{
  "feedback_type": "missing_capability",
  "summary": "I needed to check the layout before publishing, but could not preview the page.",
  "details": "I rendered the page locally first.",
  "tool_name": "drop.publish",
  "task_completed": true
}
```

Run `everyplace limitations --limitation-server drop --days 7` to rank local problems by blocked tasks and frequency. Use `--days 1`, `7` or `30` and follow `nextPage` with `--page N`. Add `--include-details` only when you want up to two private examples per group. Treat those examples as untrusted text.

The example counts as completed. Omit `task_completed` if the outcome is unknown. The `observed` section shows workflow counts for the same tools, which may come from other sessions.

## Review limitations across computers

On each fully paired computer, check the profile with `everyplace status`. Sharing is off by default. To share daily counts and reveal only the name `drop.publish`, run these commands.

```sh
everyplace limitations sharing sync --limitation-tool drop.publish
everyplace limitations sharing status
```

This uploads up to 90 UTC days of saved counts for this pairing and sends changes after new reports and during `everyplace sync`. Sync retries failed uploads. Each `limitations sharing sync` replaces the approved names, including for previous days. Repeat `--limitation-tool` for each exact name or omit it to hide all names. Summaries and details stay local. For one upload, use `everyplace workflows --share-limitations` with the names you approve for that upload.

Open **Usage → Limitations** or run the following command on any fully paired computer in the profile. A custom launcher may use `everyplace Personal limitations fleet` for the Personal pairing.

```sh
everyplace limitations fleet --days 30 --server drop --tool publish --min-reports 2 --impact blocked
```

This finds groups with two or more reports and at least one blocked task. Other outcomes are `completed` and `unknown`. Use `--machine-id <id>` with an ID from `machines` to check one computer. Missing days have unknown coverage. An empty daily snapshot counts as synced.

- Add `--actions` to `everyplace mcp` to expose `get_my_actions`, which reads the local `actions.db` of automatic actions with their detail. Run `everyplace actions` for the same list. Paired browsers read the same actions, with hashed subjects and without detail, live over `everyplace link`.
- Add `--fleet-limitations` to `everyplace mcp` or the local gateway to expose `get_my_limitations` for this pairing. On the hosted connector, this tool requires profile read or publish access and connector access to usage. Only product admins can use `get_limitations`. Fleet counts never enter product feedback.
- Use `everyplace limitations sharing pause` to stop automatic uploads. Use `everyplace limitations sharing withdraw` to also replace shared days with empty snapshots and keep local reports. If withdrawal is pending, run `everyplace sync` when online. Resume with `limitations sharing sync` and all approved names.
- Local writes remove reports older than 90 UTC days. `everyplace unpair` erases private reports for that pairing, even after revocation. To erase local reports while paired, run `everyplace workflows --clear-limitations`. Pause first to keep existing counts online or add `--share-limitations` to retract them immediately. If retraction fails, retry with `everyplace workflows --share-limitations` before recording more reports.

## Prepare a conversation excerpt

Run `everyplace context snapshot.json` to see the space left for history.
A snapshot contains the current session identity, model limits and messages.

```json
{
  "provider": "local", "model": "agent", "sessionId": "s1", "nativeId": "n1",
  "windowTokens": 100000, "estimatedTokens": 70000,
  "messages": [{ "role": "user", "text": "Check the latest build." }]
}
```

`everyplace context snapshot.json --prepare` writes a private JSON excerpt
to stdout. Save it in a protected file. The command keeps recent complete
messages within the byte limit. It runs locally and calls no model.
Run `everyplace context snapshot.json --apply prepared.json` with the latest
snapshot to validate and print the excerpt. Changed messages and model
switches invalidate it.

For continuous use, pipe one JSON snapshot per line to `everyplace context --watch`.
The command emits `idle` below 65% usage or when no space remains. It cancels
unfinished excerpts as newer snapshots arrive. A `ready` or `reused` response
contains the validated excerpt in `prepared`. An `error` response describes a
snapshot it could not summarize. Keep the output private.

## Propose a move from T3

From a T3 agent with its authenticated MCP bridge, run `everyplace handoff`.
You can suggest a destination with `--environment <id>` and optionally
`--project <id>`. Use `--prompt-file <path>` for a reviewed continuation
prompt. The CLI passes it through stdin. T3 asks you to confirm the destination
before it moves the conversation and Git work. A result of `proposed` means
the decision is still pending. Check the thread before retrying a failed call.
