# Teleproxy

Manage Claude Code accounts and a Codex subscription pool on Linux. For HTTP clients, run the pool or forward requests to local or remote upstreams. Both listeners bind to loopback, authenticate local clients and use the same request metrics. Single-upstream mode can translate between Messages and Responses using [ai-protocols](../ai-protocols).

Moving from CLIProxyAPI? Follow the [migration guide](../../cli/MIGRATION.md) to check existing clients and test a rollback before switching.

## Install

Use Node.js 24.15 or newer and pnpm 11. From the repository root, install dependencies without preparing the Everyplace app, then build Teleproxy.

```sh
pnpm install --frozen-lockfile --ignore-scripts
cd packages/teleproxy
pnpm build
```

The build compiles the local `ai-protocols` package first. Run `node dist/src/cli.js` in this directory wherever the examples use `teleproxy-pilot`. To install on a computer without the checkout, build the [offline archive](#offline-archive). Its runner only needs Node.js and npm.

## Run Claude Code on a subscription

Use the installed Claude Code binary and Node.js 24. Choose a private directory outside projects and synced folders. A fixed account chosen with `everyplace accounts use claude <alias>` (or in computer Settings) runs without any service; start the [native service](#run-a-native-codex-pool) with this directory only when you want automatic rotation (`auto`) across accounts. A named Claude account (`everyplace teleproxy claude <alias>`) also works independently.

```sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
everyplace teleproxy login claude studio
everyplace teleproxy login claude personal
everyplace teleproxy status claude
everyplace teleproxy claude
```

The standalone package accepts the same commands with `teleproxy-pilot` in place of `everyplace teleproxy`. Its library exports are `@everyplace/teleproxy/commands`, `@everyplace/teleproxy/claude` and `@everyplace/teleproxy/routing`. The Everyplace CLI bundles the commands from this package.

Choose a different alias for each account. Use lowercase letters, digits, underscores and hyphens, starting with a letter or digit. Sign-in runs `claude auth login --claudeai` in a [separate Claude configuration directory](https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts). Claude Code owns sign-in, storage and renewal. The launcher clears inherited Anthropic, gateway and Teleproxy credentials. Keep project and managed settings free of provider overrides.

For T3 Code, add one Claude provider and run `everyplace teleproxy claude --launcher` to install or update the Everyplace Claude launcher (`$TELEPROXY_POOL_DIR/claude/auto.mjs`), including for previously registered Claude accounts. Use the printed absolute path as the Claude Code executable and leave the home override empty. In fixed-account mode it launches that account directly; in Auto mode it routes through the native service. The launcher needs `node` and the original `claude` on PATH. It passes through arguments and standard streams.

The accounts of a pool keep their transcripts and project memory in one folder, `~/.claude/projects`. Each account's own `projects` folder is a link to it. Sign-in creates the link. For accounts registered earlier, `everyplace teleproxy claude --launcher` moves their transcripts there and links them, also while sessions are running. A file that differs from the one already in the shared folder stays in a `projects.<id>` folder beside the link, and the command prints that folder. Agent SDK clients such as T3 Code list, read and fork sessions in `~/.claude/projects` without the launcher, and `--resume <id>` starts a session that only exists there on an available account. Plain `claude` and every pool of the same user read that folder. To keep a pool's history apart, set `TELEPROXY_CLAUDE_PROJECTS` to another absolute folder for its `login` and `claude --launcher` commands, and set the client's home override to the folder that contains it.

`everyplace teleproxy claude` and `everyplace teleproxy claude --auto -p "…"` use all registered Claude accounts in this pool. Only pool accounts that may receive the same conversation history, including tool results. Use separate pools for separate Everyplace profiles or pin an account with `everyplace teleproxy claude studio`.

- New sessions prefer available Claude accounts closest to reset. Equally ranked Claude accounts take turns, including when none has a quota reading.
- A conversation stays on the same Claude account until it runs out of quota. With Claude Code 2.1.302 or newer, the next `--resume <id>` or `--continue` uses an available Claude account and [Claude Code’s native transcript resume](https://code.claude.com/docs/en/sessions#resume-a-session). The session ID and transcript stay in place. The replacement stays selected across restarts while it is available; if it is signed out, another available account can take over.
- A confirmed quota limit puts the Claude account on hold until the reported reset, or for 15 minutes when the reset is unknown. A 403 does not trigger a handoff.
- In the standard interactive terminal (`everyplace teleproxy claude`, optionally with `--continue` or `--resume <id>`), the launcher restarts Claude on another available Claude account when the quota failure matches the current prompt and no tool has started. Claude recovers the interrupted turn from the transcript. You may see the CLI redraw.
- In a live Agent SDK query, the launcher keeps the client connection open for an unanswered turn. It restores the accepted initialization and MCP configuration in memory. Claude continues the saved turn once without another user message. A streamed response, tool call, interrupt, or a configuration change the launcher cannot restore prevents automatic continuation.
- One-shot print commands and turns that cannot safely continue return the original failure. Resume with `everyplace teleproxy claude --resume <id>` when ready. Interactive `--continue` skips print and SDK sessions.
- Teleproxy keeps hashes of session IDs and working directories. It only switches when the original Claude account is still registered and exactly one local transcript matches. If no account is available or the transcript is missing, it stops.

New Claude accounts install a [status line](https://code.claude.com/docs/en/statusline) and enable [continuation after a reset](https://code.claude.com/docs/en/interactive-mode#wait-for-a-usage-limit-to-reset) for supported interactive sessions. Before starting Claude, the automatic launcher adds session and failure hooks to the selected Claude account, including Claude accounts registered before rotation was introduced. It preserves existing settings and hooks. New Claude accounts request one-hour prompt caching for main and subagent turns. The provider controls cache availability and lifetime.

For headless clients, set `TELEPROXY_CLAUDE_USAGE=1` on the native service. Put Claude Code on the service's PATH. Teleproxy asks Claude Code for plan usage at startup, every 15 minutes and at the weekly reset. This uses the experimental SDK `get_usage` control request with transcript scanning disabled. It sends no prompt. Teleproxy saves numeric five-hour, weekly and model limits with their timestamps. Explicit `--model` selections skip Claude accounts that have exhausted that model. Expired readings disappear.

If `settings.json` is symlinked, the automatic launcher loads its tracking hooks with `--plugin-dir` rather than editing the link or its target. If managed Claude Code policy disables plugin sideloading (`disableSideloadFlags`), pin that Claude account by name instead.

Run `everyplace teleproxy logout claude studio` to sign out and remove the launcher and quota snapshot. Claude settings and history remain in the Claude account. A new login installs the current launcher.

### Run the pool on every computer

Each computer keeps its own Claude accounts, so a session can only move to an account signed in on the computer it runs on. On every paired computer that runs Claude Code, install the pool and sign in to the same accounts:

```sh
everyplace teleproxy service install
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
everyplace teleproxy login claude studio
```

`service install` runs the pool and [T3 recovery](t3-recovery.md) from the installed Everyplace CLI, as systemd user units on Linux and launchd agents on macOS. Update the CLI and run it again to move both to the new version. It writes `~/.config/everyplace/teleproxy-pool.env` once, with a new client token, and leaves an existing file alone. With an existing file, the pool and the launcher stay in the folder its `TELEPROXY_POOL_DIR` names. It also refreshes the launcher. Use `--dry-run` to read the files first, `service status` to check them and `service uninstall` to remove them. Recovery does nothing on a computer without T3.

While `everyplace sync --watch` runs, the computer follows the fallback rule saved for the primary and reports the aliases of its Claude accounts. Library → Teleproxy names the computers that lack an account the primary has.

### Choose Claude fallback models

Update the native service and Everyplace CLI, then run `everyplace teleproxy claude --launcher` to refresh the launcher. Keep `everyplace teleproxy share --watch` running and [configure the rules](../../docs/reference.md#choose-claude-fallback-models) for this primary. Other computers with a pool receive the same rules through `everyplace sync --watch`. The launcher ignores rules after 20 minutes without a refresh.

Each rule can cover Agent SDK clients such as T3 Code (streaming JSON in both directions), other Claude CLI launches, or both. Named accounts bypass these rules. Pass a model alias or ID with `--model`. For an SDK retry the launcher can also identify the model from Claude’s initialization event.

Teleproxy checks all eligible accounts for the requested model. Choose 0% to wait for exhaustion or 1–99% to switch earlier. A missing model reading counts as available unless a cooldown applies. When every eligible account reaches a threshold, the launcher uses the first matching rule with an available destination and prints the change to standard error. If no destination is available, normal routing applies. Each new launch checks again.

## Run a native Codex pool

Choose a Linux account to own the pool. Use a private, absolute directory outside projects and synced folders. Each sign-in creates one owner-only subscription file. Only use subscriptions that allow the requested API and client. A successful sign-in or usage check does not guarantee inference permission. Teleproxy returns a permission refusal to the caller.

Start on a spare port. Keep the existing route until the clients, quota report and renewal work. Set the client token from a secret store and omit all upstream variables.

```sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
export TELEPROXY_PORT=18318
export TELEPROXY_CLIENT_TOKEN="$(openssl rand -hex 32)"
node dist/src/cli.js
```

In a second private terminal as the same user, set the same `TELEPROXY_POOL_DIR`. The accounts are local to the primary. The private control socket is separate from the model port.

```sh
export TELEPROXY_POOL_DIR="$HOME/.local/share/everyplace/accounts"
node dist/src/cli.js login codex studio
node dist/src/cli.js status
```

Sign-in runs the installed Codex CLI in an isolated home. Choose a unique, non-sensitive name using lowercase letters, digits, underscores or hyphens. Status shows the local ID, account name, remaining limits and renewal times in Unix milliseconds. Use `node dist/src/cli.js logout <id>` to remove one session from this pool. This removes its local grant, leaves other logins alone and does not revoke access at the provider. Use the provider's account settings for revocation.

For automatic renewal set `TELEPROXY_CODEX_CLIENT_ID` to the registered OAuth client ID that issued the grant. Without a matching client ID, sign in again when the session expires. Never run two refresh owners for the same grant.

After a confirmed Codex cancellation, stop the pool and set `cancelledSubscriptionEndsAt` in the private `codex-*.json` account file to the provider’s access end time in ISO 8601 format (for example, `2030-01-15T00:00:00Z`). Restart the pool to prioritize that deadline. At the deadline the pool stops assigning turns to that subscription. A started request can finish, but a pinned conversation needs a new session on an active subscription. Remove the field if you renew. The `expired` field tracks OAuth token expiry only.

For a migration test, use `TELEPROXY_POOL_READ_ONLY=1` with an owner-only directory of existing `codex-*.json` subscription files. The process needs permission to create its control socket. It reads the current access grants once and disables refresh, logout, reset and automatic messages. Use a separate directory for new sign-ins. Before transferring ownership, stop the previous refresh owner and its weekly scheduler. After a successful refresh, only the updated records hold the current grants. Preserve them on rollback.

To run the installed archive as a user service, use `systemd/everyplace-teleproxy-pool.service`. Put the settings in `~/.config/everyplace/teleproxy-pool.env` with mode 0600. Set absolute paths and literal values in that file. Keep the model port local. Other computers can reach the primary through their existing private tunnel.

### Recover a Codex session after a usage limit

The native pool recognizes `usage_limit_reached` in Responses errors, including errors inside an HTTP stream or WebSocket. The subscription waits until the provider's reset, or 15 minutes without a reset time. Other sessions pinned to a subscription that reported exhaustion or has an active zero-quota window receive the same limit signal. That signal carries the reset time only when no other subscription has quota, because clients such as T3 Code hold every new Codex session until then. Teleproxy never resends a started turn. A generic 429, a permission denial or a broken connection cannot authorize a session move.

On the primary, a trusted runner can pipe one JSON line into `teleproxy-pilot recover-codex` with `TELEPROXY_POOL_DIR` set. Send the native Codex thread ID as `sessionId`, the terminal failure time in ISO 8601 as `failedAt`, and the requested `model`. Use a direct connection or a private tunnel to the native pool so it sees the Codex thread ID. Keep the control socket private.

Only `{"ready":true}` authorizes one new turn from the saved transcript. It reserves a different subscription with recent available quota for that session. Explicit turn state and previous response IDs stay with the original subscription. The runner must verify the thread still needs recovery and send the new turn itself. An unsuccessful check leaves the session alone.

The pool matches the failure within 90 seconds of its own observation. It uses hashed session keys in memory and accepts evidence for 15 minutes, once per limit. After a restart or without a match, leave the original reset schedule in place.

### Recover a Claude session after a usage limit

`teleproxy-pilot recover-claude` takes the same JSON line for a Claude session ID. It answers `{"ready":true}` when the session's profile is out of quota and another profile or an eligible fallback model can take the saved transcript. It reserves nothing. Resuming the session through the automatic launcher moves it. [T3 recovery](t3-recovery.md) uses both commands.

### Codex background compaction in T3 Code

In Codex 0.177.4, add this line to the active `[model_providers.<id>]` table in `~/.codex/config.toml` when using the native pool or a Responses upstream that supports remote compaction v2.

```toml
capabilities.remote_compaction = "v2"
```

In T3 Code nightly, turn on **Settings → Labs → Background compaction** and start a new thread. T3 enables `features.async_compaction` for Codex. The old `features.remote_compaction_v2` flag has been removed.

Codex sends a `compaction_trigger` item in a streaming HTTP POST to `/v1/responses`, even when the foreground turn uses a WebSocket. Teleproxy relays `x-codex-turn-state` on both transports so the background request can reuse the foreground routing token. Leave this capability unset for `responses-via-messages`.

### Recover T3 Code threads after a Codex quota limit

[Enable T3 recovery](./t3-recovery.md) on each T3 host to continue stopped Astra and Claude threads with another eligible subscription. For Codex, the pool must confirm the same native session hit its limit. For Claude, it must confirm the session's profile is out of quota. Recovery is off by default.

### Anthropic HTTP access

Claude accounts run locally. The HTTP listener ignores Claude subscription files. See [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

Messages and token counting return a local 403 by default. To enable them, explicitly set TELEPROXY_ANTHROPIC_API_KEY to a dedicated Anthropic Console API key on the primary. Requests use the key owner’s API budget. Only share the local client token with authorized users. Teleproxy ignores ambient Anthropic credentials and never retries a refused Anthropic request with a different account.

### Routing and quota

- Codex uses Responses over HTTP or WebSocket and the model catalog. For Chat Completions, set `TELEPROXY_PULLFROG_MODEL` to resolve the optional `pullfrog` alias. An effort suffix such as `(high)` sets the Responses reasoning effort. On the `pullfrog` alias, the suffix wins over a client override. Chat usage includes cached input and reasoning token counts when reported by the provider. Set `stream_options.include_usage` to receive usage on a stream. Streaming and non-streaming requests accept text messages, function tools and tool results. The proxy rejects unsupported options and non-text content.
- Set `TELEPROXY_CODEX_CATALOG_VERSION` to the installed Codex CLI version to serve an OpenAI model list to clients that omit `client_version`. Codex clients that pass their own version receive the native catalog.
- During a migration, `TELEPROXY_CLIENT_TOKEN_HASHES` accepts a comma-separated list of lowercase SHA-256 digests of high-entropy client tokens in addition to the required client token. Each token grants the same inference access. Restart after removing a digest to revoke it. Keep management on the private socket.
- New requests prefer the earliest active reset with capacity. A shared prompt cache key or session ID keeps requests on the same eligible account for one hour after the last selection. The in-memory map holds up to 4,096 hashes. It stores no prompts. The router is also available as `@everyplace/teleproxy/routing`.
- Teleproxy keeps the low-quota tail of an account (`TELEPROXY_INTERACTIVE_RESERVE`, 2% by default) for automated callers. A caller is automated when it says so with [whoacted](https://github.com/words-with-agents/whoacted): set `WHOACTED_ACTOR="kind=service; origin=<name>"` in the environment of an automated Claude launch, or send the `Whoacted-Actor: kind=service; origin=<name>` header to Codex. Codex also treats `originator: codex_exec` as automated, and Claude treats `CI` as automated. Everything else is interactive, and a value that is not valid is ignored. The claim is not verified and it is never forwarded upstream. An interactive `--resume` of a Claude session whose account is down to the reserve moves to an account with room, like a handoff after a limit.
- A rate limit puts the account on cooldown. Only an explicit HTTP 429 before streaming can select another eligible account. Continuations, ambiguous failures and WebSocket frames are never replayed.
- Native Responses relays Codex turn state over HTTP and WebSocket. Explicit continuation state requires a known, eligible account owner; if ownership is unknown (for example after a restart) or the account is unavailable, the proxy returns 503 instead of switching subscriptions. While a WebSocket session binding is cached, reconnects and HTTP fallback with that session ID stay on the bound account even without explicit turn state.
- Codex usage is checked at startup and every 15 minutes by default. Run `everyplace teleproxy share --watch` with the same pool directory on the paired primary to update Everyplace. To enable reviewed Codex resets, set `TELEPROXY_ALLOW_RESETS=1` on the service and pass `--allow-resets` to the sharing command. The existing credit preview, confirmation, recheck and pending marker still apply. The proxy cannot change provider reset dates.
- Weekly messages are off by default. Set `TELEPROXY_CODEX_WARM_MODEL` for Codex or `TELEPROXY_CLAUDE_WARM_MODEL=haiku` for Claude Code. The latter also enables plan checks. Claude skips the message when extra usage is enabled or unknown, the session window shows usage, or the Claude account was recently selected or rate limited. Set `TELEPROXY_WARM_HOURS_UTC=8,12,16` to restrict sends to those hours. A fresh unused weekly allowance and available session quota permit one small `hey` request. It uses real quota. The pool saves the attempt before sending, skips active accounts and waits a week when no renewal time exists.

## Run with an upstream

```sh
export TELEPROXY_CLIENT_TOKEN="$(openssl rand -hex 32)"
export TELEPROXY_UPSTREAM_URL=https://api.example.com
export TELEPROXY_UPSTREAM_KEY=...      # from your own secret store, never the synced library
node dist/src/cli.js
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEPROXY_ACTIONS_PUBLIC_KEY` | disabled | Base64 of the dedicated Ed25519 public key in SPKI PEM format. |
| `TELEPROXY_ACTIONS_MACHINE_ID` | disabled | Primary machine ID that job tokens must address. Set both Actions variables together. |
| `TELEPROXY_CLIENT_TOKEN` | required outside Actions | Token clients send as `Authorization: Bearer` or `x-api-key`. At least 32 characters. |
| `TELEPROXY_UPSTREAM_URL` | required | Where the pilot sends requests, not the client base URL. The pilot appends `/v1/...` to this URL, so omit a trailing `/v1`. Use HTTPS, or HTTP on a loopback host, with no credentials, query or fragment. |
| `TELEPROXY_UPSTREAM_KEY` | required | Credential sent upstream. Must differ from the client token. |
| `TELEPROXY_UPSTREAM_AUTH` | `bearer` | `bearer` or `x-api-key`. |
| `TELEPROXY_ROUTE` | `native` | `native`, `messages-via-responses` or `responses-via-messages`. |
| `TELEPROXY_HOST` | `127.0.0.1` | `127.0.0.1` or `::1` only. |
| `TELEPROXY_PORT` | `8318` | Next to CLIProxyAPI's 8317. `0` picks a free port. |
| `TELEPROXY_MAX_TOKENS` | `4096` | `max_tokens` for Responses requests routed to Messages without one. |
| `TELEPROXY_TIMEOUT_MS` | `120000` | Time allowed for upstream response headers. Streams can run longer. |

For [GitHub Actions](../../docs/reference.md#github-actions-access-to-teleproxy), run a separate listener on a different port with both Actions variables. Leave the client token, token hashes and pool directory unset. This listener accepts short-lived job tokens only for model lists and Chat Completions. Its request logs include the repository and run IDs.

For other clients, use the client token as the API key and choose the base URL for your SDK.

- **OpenAI-compatible SDKs:** `http://127.0.0.1:8318/v1`. The SDK appends paths such as `/responses`.
- **Anthropic SDKs:** `http://127.0.0.1:8318`. The SDK includes `/v1` in paths such as `/v1/messages`.

The pilot accepts:

- `GET /v1/models`, forwarding `limit`, `after_id`, `before_id` and `client_version`.
- `POST /v1/messages`, forwarding `beta`.
- `POST /v1/responses`.
- `POST /v1/messages/count_tokens`, forwarding `beta` to an upstream that supports token counting.
- `POST /v1/chat/completions`, including native SSE and its `[DONE]` marker.

The last two routes always use the native upstream format. Keep clients on their existing provider until they pass a live test.

When the native Codex pool translates Chat Completions to Responses, it accepts `temperature` and `top_p` for client compatibility but ignores them. Codex uses its default sampling for both streaming and non-streaming Chat requests. Chat requests passed through to other upstreams keep these fields unchanged.

Any other path returns 404 and never reaches the upstream. Other query parameters are dropped.

### Move Codex clients while keeping an existing Messages service

Point `TELEPROXY_UPSTREAM_URL` at a local native pool or its SSH tunnel and supply its client token as `TELEPROXY_UPSTREAM_KEY`. To keep serving existing Messages clients on the same listener, set both variables below in native upstream mode.

```sh
TELEPROXY_MESSAGES_PORT=18317
TELEPROXY_MESSAGES_KEY_FILE=/absolute/path/to/messages-token
```

Only `/v1/messages` and `/v1/messages/count_tokens` go to this loopback port. Its bearer token file must be owner-only and contain at least 32 characters. Models, Responses and Chat Completions use the primary. Responses and Chat Completions forward Codex session, conversation, beta and turn headers, including during WebSocket handshakes. Remove both settings when the last Messages client has migrated.

### Use another computer when the primary tunnel goes down

Run a [native Codex pool](#run-a-native-codex-pool) on the standby computer with its own sign-in and client token. Verify that it works independently. A proxy that tunnels back to the primary will fail in the same outage. Keep the standby on loopback and give each client a second SSH tunnel, as follows.

```sh
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=2 -L 127.0.0.1:28318:127.0.0.1:18318 USER@STANDBY
```

Supervise this tunnel separately from the primary. On the standby itself, use its pool port directly. Store only the standby client token in an owner-only file (mode 0600) on each trusted client. Add both settings to the client's Teleproxy environment and restart Teleproxy.

```sh
TELEPROXY_CODEX_FALLBACK_PORT=28318
TELEPROXY_CODEX_FALLBACK_KEY_FILE=/absolute/path/to/standby-token
```

In native upstream mode, Teleproxy checks the local primary tunnel with a credential-free `HEAD /v1/models` (under any configured URL prefix) before model listings, Responses requests and WebSocket handshakes without known turn state. This costs one round trip. Any HTTP response keeps the primary selected, including an authentication error or rate limit. A connection failure or a stall of two seconds (half the configured timeout if shorter) selects the standby. The next request without known turn state checks the primary again. Requests with recently observed Codex turn state go directly to the upstream that issued it and fail if that upstream is unavailable.

Teleproxy sends each prompt once. An open WebSocket stays on the upstream it connected to: new turns on that socket do not trigger probes. If the tunnel stalls without closing the socket, the client must detect the stall and reconnect. A new session may be needed after switching accounts. Failover leaves Messages and Chat Completions on their configured upstreams. Remove both settings and restart to disable failover.

### Responses over WebSocket

Connect a local agent to `ws://127.0.0.1:8318/v1/responses` with the same client token as HTTP. The pilot opens one [Responses WebSocket](https://developers.openai.com/api/docs/guides/websocket-mode) per client, using TLS for an HTTPS upstream. Both `native` and `messages-via-responses` support this. With `responses-via-messages`, the upgrade returns 501. Use HTTP for that translation.

The pilot forwards frames unchanged, so `response.create`, `previous_response_id`, error events and close frames stay on the same connection. Closing the client disconnects its upstream. The pilot never reconnects, replays a turn or retries over HTTP. It negotiates no extensions or subprotocols.

`TELEPROXY_TIMEOUT_MS` applies to the handshake only. An upstream refusal returns the HTTP error status with an empty body. Redirects and invalid handshakes return 502. An `upgrade` log entry records the handshake result. A 101 means the socket opened, and says nothing about whether a turn completed or a tool ran.

### What the pilot forwards over HTTP

- Only the configured upstream credential. The client's `Authorization`, `x-api-key` and cookies stay local. Native routes forward `accept`, `content-type`, `anthropic-version` and `anthropic-beta`. Native `/v1/responses` also forwards `x-codex-turn-state` in both directions. With a subscription pool, requests to the Codex endpoints also keep Codex's session, `x-codex-*` and client headers, and its `User-Agent`. Responses return `x-reasoning-included`.
- Responses keep the upstream status and body. Server-sent event streams pass through byte for byte. The other response headers allowed through are `content-type`, `cache-control`, `retry-after`, `request-id` and `x-request-id`.
- Requests without a valid token, with an `Origin` header or with a `Host` other than loopback are rejected before the body is read.
- An upstream redirect becomes a 502 and is not followed. An unreachable upstream returns a 502 and a slow one a 504, in the client's error format.

With `TELEPROXY_ROUTE` set, the matching path is translated in both directions, streaming included. The other path stays native. Messages translated to Responses requests use `store: false`; native Responses requests keep the client's setting. A request using a feature the other API cannot express, such as `stop_sequences` sent to Responses, returns 400 naming the field and is not forwarded. A translated stream cut off upstream ends with an error event in the client's format.

The pilot writes JSON lines to standard error. Each request logs its id, method, allowed path or `-`, route, status, duration, whether it completed and its client. The client is `actions:<repository id>` for a GitHub Actions job, the name Codex sends in its `originator` header, or `unknown`. A Responses or Chat Completions reply that reports usage also logs its input, cached input, output and reasoning token counts. Bodies, other headers, credentials and output are never logged. The same id is returned in `x-teleproxy-request-id`.

## Review request totals locally

To record daily totals, set `TELEPROXY_USAGE_DIR` to the `usage` directory under the Everyplace data directory before starting the pilot. For a new installation with default paths, use `export TELEPROXY_USAGE_DIR="$HOME/.local/share/everyplace/usage"`. If your installation overrides the data root, point the pilot at that root's `usage` directory instead. On Node.js 22.12, launch the pilot with `node --experimental-sqlite dist/src/cli.js` when recording is enabled. Unset the variable and restart to stop recording. Delete `teleproxy.db` and any `teleproxy.db-wal` and `teleproxy.db-shm` files there with the pilot and usage MCP server stopped to clear the history.

Start a trusted local MCP client with `everyplace mcp --teleproxy-usage`. Its read-only `get_teleproxy_usage` tool returns the last 30 UTC days by endpoint and route. The client can send the results to its model provider. Profile sharing excludes this database.

Each row holds request count, total request bytes before translation, elapsed milliseconds and the number of HTTP errors or interrupted transfers. Bytes include history and tool definitions. Model lists, token counting and WebSocket traffic are excluded. The `client_tokens` table of the same database adds the token counts of native Responses and Chat Completions replies by day, endpoint and client. A streamed Chat Completions reply reports usage only when the client asks for it with `stream_options.include_usage`. The `get_teleproxy_usage` tool does not return this table yet; read it with `sqlite3`. The pilot stores no prompt text or response content. Use the agent’s local history to check whether a tool ran.

When embedding the pilot, pass a synchronous callback as the third argument to `createTeleproxy` to receive the same measurements per request. A callback failure logs `usage_error` after the response closes.

### Analyze user instructions

With local totals enabled, set `TELEPROXY_PROMPT_PLUGINS` to an absolute path to a trusted analyzer module. Separate multiple paths with the system path delimiter. Unset the variable and restart to disable analysis. **Plugins run inside the pilot with its permissions and can read sensitive text.** Use only code you trust. A slow plugin can delay other requests.

Each module exports `analyzeTurns(turns)`. The pilot ignores trailing system and developer instructions when checking whether a request ends in user text. It passes user text from up to 32 entries ending at that user message, in order, as `{ thread: "request", role: "user", text }`. It skips bodies larger than 1 MiB, tool results, assistant and provider messages, and requests without final user text. Roles describe input from the client and do not establish authorship.

Return `{ signals: [{ turn, kind }], diagnostics: [{ turn, code }] }` or a promise of that object. Number turns from one. The pilot counts each category once for the final turn after the response finishes. Retries can count again. It accepts `request`, `idea`, `correction`, `constraint`, `condition`, `permission`, `order`, `verification`, `reference`, `turn.reference`, `turn.revision` and `turn.permission`. A thrown error or rejected promise logs only `prompt_analysis_error`.

Pass `{ "promptSignals": true }` to `get_teleproxy_usage` to read daily counts for the last 30 UTC days. The pilot persists only dates, categories and counts for this analysis. A permission cue can be a question. Never use these counts to authorize an action.

## Roll back

Send `SIGTERM` or press Ctrl-C. The pilot stops accepting connections immediately, gives open streams two seconds, then closes them and frees the port. Point clients back at their previous base URL, or restart with `TELEPROXY_ROUTE=native`. The pilot changes no client or Everyplace settings, so stopping it reverts everything.

## Run as a service on a second computer

This setup lets a second Linux computer use a CLIProxyAPI server that runs on another computer and listens on loopback only. An SSH tunnel brings that server to `127.0.0.1:18317`, and the pilot runs in front of it on `127.0.0.1:8318`. Both run as systemd user units from [`systemd/`](systemd/).

On the computer that runs CLIProxyAPI itself, skip the tunnel: set `TELEPROXY_UPSTREAM_URL=http://127.0.0.1:8317`, copy only the teleproxy unit, and delete its `Wants=` and `After=` lines.

1. Build the archive with `pnpm archive` and transfer it to the second computer. Use Node.js 24 for the service examples, which enable SQLite usage recording. Install the archive into a directory named after the commit (replace `YOUR_COMMIT` and the archive path). Leave `current` unchanged until step 3:

   ```sh
   dir="$HOME/.local/share/everyplace/teleproxy/YOUR_COMMIT"
   mkdir -p "$dir" && cd "$dir" && tar xzf /path/to/teleproxy-pilot-offline.tgz
   cp teleproxy-pilot/whoacted-*.tgz whoacted.tgz
   echo '{"private":true,"type":"module","overrides":{"whoacted":"file:./whoacted.tgz"}}' > package.json
   npm install --offline --ignore-scripts --no-audit --no-fund \
     ./teleproxy-pilot/jose-*.tgz ./teleproxy-pilot/ai-protocols-0.0.0.tgz \
     ./teleproxy-pilot/everyplace-ai-recovery-0.0.0.tgz ./teleproxy-pilot/everyplace-teleproxy-0.0.0.tgz
   ```

   Keep the `./` in front of the tarball paths. Without it, npm reads `teleproxy-pilot/...` as a GitHub repository. Teleproxy depends on `whoacted` by a URL, so the `overrides` line points npm at the copy in the archive. Without it the install fails with `ENOTCACHED`.

2. Before starting the service, provision the CLIProxyAPI **inference key** on this computer. The SSH tunnel forwards the API port, not this file. For example, transfer a file containing only the key over a trusted channel, then install it privately:

   ```sh
   mkdir -p "$HOME/.config/cliproxy" "$HOME/.config/everyplace"
   install -m 600 /path/to/private-key-file "$HOME/.config/cliproxy/api-key"
   ```

   Replace the source path with your private copy and remove any temporary copy afterward. Do not use the CLIProxyAPI management key. Create `~/.config/everyplace/teleproxy.env` with mode 600. Use plain `NAME=value` assignments and quote values containing spaces:

   ```sh
   TELEPROXY_CLIENT_TOKEN=<output of openssl rand -hex 32>
   TELEPROXY_UPSTREAM_URL=http://127.0.0.1:18317
   TELEPROXY_UPSTREAM_KEY_FILE=/home/<user>/.config/cliproxy/api-key
   TELEPROXY_USAGE_DIR=/home/<user>/.local/share/everyplace/usage
   ```

   The unit reads the upstream key from `TELEPROXY_UPSTREAM_KEY_FILE` when it starts, so the env file holds no copy of it. With Everyplace profiles, use the profile's `data/usage` directory for `TELEPROXY_USAGE_DIR`.

3. Install the units from the archive, including on upgrades. The current templates use the installed `teleproxy-pilot` command so they work across package renames.

   ```sh
   mkdir -p "$HOME/.config/systemd/user"
   units="$dir/teleproxy-pilot/systemd"
   cp "$units/everyplace-teleproxy.service" "$HOME/.config/systemd/user/"
   ```

   If using the tunnel, also copy `"$units/everyplace-cliproxy-tunnel.service"` into `~/.config/systemd/user/` and replace `USER@HOST` in the installed copy with the SSH login of the CLIProxyAPI computer. Make sure `node` on the user manager's `PATH` is Node.js 24, or replace `exec node` in the installed teleproxy unit with `exec` followed by the absolute path to your Node.js 24 executable. A Node installed through shell startup files alone is not necessarily visible to systemd. Then reload the units, switch `current` to the staged release, and restart Teleproxy (omit the tunnel unit for a direct connection):

   ```sh
   systemctl --user daemon-reload &&
     systemctl --user enable everyplace-cliproxy-tunnel.service everyplace-teleproxy.service &&
     ln -sfn "$dir" "$HOME/.local/share/everyplace/teleproxy/current" &&
     systemctl --user restart everyplace-teleproxy.service
   ```

   The SSH login must work with a key and no prompt. Run `loginctl enable-linger` once so the units keep running after you log out.

4. After the new service has started, verify the pilot with the **client token**, not the upstream key:

   ```sh
   TOKEN=$(sed -n 's/^TELEPROXY_CLIENT_TOKEN=//p' "$HOME/.config/everyplace/teleproxy.env")
   curl --fail-with-body -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8318/v1/models
   unset TOKEN
   ```

5. Before making the switch permanent, save copies of both client files below and apply these settings provisionally with the same client token:

   - **Claude Code:** in `~/.claude/settings.json`, set `env.ANTHROPIC_BASE_URL` to `http://127.0.0.1:8318` and `env.ANTHROPIC_AUTH_TOKEN` to the client token. Remove any `ANTHROPIC_CUSTOM_HEADERS` meant for the old endpoint.
   - **Codex:** in `~/.codex/config.toml`, select your custom provider via `model_provider` and set these keys in its `[model_providers.<id>]` table (`<id>` is your provider ID). Remove any `http_headers` meant for the old endpoint. If that table already has `env_key`, remove it when using `experimental_bearer_token`: Codex checks `env_key` first and either uses that variable's value or fails if it is unset.

     ```toml
     base_url = "http://127.0.0.1:8318/v1"
     experimental_bearer_token = "YOUR_CLIENT_TOKEN"
     wire_api = "responses"
     supports_websockets = true
     model_catalog_url = "http://127.0.0.1:8318/v1/models"
     ```

   Start a fresh session in each client and run one turn. Check the pilot log for the matching requests. If either test fails, restore the saved settings; otherwise keep the new settings.

   A successful Codex turn does not prove that the catalog loaded. In Codex 0.177.4, automatic gateway discovery requires HTTPS; set the provider-level `model_catalog_url` explicitly for this loopback HTTP setup. To verify discovery, look for a successful `/v1/models` request from the fresh Codex session in the pilot log, then use `/model` to look for a model offered by your upstream but not bundled with Codex. The earlier `curl` check alone only verifies API reachability.

`journalctl --user -u everyplace-teleproxy` shows one line per request.

To roll back on Linux, restore the saved `settings.json` and `config.toml`, then stop and disable the pilot:

```sh
systemctl --user disable --now everyplace-teleproxy.service
```

If you also installed the SSH tunnel unit, stop and disable it separately:

```sh
systemctl --user disable --now everyplace-cliproxy-tunnel.service
```

For catalogs larger than 1 MiB, use Codex 0.177.4 with the explicit URL above. Codex 0.165 still capped responses from explicit catalog URLs at 1 MiB; 0.166 removed the limit for that path.

### On macOS

Follow steps 1 and 2, using `/Users/<user>` in the env file. Replace step 3 with the commands below, then follow steps 4 and 5. The launchd agent comes in the offline archive. It reads the same env file and upstream key file, finds `node` in `~/.local/bin`, `/opt/homebrew/bin` or `/usr/local/bin`, and logs to `~/Library/Logs/everyplace-teleproxy.log`. It does not open a tunnel, so keep the SSH tunnel to CLIProxyAPI running on the port in `TELEPROXY_UPSTREAM_URL`. If CLIProxyAPI runs on this Mac, point the pilot at `http://127.0.0.1:8317` instead.

```sh
(
  set -e
  domain="gui/$(id -u)"
  agent="$domain/dev.everyplace.teleproxy"
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  if launchctl print "$agent" >/dev/null 2>&1; then
    launchctl bootout "$agent"
  fi
  ln -sfn "$dir" "$HOME/.local/share/everyplace/teleproxy/current"
  cp "$dir/teleproxy-pilot/launchd/dev.everyplace.teleproxy.plist" "$HOME/Library/LaunchAgents/"
  launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/dev.everyplace.teleproxy.plist"
)
```

To roll back, restore the client files, then unload the agent and remove its installed plist so it does not load at the next login:

```sh
launchctl bootout "gui/$(id -u)/dev.everyplace.teleproxy"
rm "$HOME/Library/LaunchAgents/dev.everyplace.teleproxy.plist"
```

## Test

```sh
pnpm lint
pnpm test
```

The smoke test is synthetic. It starts a mock upstream and several pilot processes on loopback with random throwaway tokens. It covers native Responses WebSocket turns, cancellation, early disconnects, both formats as JSON and streams, both routing directions, rejected requests, header and credential isolation, upstream errors, redirects, timeouts, an unreachable upstream, log contents and a rollback with an open stream.

### Offline archive

To run the same test on another computer without network access:

```sh
pnpm archive                       # writes teleproxy-pilot-offline.tgz
scp teleproxy-pilot-offline.tgz host:/tmp/
ssh host 'cd /tmp && tar xzf teleproxy-pilot-offline.tgz && sh teleproxy-pilot/run-smoke.sh'
```

The archive contains tarballs for Teleproxy, `ai-protocols`, `ai-recovery`, `jose` and `whoacted`, plus `run-smoke.sh` and the systemd and launchd service templates. The smoke script installs the tarballs offline into a temporary directory with its own npm cache, runs the tests and deletes the directory. The host needs Node.js 22.12 or newer and npm.
