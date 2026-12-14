---
name: cloudflare-reads
description: Use when the user asks to inspect Worker errors, Workers Builds or D1 data in a Cloudflare account read-only, through the Everyplace gateway and a Codex profile for that account.
---

Use a dedicated Codex profile and `everyplace gateway`. Never grant Cloudflare's Code Mode `execute` or `search`, use a different account, or switch to another service on failure.

## Choose a compatible catalog first

Codex 0.177.4 rejects a server listing more than 2,048 tools before it applies `enabled_tools` or the gateway's `--allow` list. Cloudflare's [full catalog](https://github.com/cloudflare/mcp/tree/9b9bf7856b6bd31c3fca534ca44a7d55bf08bdb9) exceeds this limit. On that version report Worker errors, Builds and database discovery as unavailable. Do not retry sign-in or ask for broader access.

### D1 with a known database ID

Cloudflare's default endpoint also lists `whoami` and `d1_studio`. Use a separate profile with an existing read-only account token scoped to one account with Account Settings Read and D1 Read. The identity check probes the List Accounts API, which needs Account Settings Read. Keep the token in the client's environment. Never put its value in commands or files.

```sh d1
CODEX_HOME="$profile" codex mcp add cloudflare --url https://mcp.cloudflare.com/mcp --bearer-token-env-var CLOUDFLARE_READ_TOKEN
everyplace gateway --codex-home "$profile" --allow cloudflare.whoami --allow cloudflare.d1_studio
```

Use the absolute path of the selected profile for `$profile`. Run the first command once during setup. Register the second command as the client's stdio server. Check that `search` with `{}` shows exactly those two reads. Call `whoami` with `{}` and require its `id` to equal `account:<id>` for the chosen account. Stop on a user identity, an account mismatch, a conflicting name, a missing database ID or a failed check. Use only the `d1_studio` examples below with that account ID and the database UUID the user supplied. Skip the full catalog setup and discovery calls.

### Full catalog for clients that can load it

The user does this once per Cloudflare account, outside any project checkout. Do not sign in or create tokens for them. Use a user-owned API token restricted to the chosen account. Grant User Details Read and Account Settings Read for the `whoami` identity checks, and only the product read permissions needed: [Workers Metadata Read-Only at the Workers product scope](https://developers.cloudflare.com/workers/authorization/workers/) (or an existing Workers Observability Read grant) for errors, Workers CI Read for Builds, and D1 Read for database reads. Do not grant Edit or Write. [Builds requires a user principal](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#create-an-api-token); an account-owned token can be used for errors or D1, but not Builds.

```sh
profile="$HOME/.local/share/everyplace/cloudflare-<account>"
mkdir -p "$profile"
CODEX_HOME="$profile" codex mcp add cloudflare --url "https://mcp.cloudflare.com/mcp?codemode=false" --bearer-token-env-var CLOUDFLARE_READ_TOKEN
```

Set `CLOUDFLARE_READ_TOKEN` in the client's environment, not in the command or profile files. Do not use the default OAuth consent for these reads: it does not grant product reads, and the gateway does not surface Cloudflare's request for additional scopes.

Register this command in the client as a stdio MCP server, with `$profile` as an absolute path. Grant nothing else.

```sh grant
everyplace gateway --codex-home "$profile" \
  --allow cloudflare.whoami --allow cloudflare.accounts_get \
  --allow cloudflare.o11y_issues_list --allow cloudflare.o11y_issues_occurrences \
  --allow cloudflare.builds_list --allow cloudflare.builds_get --allow cloudflare.builds_logs \
  --allow cloudflare.d1_list --allow cloudflare.d1_get --allow cloudflare.d1_studio
```

Keep these out of the grant, even when asked:

- `o11y_telemetry_query`, `o11y_telemetry_keys` and `o11y_telemetry_values`. Cloudflare marks them as not read-only, so the gateway refuses them. For raw Workers Logs events, send the user to the dashboard's query builder.
- `d1_query` and `d1_raw`, which run any SQL including writes.
- `analytics_sql_accounts_get`, which runs any Analytics Engine SQL.
- Tools that return Worker code, secrets or settings, and Code Mode's `execute` and `search`, which run code.

## Check the account for the full catalog

Before reading account data, call `search` with `{}` and confirm all 10 granted paths and no others. An empty list does not prove a lack of permissions. Check the client catalog limit first. Stop at the first failure.

1. Ask the user which profile and which Cloudflare account to read, by name and account ID. Make sure the gateway you call was registered with that profile. Never choose an account yourself.
2. Call `whoami`. An account token returns `account:<id>`, which must equal the chosen ID. A user sign-in returns `user:<id>` and can reach several accounts.
3. Call `accounts_get` with the chosen ID. Its `name` must match the one the user gave.

```json call
{ "path": "cloudflare.whoami", "input": {} }
```

```json call
{ "path": "cloudflare.accounts_get", "input": { "path": { "account_id": "<account id>" } } }
```

4. Pass that ID on every later call, as `path.account_id` or as `account_id` for `d1_studio`. Never leave it out, so a sign-in that reaches several accounts can't pick one for you. Don't change it in the session; to read another account, start again from step 1.

## Worker errors

Workers Observability groups errors into issues. List the active ones for one Worker by its script name, most recent first, then read a few occurrences of one issue.

```json call
{ "path": "cloudflare.o11y_issues_list", "input": { "path": { "account_id": "<account id>" }, "query": { "service": "<worker name>", "status": "active", "orderBy": "lastObserved", "order": "desc", "perPage": 10 } } }
```

```json call
{ "path": "cloudflare.o11y_issues_occurrences", "input": { "path": { "account_id": "<account id>", "issueId": "<issue id>" }, "query": { "per_page": 5 } } }
```

## Builds

Ask the user for the [script tag](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/#get-your-worker-tag) of the exact deployed Worker in the chosen account. Have them follow Cloudflare's lookup instructions for that Worker if they only know its name. Don't substitute a Worker name or the ID from the beta Workers list. If the tag cannot be confirmed, stop without calling Builds. List recent builds by tag, then read one of the returned builds and its log. Page through the log with the cursor the previous page returned.

```json call
{ "path": "cloudflare.builds_list", "input": { "path": { "account_id": "<account id>", "external_script_id": "<script tag>" }, "query": { "per_page": 5 } } }
```

```json call
{ "path": "cloudflare.builds_get", "input": { "path": { "account_id": "<account id>", "build_uuid": "<build uuid>" } } }
```

```json call
{ "path": "cloudflare.builds_logs", "input": { "path": { "account_id": "<account id>", "build_uuid": "<build uuid>" } } }
```

If the list is empty, report that no builds were returned for the confirmed tag. An empty response does not verify the Worker or the selector. Do not try other identifiers.

## D1

With the full catalog, find the database by name. With the smaller catalog, skip `d1_list` and `d1_get`. Use `d1_studio` for every query. It runs one read-only statement per query and refuses writes and multiple statements before sending them. Omit `sql` to list the tables.

```json call
{ "path": "cloudflare.d1_list", "input": { "path": { "account_id": "<account id>" }, "query": { "name": "<database name>", "per_page": 20 } } }
```

```json call
{ "path": "cloudflare.d1_get", "input": { "path": { "account_id": "<account id>", "database_id": "<database id>" } } }
```

```json call
{ "path": "cloudflare.d1_studio", "input": { "account_id": "<account id>", "database_id": "<database id>", "title": "Tables" } }
```

```json call
{ "path": "cloudflare.d1_studio", "input": { "account_id": "<account id>", "database_id": "<database id>", "title": "Recent workspaces", "sql": "SELECT id, created_at FROM workspace ORDER BY created_at DESC LIMIT 20" } }
```

Keep each query small:

- Read only what the user's question needs. Prefer counts and aggregates to rows.
- Start with `SELECT` or `WITH`. Name the columns instead of `*`, except in `count(*)`.
- End a row query with `LIMIT 20` or less. The text result holds at most 20 rows anyway.
- Leave out `steps` unless the user wants to see how you got to the answer.
- Don't read columns or tables that hold sessions, tokens, OAuth grants, passkeys, verification codes, API keys or email addresses, even when asked. Count them instead.

## Results

- The gateway runs each request in an ephemeral session without retries. A failed read returns no details. Check the profile, its sign-in and the account ID, then tell the user. Do not switch tools or accounts to get around it.
- The gateway withholds results that look like secrets. Report the read as withheld and don't try to recover the data another way.
- For structured D1 Studio results from Cloudflare, the gateway omits the duplicate account ID from the database metadata and screens all rows and remaining fields. Text previews show at most 20 rows per result and 300 characters per cell; the structured result retains all screened rows.
- Some results arrive only as JSON text. Make dependent reads one `call` at a time.
- Results can hold private data. Summarize them in the reply. Never paste rows of personal data, or copy results into files, logs, commits, issues or shared documents.
