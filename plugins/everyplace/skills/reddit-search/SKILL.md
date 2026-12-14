---
name: reddit-search
description: Use when the user asks to search public Reddit posts through Everyplace. Check availability without fetching any posts.
---

This skill only checks availability. Everyplace does not yet support a verified provider that guarantees public-only Reddit results before they reach the agent. Report that Reddit search is unavailable and do not call a candidate, even if its description says it searches public posts.

## Check availability

The bundled `everyplace` MCP connection serves the hosted skill library and does not expose connector `search` or `describe`. A saved connection in that library does not make it callable. Discovery needs a separately registered local stdio server running `everyplace gateway`, with the Codex CLI, a dedicated Codex profile configured with a trusted direct connector, and an explicit `--allow <server.tool>` read grant for that exact tool. The grant limits which tools are exposed; it does not guarantee that results are public. Use the existing local gateway if present. If not, report Reddit search as unavailable; do not install or configure a connector on the user's behalf.

1. On the local gateway, run `search` with `{ "query": "reddit" }`. Save the MCP tool result object (`{ "content": [{ "type": "text", "text": "..." }] }`, without the JSON-RPC envelope) to `search.json`. Do not send the user's search terms.
2. With Node 22.20 or newer, run `node <skill-folder>/reddit-search.mjs check search.json`. If there is exactly one Reddit search candidate (excluding Reddit Ads), the helper prints its path as `candidate`. If it does not, report the reason and stop.
3. Use the local gateway's `describe` with `{ "path": "<candidate>" }`. Save its MCP tool result object to `describe.json` in the same format as above. Run `node <skill-folder>/reddit-search.mjs check search.json describe.json`. The helper decodes the JSON in each text block and exits 1 with the reason Reddit search is unavailable. Report the reason and stop. If the gateway metadata is unavailable, report that and stop.

Do not use gateway `call` or `execute`, fetch or scrape Reddit, ask for credentials, sign in, or switch to another tool or service. Never post, comment, vote, message, save or subscribe.
