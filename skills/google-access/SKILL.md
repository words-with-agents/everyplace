---
name: google-access
description: Use when the user asks whether an agent can use Gmail or Google Calendar through Google's hosted MCP servers on this computer, or when those tools are listed but a read fails. Sets up the connection and proves read access with one probe.
---

A listed tool is not authorization. Google answers `tools/list` without sign-in, so a server shows as `discovered` and lists every tool before OAuth finishes. Google checks the sign-in, the granted scopes, the enabled MCP service and API in the OAuth client's Cloud project, and the client's "Use this client for an AI-powered agent" setting only when a tool is called. A scope set of metadata only passes a metadata probe and still fails `list_events` or `search_threads`. Proof is one read that needs the access level you want.

## Set up

The owner runs these in a terminal on this computer. Never create OAuth clients, enable APIs or type secrets for them; Google has no dynamic client registration, so sign-in needs a client they made.

1. `everyplace connections add google_calendar` registers the saved connection in the profile's Codex home (an existing registration with the same URL is adopted under its key). The client secret comes from a hidden prompt or `--client-secret-file`, never from chat or argv.
2. `everyplace connections login google_calendar` signs in without a browser and asks Google for offline access, so the token refreshes. Open the printed URL on any device, then paste the address the browser ends on.
3. `everyplace connections grant google_calendar --reads` lets the gateway offer the reads. A write needs its own named grant (see Write).
4. `everyplace connections check --probe` verifies. Its `next` field names the command for the first missing step; run that one and check again.

Report the state per product (`google_calendar`, `google_gmail`) and stop at the first step that fails. Do not retry another profile or provider.

## Read

Find tools with `search`, then read with `execute`; the script calls tools by path:

```js
return await call("google_calendar.list_events", { calendarId: "primary", pageSize: 10 })
```

An unlisted tool means a missing grant: run `everyplace connections grants` to see what the gateway allows.

## Write

Writes go through the `write` tool with the grant's named endpoint and its match; reading a grant never allows a write. The read sign-in does not cover a write, so ask the owner to sign in again with `everyplace connections login google_calendar --write create_event`, then add the grant with `everyplace connections grant google_calendar.create_event --write --match '<json>'`.

## What `check --probe` proves

It makes one read that needs the chosen level (`list_events` for Calendar, `search_threads` for Gmail), discards the result and prints `access read` for that connection. `access none` means Google or the gateway rejected the read: check the scopes granted at sign-in, the Cloud project settings and the account. It proves one call for this profile and sign-in today; another tool needs its own check.
