---
name: stripe-access
description: Use before any Stripe work through a Codex profile, to check that the selected Stripe connection is bound to the expected account ID and mode. It checks identity only and never reads payments, balances or customers.
---

Check each Stripe connection on its own before you use it. The check reads only which account and mode the selected registration's session reaches. It reads no financial or customer data, and it cannot tell what the credential may do.

These instructions are not a security boundary. Only Stripe can enforce a credential's permissions, and a session's tool list doesn't show them: a missing write tool doesn't make a key read-only, and a listed one doesn't prove it can write. Report permissions as unverified unless the user checked the key or OAuth grant in the Stripe Dashboard.

## What the user names

For each connection, ask for the connection's name, the absolute path of its Codex profile, the exact registration name in that profile, the expected account ID (`acct_…`) and the expected mode, `live` or `sandbox`. Never pick a profile, registration, account or mode yourself. A check in one profile or registration proves nothing about another, so each connection needs its own registration.

## Gather the evidence

1. Read the registrations without connecting: `CODEX_HOME="$profile" codex mcp list --json`. It shows how the credential is supplied, never its value. Don't read the key or the environment variable it names.
2. Serve only the identity read for that registration through the Everyplace gateway, as a stdio MCP server in the client. An OAuth registration (`auth_status` `o_auth`) reports its accounts with their mode:

   ```sh
   everyplace gateway --codex-home "$profile" --allow "$registration.list_available_accounts_or_orgs"
   ```

   A registration with an agent API key (`auth_status` `bearer_token`) reports its account without a mode:

   ```sh
   everyplace gateway --codex-home "$profile" --allow "$registration.get_stripe_account_info"
   ```

3. Call `search` with `{}`. It must list exactly that one path. Then `call` it with `{ "path": "<registration>.<tool>", "input": {} }`. If the gateway doesn't list the tool, the registration isn't signed in, or the call fails, that is missing evidence: stop for that connection.
4. Write one entry per connection to a local JSON file, outside any repository:

   ```json
   [{
     "binding": { "connection": "<name>", "profile": "<absolute profile path>", "registration": "<registration>", "account": "acct_…", "mode": "live" },
     "profile": "<the CODEX_HOME you listed>",
     "registrations": "<the codex mcp list --json array>",
     "identity": { "path": "<registration>.<tool>", "result": "<the gateway call result>" }
   }]
   ```

5. With Node 22.20 or newer, run `node <this skill's folder>/stripe-access.mjs <file>`. It prints one result per connection and exits 1 unless every one is verified. Delete the file afterwards.

## What fails

The script fails closed with a `kind` and a `reason`:

- `login`: the registration isn't signed in, or the identity read failed.
- `mismatch`: another account or mode, another profile's evidence, or a server other than `https://mcp.stripe.com`.
- `ambiguous`: two registrations with the name, two connections on one registration, a session that reaches more than one account, mode or organization, or a registration that sends extra headers such as `Stripe-Account`.
- `missing-evidence`: no registration, no identity result, or a result without an account ID or mode.

A key session always fails as `missing-evidence`: `get_stripe_account_info` reports no mode, and the key's prefix is the credential itself. To verify a key connection's mode, the user has to connect that account through OAuth instead. Don't infer the mode from the account ID, a dashboard link or the account's name.

Report each connection's result as printed. A verified connection means only that its session reaches the expected account in the expected mode, with permissions unverified. On any failure, stop using that connection and tell the user what failed. Don't retry with another profile, registration, account or mode, and don't sign in, reconnect, create keys or change grants for the user.

Never call `stripe_api_read`, `stripe_api_write`, `stripe_analytics`, Treasury tools or any other Stripe tool for this check, and never add them to the gateway grant.
