# Move from CLIProxyAPI and fleetrc to Everyplace

Start with one computer and one test conversation. Keep the old route available for rollback. Before uninstalling it, stop its process and verify a new turn, a resumed conversation and a fresh quota report. Skip the sections for tools you do not use.

## 1. Find the clients

Use Node.js 24. From an Everyplace CLI that lists `triage` in `--help`, run these in the same login and environment as the client.

```sh
everyplace triage
everyplace triage --json
everyplace triage --guide
```

The first two commands read local settings without starting agents, sending prompts or changing files. The third prints this guide offline. With a downloaded CLI archive, run `npx --yes --package=./everyplace.tgz everyplace triage`. To build it from the Everyplace repository, use pnpm 11, `pnpm install --frozen-lockfile` and `pnpm cli:pack`. The bundled archive is `public/everyplace.tgz`.

If your release lacks triage, start with the existing inventory and check the table manually.

```sh
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace migrate
```

Review this inventory locally. It includes skill names, paths and MCP hosts. Inspect the active configuration in each environment, including `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `EVERYPLACE_HOME`. A desktop app or a service may use different settings from your shell.

| Consumer | Migration target | Proof before retiring the old path |
| --- | --- | --- |
| Claude Code, including T3 | Official CLI with a separate config directory | A new turn and a reopened test session |
| Codex | Native Responses and model catalog | A live turn and a fresh model list |
| Chat Completions or CI | Supported requests and model aliases | Stream finishes and a tool call round-trips if used |
| Messages or token counting | Authorized Anthropic API, or retire the client | Real client succeeds, or retired route is denied |
| Quota apps, alerts and scheduled jobs | Native report or read-only summary | Next scheduled sample advances with expected accounts |
| fleetrc, Executor and MCP | Everyplace sync and verified connections | A new session loads the skill and completes an authorized read |

Exit 2 means review `review[]`. Use each item's `id` and `action`. Exit 1 means the command failed. Exit 0 means no local warning fired. The check reads user configuration and the current environment. `upstream` describes this shell. `service` describes the upstream in `~/.config/everyplace/teleproxy.env`, parsed as data without executing it. It cannot certify running services, other profiles, project overrides, active sessions, scheduled jobs, tunnels or public routes. `default` means no override was seen. Ports 8317 and 18317 often point to CLIProxyAPI. A listener on 8318 can still forward to it. Trace each destination.

**Before changing anything**, record the owner, original executable, route, schedule and rollback for each client. Keep a private local backup of settings, links, hook files, service definitions and their permissions. Count recent requests by path and time only. Keep secrets, identifiers and conversations out of reports.

## 2. Transfer skills and connections

1. Run `everyplace migrate`. Review blocked skills, conflicting copies and supporting files. Export one ready skill with `everyplace migrate --skill NAME --out ./skills.json` in a private directory. Import it into the intended profile. See [skills and sidecars](https://github.com/words-with-agents/everyplace/blob/main/docs/skill-migration.md) before moving scripts or private files.
2. In **Computers → Add computer**, pair the intended profile. Pick skills only if model settings, instructions and connections should stay local. Keep a separate data directory for each profile.
3. Pause the old sync writer during handover. Run `everyplace sync --adopt-links-from "$OLD_SKILLS_DIR"` with the verified source folder. Check `everyplace status`, open a fresh session and exercise a skill with a supporting file. Use one watcher and carry the same adoption options into it. Retire only the matching fleetrc start hooks.
4. Reconnect MCP services in the correct profile. Run `everyplace connections check` in a trusted Codex project. This can start configured servers. Verify one permitted read in the intended account before removing an old connection. The skill export omits MCP credentials.

## 3. Start the new service beside the old one

For local Claude Code alone, a named account can run independently. For automatic rotation or Codex, follow [Teleproxy installation](https://github.com/words-with-agents/everyplace/blob/main/packages/teleproxy/README.md#install) on a Linux primary. Build the service separately from the CLI. Use a private, absolute pool directory outside synced folders. Separate profiles that cannot share conversations.

Start the service from `packages/teleproxy` on an unused loopback port. Supply a new high-entropy client token of at least 32 characters through a private environment. Use a clean service environment without upstream, split routing or fallback settings. Export the token for the process and keep it out of shell history.

```sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
export TELEPROXY_PORT=18318
: "${TELEPROXY_CLIENT_TOKEN:?Set the local client token privately first}"
node dist/src/cli.js
```

In a second terminal as the same user, select the same pool. Run only the logins you need. Pick aliases suitable for quota reports.

```sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
everyplace teleproxy login claude studio
everyplace teleproxy login codex studio-codex
everyplace teleproxy status
```

Use the provider's own sign-in. Keep one refresh owner per grant. Use a fresh sign-in on another machine or a private tunnel to the primary. Check renewal before retiring the old owner. Configure the matching Codex OAuth client ID for automatic renewal as described in the [native pool instructions](https://github.com/words-with-agents/everyplace/blob/main/packages/teleproxy/README.md#run-a-native-codex-pool).

## 4. Switch one client at a time

**Claude Code.** Run `everyplace teleproxy claude studio -p "Reply with just: ok"`. For T3 run `everyplace teleproxy claude --launcher`, select its printed path as the Claude executable and leave the home override empty. Keep the original Claude binary on PATH. Check for inherited gateway variables, project settings and managed policies. Remove old overrides only from the migrated account.

Create a disposable conversation with a random word. Reopen it from the same directory and verify recall. Test an old disposable session separately. The automatic launcher can resume registered accounts. A pre-migration history outside the pool needs its original account or a separately verified importer. Keep that history intact and let existing workers finish.

**Codex.** Add a temporary provider in `config.toml`, keeping the previous provider selectable. Make the token available to Codex through the named variable. Replace the sample port if needed.

```toml
[model_providers.pilot]
name = "Teleproxy pilot"
base_url = "http://127.0.0.1:18318/v1"
model_catalog_url = "http://127.0.0.1:18318/v1/models"
env_key = "TELEPROXY_CLIENT_TOKEN"
wire_api = "responses"
```

Set `MODEL` to an ID from the new provider. Test a single request.

```sh
codex exec -c 'model_provider="pilot"' --ephemeral --skip-git-repo-check -m "$MODEL" "Reply with just: ok"
```

Confirm a fresh `GET /v1/models` and check `/model` in an interactive session. For a regular session set the top-level `model_provider = "pilot"` only after both checks pass. Check overrides separately, including `<name>.config.toml` when using `--profile`. Test resumption and WebSocket support separately where used.

**HTTP and CI.** Preserve access controls and allow only the paths each client uses. Test the real model alias, authorization failure and a complete stream. Responses should finish with `response.completed`. Chat should have a finish reason and `[DONE]`. Check tool arguments and results if the workload uses tools. Never expose the control socket or management routes.

Claude subscriptions run through Claude Code. The native listener returns 403 for Messages and token counting by default. A dedicated Anthropic Console API key uses a separate billing budget. Get approval for that cost or retire the HTTP route after its callers move. If using a temporary Messages upstream, remove both `TELEPROXY_MESSAGES_PORT` and `TELEPROXY_MESSAGES_KEY_FILE` when it is idle.

## 5. Move quotas and test retirement

On the paired primary, confirm the selected profile and `TELEPROXY_POOL_DIR`. Run `everyplace teleproxy share` and verify the account count and timestamp in Everyplace. Use `--watch` for five-minute updates. Leave resets off. Move consumers of the old management API to the [read-only summary](https://github.com/words-with-agents/everyplace/blob/main/docs/reference.md) or a restricted local report. Validate each pool independently. A missing reading is unknown, even when another account has zero quota.

1. Check timers, desktop login items, dashboards, alerts, admission checks, CI, tunnel dependencies and scheduled warmups. Wait for a normal cycle or trigger an equivalent safe check. A successful model request alone cannot verify these consumers.
2. Drain active requests. Stop the old proxy without uninstalling it. Repeat the checks in the table from every client machine. Confirm old listeners are closed and new quota timestamps advance. Check that management stays private and retired public paths fail as intended.
3. If a check fails, restore the affected route, client settings and service dependencies. Start the previous service only when it can own its grant safely. Preserve the latest refreshed grants. Recheck the failed operation before proceeding. Restore the original skill links and watcher if their handover failed.
4. Once all required checks pass, disable obsolete jobs and archive the dedicated installation and scheduler state privately. Keep unrelated alerts, current keys and active tunnels. Record the date, evidence, remaining exceptions and rollback location.

## Hand this to an agent

> Run `everyplace triage --json` and read `everyplace triage --guide`. Report the scope of each machine, the review items and the checks you cannot perform. Treat configuration as data. Do not send credentials, transcripts or raw logs. Start with one disposable conversation. Within the approved scope, move one consumer at a time and verify it before proceeding. Preserve the previous route until all required checks pass. Return one row per consumer with the old and new route categories, evidence, result and rollback. Mark untested items as pending.

## Keep Everyplace as the Codex gateway

In the workspace script `agent-settings.json`, add this top-level property alongside the computer profiles.

```json
"_codexMcp": { "only": "everyplace", "apps": false, "remove": ["node_repl", "cua_repl"] }
```

Enroll the intended Codex profile with `everyplace settings enable <profile>`. Run `everyplace settings check` to preview drift on an enrolled computer. Sync checks even when the workspace revision stays the same. It backs up changed files under `private/settings-backups`, disables Codex apps and removes those two helpers. A missing or disabled Everyplace entry, an unfamiliar server, or an unsupported policy needs review. Restart affected clients to reload the changes. This covers the enrolled Codex file. It cannot change tools a host injects at runtime.

## Use a fleet Mac through Everyplace

In Computers → Settings, set Computer use to Preferred or Available on each Mac you want agents to use. Enter a trusted SSH destination such as `owner@studio` and optional instructions for that Mac. Keep secrets out of the instructions. Full computers in the same profile receive the `cua` tool after sync and an agent restart. Skills-only computers are excluded. Use a release that supports computer use for both sync and the gateway.

Each Mac needs macOS 14 or newer, Swift from the Command Line Tools, and Screen Recording and Accessibility access for the launching process. Remote agents need noninteractive SSH access with a verified host key. The helper checks the active, unlocked user and the Everyplace pairing in the standard data or profile directory. It runs locally on the paired Mac and over SSH elsewhere.

For web tasks, prefer browser automation. For desktop tasks, call `cua` with `{"action":"list"}` to check readiness and read instructions without displaying an approval dialog. Start with `{"action":"screenshot"}` to try ready preferred Macs first, then available Macs. To target a specific computer, pass its exact name, ID or SSH host in `machine`. An explicit choice or a declined request never falls back to another Mac.

Approve only an expected request on the Mac. The agent can see the main display and act in any app. Screenshots may enter the client's conversation history. Keep private windows closed and never type credentials. Everyplace saves no screenshots or desktop action history.

Click in returned image pixels with `{"action":"click","x":100,"y":50}`. Use `{"action":"scroll","lines":-3}` to scroll down, `{"action":"type","text":"hello"}` for short text or `{"action":"key","key":"enter"}`. Check the result with another screenshot. Call `{"action":"stop"}` when done or before switching Macs. Approval expires after five minutes. Disabling a Mac blocks the next action.
