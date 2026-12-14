---
name: finance-reads
description: Use when the user asks you to search or read their Finance transactions through a connection. Restricted reads are disabled until the provider can enforce them.
---

Restricted Finance transaction reads are disabled. Checking the connection's health is the only Finance step this skill allows. Don't search, read or summarize transactions, and don't fall back to `get_finances`, the household scope or another connection.

These instructions are not a security boundary. A read is safe only when the provider itself refuses everything outside the scope below, so the check decides, not this text.

## Check the provider

1. With Executor, run `search` for the Finance app and `describe` on its `search_transactions` path. Both return metadata only. Don't call a Finance tool.
2. Save both results' `items` in one JSON file as `{ "items": [...] }`. Leave out the account ids.
3. Run `node <this skill's folder>/finance-reads.mjs <file>`.

Exit 1 lists the missing prerequisites. Report them to the user and stop. Exit 0 means the provider can enforce the scope, and reads still stay off until the user opts in.

The Personal Finance contract checked on 14 December 2026 is missing all four:

- **A read-only grant.** The same connection exposes `update_transaction` and `add_transactions`.
- **An account-bound grant.** `search_transactions` treats `account` as an optional filter. Without it, the tool reads every account the user can see.
- **A closed input schema.** The tool accepts undeclared keys.
- **Field selection.** Results include descriptions, counterparties and notes, and there's no way to request fewer fields.

## The opt-in scope

Only the user opts in, and only after the check passes. The opt-in names one profile and one account. Each read is one `search_transactions` call with:

- the opted-in `account` and `scope` `me`
- explicit `from` and `to` dates, at most 31 days apart
- `limit` at most 25
- `fields` set to date, amount, currency and category
- optionally `q`, `category`, `direction` (`in` or `out`) and `cursor`

`planRead` in `finance-reads.mjs` builds that call or refuses it. Refuse a request for a different profile or account, a missing or wider date range, or any other filter. Don't retry the request with a broader scope. If a row comes from another account, stop and report it.

Never call `update_transaction`, `add_transactions` or any other tool that changes Finance data, and never change permissions, accounts, configuration or credentials.
