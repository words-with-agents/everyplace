---
name: finance-reads
description: Use when the user asks you to search or read their Finance transactions through a connection. Restricted reads are disabled until the provider can enforce them.
---

Restricted Finance transaction reads are disabled. Checking the connection's health is the only Finance step this skill allows. Don't search, read or summarize transactions, and don't fall back to `get_finances`, the household scope or another connection.

These instructions are not a security boundary. A catalog lists tools and their inputs. Only the provider can verify a credential's permissions and account scope.

## Check the provider

1. With Executor, run `search` for the Finance app and `describe` on its `search_transactions` path. Both return metadata only. Don't call a Finance tool.
2. Keep the tool paths and the full `describe` signature in a local JSON file as `{ "items": [...] }`. Redact account IDs from the signature too.
3. With Node 22.20 or newer, run `node <this skill's folder>/finance-reads.mjs <file>`.

The diagnostic exits 1 and lists the restrictions it cannot verify. Report them and stop. A required account field or a filtered list of tools cannot authorize a read.

The current catalog leaves four questions open.

- Does the credential allow only reads? The catalog also lists `update_transaction` and `add_transactions`.
- Does the provider bind the credential to one account? The `account` filter is optional.
- Does the provider reject unknown input fields? The signature permits extra keys.
- Can the server return only the selected fields? The input has no field selector.

## The opt-in scope

This proposed scope needs provider-side enforcement and explicit user approval before use. The opt-in names one profile and one account. Each read is one `search_transactions` call with:

- the opted-in `account` and `scope` `me`
- explicit `from` and `to` dates, covering at most 31 calendar days inclusive
- `limit` at most 25
- `fields` set to date, amount, currency and category
- optionally `q`, `category`, `direction` (`in` or `out`) and `cursor`

`planRead` in `finance-reads.mjs` models that request for tests. It cannot grant access or run a tool. Refuse a request for a different profile or account, a missing or wider date range, or any other filter. Don't retry the request with a broader scope. If a row comes from another account, stop and report it.

Never call `update_transaction`, `add_transactions` or any other tool that changes Finance data, and never change permissions, accounts, configuration or credentials.
