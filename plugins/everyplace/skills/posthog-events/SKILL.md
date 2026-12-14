---
name: posthog-events
description: Use when the user asks how often PostHog events happened, such as event totals or daily active users over the last days, or wants to check which PostHog project a Codex profile can reach, through a direct PostHog connection in that profile.
---

Read aggregate event counts through `everyplace posthog-events`. It uses the direct hosted PostHog MCP connection (`https://mcp.posthog.com/mcp`) in the selected Codex profile. Never call PostHog tools directly for this skill: `project-get` can return an ingestion token that must not enter the session. Executor and `everyplace gateway` are out of scope. Never call `switch-project`, `switch-organization`, `execute-sql` or any tool that creates, updates or deletes, and never capture events.

## Check the active project

Run this check from the trusted project directory to compare the active project's ID and name without reading events.

```sh
CODEX_HOME="<absolute-profile-path>" everyplace posthog-events --check '<server>' '<project-id>' '<project-name>'
```

It runs the same registration, URL pinning and runtime checks as a count, then calls `project-get` once and prints only `{ "ok": true, "check": "identity", "project": { "id", "name" } }`. It never queries events, switches project or organization, or starts a login. On failure, `code` says why:

- `signed-out`: the profile has no PostHog sign-in. Ask the user to sign in from Codex in that profile, then check again. Don't sign in for them.
- `project-mismatch`: the profile is signed in to a different project. The CLI doesn't print which one. Ask the user which project they meant; never switch it.
- `unregistered` or `unsafe-runtime`: the registration or runtime isn't one direct hosted PostHog OAuth connection with `exec`.
- `unverified` or `unavailable`: PostHog or Codex didn't return a recognizable project.

A pass confirms the active project for the login Codex used during this check. Personal and Work can share an OAuth login when the same OS user uses the same server name and URL with the direct OS keyring. Separate `CODEX_HOME` directories alone do not isolate credentials. Check each profile against its expected project. Never report that the accounts or sign-ins are independent based on this result.

## Count events

1. Ask the user for the Codex profile, the server registration name, and the project's numeric ID and exact name. Work from the user's trusted project directory and pass the absolute profile path as `CODEX_HOME`. Confirm the exact event names with the user.
2. Run one bounded query via the current Everyplace CLI. The JSON input goes to the CLI, not to an MCP tool in this conversation. Use 1 to 5 series: `{ "kind": "EventsNode", "event": "<name>" }` for a total count, or add `"math": "dau"` for active users. Use `dateRange: { "date_from": "-<n>d" }` with `n` from 1 to 90 and `interval` of `day`, `week` or `month`. Breakdowns, property filters, comparisons, formulas, explicit dates and SQL are out of scope.

   ```sh
   CODEX_HOME="<absolute-profile-path>" everyplace posthog-events '<server>' '<project-id>' '<project-name>' <<'JSON'
   { "command": "call --json query-trends {\"series\":[{\"kind\":\"EventsNode\",\"event\":\"$pageview\"}],\"dateRange\":{\"date_from\":\"-7d\"},\"interval\":\"day\"}", "context": "Daily pageview totals for the last 7 days" }
   JSON
   ```

   A query with multiple series can use an input like this:

   ```json
   { "command": "call --json query-trends {\"series\":[{\"kind\":\"EventsNode\",\"event\":\"$pageview\",\"math\":\"dau\"},{\"kind\":\"EventsNode\",\"event\":\"user signed up\"}],\"dateRange\":{\"date_from\":\"-30d\"},\"interval\":\"week\",\"filterTestAccounts\":true}", "context": "Weekly active viewers and signups for the last 30 days" }
   ```

   The CLI checks the registration, pins the exact hosted URL, and requires one connected OAuth runtime with `exec`. It checks the active project immediately before and after the query in that same runtime. Only matching project details and aggregate buckets leave the CLI; it discards the counts if the project cannot be reverified.
3. If any check fails, report its `reason` and stop. If `posthog-events` is unavailable, ask the user to update Everyplace. Do not query another profile, connection, organization or project, or bypass the CLI. A check in one profile proves nothing about another.

Report the profile, project ID and name, event names, date range and counts per interval. Say that the counts came from PostHog Trends and that test accounts follow the project's setting unless `filterTestAccounts` was set explicitly. Don't add active-user buckets together to claim unique users across the full date range.
