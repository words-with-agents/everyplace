---
name: google-access
description: Use when the user asks whether an agent can use Gmail or Google Calendar through Google's hosted MCP servers in a Codex profile, or why those tools are listed but calls fail. Checks registration, sign-in and one read per product without reading mail or events.
---

This skill only checks access. It never reads, drafts, sends or changes mail or events, and it does not replace a Gmail or Calendar workflow. Never register servers, sign in, create OAuth clients, enable APIs or grant scopes for the user.

## What a listed tool means

Google's [Gmail](https://developers.google.com/workspace/gmail/api/reference/mcp) and [Calendar](https://developers.google.com/workspace/calendar/api/v3/reference/mcp) MCP servers live at `https://gmailmcp.googleapis.com/mcp/v1` and `https://calendarmcp.googleapis.com/mcp/v1`, with `/mcp/v1self` for clients without form elicitation. [Google answers `tools/list` without sign-in](https://developers.google.com/workspace/guides/configure-mcp-servers#troubleshooting), so a client can show the server as connected and list every tool before OAuth finishes. A listed tool, a connected status or a `discovered` row from `everyplace connections check` is not authorization.

Google checks four things only when a tool is called: the sign-in, the granted scopes, that the MCP service and product API are enabled in the OAuth client's Cloud project, and that the client has **Use this client for an AI-powered agent** selected. Google has no dynamic client registration, so sign-in needs a static OAuth client the user created. Everyplace cannot see that client, its project or its settings. Never claim to know them.

## Run the preflight

1. Ask the user for the Codex profile to check, as an absolute path. If the profile has more than one Gmail or Calendar registration, ask which one and pass its name.
2. With Node 24 or newer and the Everyplace CLI on `PATH`, run from this skill's folder:

   ```sh
   node scripts/preflight.mjs --codex-home "<absolute-profile-path>" [--gmail <server>] [--calendar <server>]
   ```

   The script runs `codex mcp list --json` from the selected profile directory, the same working directory the gateway uses for Codex. For each product that is signed in, it starts `everyplace gateway` with only the probe read allowed and makes one call: `list_labels` for Gmail, `list_calendars` with `pageSize: 1` for Calendar. Both are read-only metadata reads. The script discards their results and prints only the outcome.
3. Report each product separately. Exit 0 means both are ready; exit 1 means at least one is not.

## States

Each product gets its own `state`. Report it with the `next` text and stop at the first state that is not `ready`. Don't retry, switch profiles or try another provider.

| State | Meaning |
|---|---|
| `registration_missing` | No server in this profile points at Google's endpoint, or the named server does not exist. |
| `registration_ambiguous` | Several servers point at the endpoint. Ask which one. |
| `registration_mismatch` | The named server points somewhere else, or its name can't be passed to the gateway. |
| `disabled` | The registration is turned off. |
| `oauth_required` | Codex reports no sign-in for this server. |
| `auth_unverified` | Codex reports neither OAuth nor a bearer token for it. |
| `tool_unavailable` | The gateway can't offer the probe: the server isn't connected, failed to list tools, or doesn't list the tool as read-only. |
| `unreachable` | Codex or the gateway did not provide a usable reply. |
| `call_rejected` | Google rejected the probe. `possibleCauses` lists Google's documented causes; the gateway hides the status, so the check cannot tell which applies. |
| `call_inconclusive` | The gateway listed the tool but returned a generic error on the probe. Check the profile and its connections as well as the Google settings in `possibleCauses`; the error does not establish that Google rejected the call. |
| `ready` | The probe call succeeded. `resultWithheld: true` means the gateway held back the result, but the call was authorized. |

## What `ready` proves

`ready` proves one call worked for this profile, this registration and this sign-in today. The token holds at least one of the scopes in `proves.scopesAnyOf`, and Google accepted the OAuth client and project. It does not prove that other tools work:

- Gmail `search_threads`, `get_thread` and `get_message` accept `gmail.readonly`, `gmail.messages.readonly`, `gmail.messages`, `gmail.modify` or `https://mail.google.com/`. The last is an accepted alternative for both the probe and these reads, not a recommendation to grant broader access. A token with only `gmail.labels` or `gmail.metadata` passes the probe and still fails those reads.
- Calendar `list_events` and `get_event` need `calendar`, `calendar.readonly`, `calendar.events` or `calendar.events.readonly`. A token with only `calendar.calendarlist.readonly` passes the probe and still fails them.

Say which scopes the probe covers. If the user needs another read, they must confirm its scope was granted; a check in one profile proves nothing about another.
