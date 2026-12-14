---
name: stripe-access
description: Use before Stripe work through a Codex profile to check the selected Stripe registration and explain why its account and mode cannot yet be verified.
---

Check each Stripe connection on its own before you use it. The script checks local registration settings only. It does not open a Stripe session, read financial or customer data, or change configuration. It cannot verify permissions; only Stripe enforces them, and a session's tool list doesn't show what the credential may do.

## Check the selected registration

1. Ask the user for the connection name, absolute Codex profile path, exact registration name, expected `acct_…` ID and expected mode (`live` or `sandbox`). Never choose these yourself. Each connection needs its own registration.
2. With Node 22.20 or newer, run `node <this skill's folder>/stripe-access.mjs <bindings.json>`. The input file contains only the requested bindings, one entry per connection:

   ```json
   [{ "connection": "<name>", "profile": "<absolute profile path>", "registration": "<registration>", "account": "acct_…", "mode": "live" }]
   ```

   Do not run `codex mcp list --json` directly or copy its output into evidence. It can contain inline header or environment credentials, including those of unrelated registrations. The script captures it privately in the profile directory (the same working directory the gateway uses) and prints only verdicts. Do not inspect key values or the variables that provide them.
3. Report the script's verdict per connection and permissions as `unverified`. The script currently exits nonzero for every binding. Do not use a connection on the strength of a registration check. Do not try another profile or account, sign in, reconnect, create keys or change grants for the user.

## Why verification stops

- `login`: the registration is not signed in.
- `mismatch`: the registration does not point to the hosted Stripe MCP endpoint.
- `ambiguous`: duplicate registrations or bindings, or extra headers that could select another account.
- `missing-evidence`: no usable registration or no supported identity read. Key sessions cannot prove mode from account info. For OAuth, no standalone identity-only tool returning both account and mode has been confirmed through the Everyplace gateway.

Never grant or call `stripe_analytics`, `stripe_api_read`, `stripe_api_write`, Treasury tools or any other Stripe tool to work around missing identity evidence. Don't infer a mode from a key prefix, account ID, dashboard link or account name.
