---
name: netlify-reads
description: Use when the user asks to list their Netlify teams or one team's projects read-only, or to check that a renewed Netlify sign-in still gives the same read-only access, through the Everyplace gateway and a Codex profile.
---

Read Netlify team and project lists through `everyplace gateway` and the hosted Netlify MCP server in a dedicated Codex profile. Executor is out of scope: never route Netlify through it, and never fall back to the Netlify CLI, the API, another profile or another service when a read fails.

## Grant

The user registers the server once per profile, outside any project checkout, and signs in themselves. Use the absolute path of the selected profile for `$profile`. Pick a distinct lowercase `netlify-` alias per profile, such as `netlify-work`. Set `$netlifyAlias` to the exact alias registered in the selected profile and use it throughout. Codex can share a login across profiles that use the same alias and URL through the OS keyring. If another profile shares this alias, stop before login or logout.

Use a Codex CLI whose MCP status reports `httpOrigin`; the gateway needs it to verify the Netlify origin.

```sh
CODEX_HOME="$profile" codex mcp add "$netlifyAlias" --url https://mcp.netlify.com/mcp
CODEX_HOME="$profile" codex mcp login "$netlifyAlias"
```

Register this command as a local stdio MCP server with the chosen team's slug in `$teamSlug`. The plugin's hosted skill library alone cannot run it. If this CLI lacks the flag, stop and report that the scoped gateway is unavailable. Never substitute whole-tool grants.

```sh grant
everyplace gateway --codex-home "$profile" --netlify-team "$netlifyAlias:$teamSlug"
```

The scoped gateway rejects other operations and pins the project list to the configured slug. Only these two inputs are allowed.

- `get-teams` on `netlify-team-services-reader`.
- `get-projects` on `netlify-project-services-reader`, always with `params.teamSlug`.

Never select `get-team`, `get-team-env-vars`, `get-project` or `get-forms-for-project`, even when asked. Ordinary whole-tool grants would also permit team variables, forms and project settings.

Keep these out of the grant, even when asked:

- Every `netlify-*-services-updater` tool and `netlify-deploy-site`. They create, rename, deploy, install extensions and change variables or forms. The gateway refuses tools that Netlify doesn't mark read-only, even when they are allowed.
- `netlify-user-services-reader`, which returns the signed-in user's email.
- The deploy, extension and observability readers, which return deploy details, extension settings and request logs.
- Any tool the hosted server adds later, such as `netlify-open-deployments`.

## Check the profile, account and team

Stop at the first failure. Make dependent reads one `call` at a time.

1. Ask the user which profile and which Netlify team to read, by team slug and name. Confirm that the gateway was registered with that profile and its exact Netlify alias. In the paths and calls below, replace `<alias>` with that alias, not an alias inferred from `search`. Never choose a team yourself.
2. Call `search` with `{}`. It must list exactly `<alias>.netlify-team-services-reader` and `<alias>.netlify-project-services-reader`. If the list is empty, check the selected profile, alias, sign-in and whether Codex reports `httpOrigin`. An empty list does not establish missing Netlify permissions.
3. Run `describe` on both paths. Each `inputSchema.const` must match the corresponding example input after substituting the chosen team slug. If either is missing or different, stop. List the teams. Exactly one entry must have the chosen `slug`, and its `name` must match the one the user gave. Matching team IDs establish the same team access. Two different accounts can belong to the same teams. Netlify's identity read is not granted, because it returns an email address.

```json call
{ "path": "<alias>.netlify-team-services-reader", "input": { "selectSchema": { "operation": "get-teams" } } }
```

4. List that team's projects. Pass the confirmed slug on every project list. Without it Netlify lists projects from every team the account belongs to.

```json call
{ "path": "<alias>.netlify-project-services-reader", "input": { "selectSchema": { "operation": "get-projects", "params": { "teamSlug": "<team slug>" } } } }
```

Use these calls only when the user asks for a team or project list. Don't poll them, and don't use them to find other data.

## Validate a renewed sign-in

Use this when the user renews the Netlify sign-in and wants proof that the profile has the same bounded access afterwards. Never sign in, enter a password, approve a passkey or fill a form for the user. Never read or copy the profile's credential store.

Renewal checks require a previously synced Everyplace workspace with `workspace/connections.json`. Set `$everyplaceHome` to its absolute Everyplace home. If the workspace is missing or unsynced, report renewal as unverified and stop. For each connection check, run this from the same directory as the gateway.

```sh
(cd -- "$profile" && EVERYPLACE_HOME="$everyplaceHome" CODEX_HOME="$profile" everyplace connections check --json)
```

Match rows by `server` equal to `$netlifyAlias`, never by display name. If there is a matching `origin: "local"` row, use it and ignore matching workspace hints: Codex can report the origin without the full URL, so the workspace hint has no live status. Otherwise use the matching `origin: "workspace"` row. Require exactly one row after selecting the origin.

The gateway gives the same result for a stored sign-in and a new one, and Codex reports both as `oAuth`. Codex also refreshes an expired token on its own without signing in again. A check that passes only after the user says they signed in proves nothing. The protocol therefore requires one observed signed-out state between two checks in the same profile.

1. **Before.** Run every step in "Check the profile, account and team". Record the profile path, the `search` paths, the sorted team IDs from the team list, the chosen team's ID, slug and name, and the number of projects returned. Then confirm the boundary:
   - The selected row shows `discovered` with `oAuth`, and the report shows `"executor": false`. The command exits with 2 when any connection in the profile is not `discovered`, so read the Netlify row rather than the exit status.
   - Neither the updater nor the user reader appears in the catalog. Never attempt a write to test the grant.
   - The gateway's `execute` accepts only granted paths and no code.
2. **Signed out.** The user ends the sign-in in their own way, for example with `CODEX_HOME="$profile" codex mcp logout "$netlifyAlias"`, or waits until Netlify asks them to sign in again. In the same profile, the selected connection row must show `login-required`, and `search` with `{}` must return `[]`. Record both.
3. **Renewal.** The user runs `CODEX_HOME="$profile" codex mcp login "$netlifyAlias"` and completes Netlify's sign-in in their own browser.
4. **After.** Repeat step 1 with the same profile, gateway registration and team.

Report one verdict:

- **Renewed.** Step 1 passed, step 2 was observed, and step 4 passed with the same two paths, the same team IDs, and the same chosen team ID, slug and name. The project count may change. Report the difference without listing projects.
- **Renewal unverified.** Steps 1 and 4 passed, but step 2 was not observed. A cached session could give the same result.
- **Failed.** Any other result, including a different team list, an extra or missing tool, an updater or the user reader becoming available, or `"executor": true`. Stop and report the first difference. Don't widen the grant, switch profiles or try another route.

## Results

- A failed read returns no details. Check the profile, its sign-in and the team slug, then tell the user.
- The gateway withholds results that look like secrets. Report the read as withheld and don't try to recover the data another way.
- Summarize team and project lists in the reply. Don't copy them into files, logs, commits, issues or shared documents.
