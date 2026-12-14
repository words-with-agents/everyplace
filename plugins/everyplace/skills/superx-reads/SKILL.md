---
name: superx-reads
description: Use when the user asks to check that their SuperX API key works over direct MCP, or to read one public X post (text, author, counts) through SuperX, from a Codex profile with a direct SuperX connection.
---

Check direct SuperX access and read one public X post through `superx-reads.mjs` in this skill's folder. The script uses the selected Codex profile's direct registration of `https://api.superx.so/v1/mcp` and the key from the environment variable that registration names. It calls only `get_me` and `lookup_x_post`. Never draft, score, predict, schedule, publish or change anything in SuperX, and never call another SuperX tool for this skill.

Being signed in on superx.so does not give an agent MCP access. The MCP server only accepts an API key, and without one it answers `401`. Run the check before the first read on each computer.

## Set up once

Follow the SuperX section of the Everyplace guide: in the profile's `config.toml`, add a server with the exact URL under a local name such as `superx_local` and set `bearer_token_env_var = "SUPERX_API_KEY"`. The user sets the variable in their own shell, not in a file, command or chat. A read-only key is enough. Never put the key in the URL (`/v1/mcp/<key>`) or in `http_headers`, and never create, rotate or change the user's keys, registrations or grants yourself.

## Check direct access

Run this from the user's trusted project directory, with the profile's absolute path. Node 24 or newer.

```sh
CODEX_HOME="<absolute-profile-path>" node <this skill's folder>/superx-reads.mjs check --server superx_local
```

The script prints one JSON line and fails closed. It requires:

- exactly one enabled registration with that name and the exact URL, sending the key from an environment variable
- no SuperX registration in the profile that keeps the key in a keyed URL or an inline header
- a `sxk_` key in that variable in this environment
- a server that lists `get_me` and a `lookup_x_post` taking a required `post_id` and an optional `include_quotes`
- a `get_me` reply with the key's scopes

On success, report the plan and scopes. If `readOnly` is false, suggest a read-only key; the script still calls only reads. On failure, report `reason` and stop. After a `401`, the user creates or rotates a key in SuperX's API / MCP / CLI tab and sets it locally. Don't retry with another key, a keyed URL, another profile or the synced workspace entry.

## Read one public post

```sh
CODEX_HOME="<absolute-profile-path>" node <this skill's folder>/superx-reads.mjs lookup https://x.com/<user>/status/<id> --server superx_local
```

Pass one numeric post id or one `https://x.com` or `https://twitter.com` status URL the user gave you. The script repeats the registration and tool checks, then calls `lookup_x_post` with only `post_id`. It keeps the post only if SuperX returns that same id and its status URL, and prints a fixed set of fields: text, author handle and name, created time, reply target, counts, media types and URLs, link card, and the quoted post's id, URL, text and author.

Each lookup spends a SuperX enrichment unit. A repeat lookup within 15 minutes may return a cached result; cache hits do not count toward the daily allowance of 300 live lookups, shared with Ask SuperX in the app. Look up only the posts the user asked about, one per run, and never sweep replies, quotes, timelines or profiles. On `post_not_found` the script retries once, as SuperX recommends, then reports the post as deleted, protected or wrong. On `lookup_quota_exceeded` or `rate_limited`, report it and stop.

Report the post's URL, author, text and counts, and say when you retrieved the result through SuperX. Don't claim that SuperX fetched it from X at that time. A check in one profile proves nothing about another.
