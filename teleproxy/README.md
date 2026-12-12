# Teleproxy pilot

A loopback proxy in TypeScript, for testing a replacement for the CLIProxyAPI server behind **Library → Teleproxy**. It accepts Anthropic Messages and OpenAI Responses requests from local agents and forwards them to a single upstream with one credential. It can also route Messages clients to a Responses upstream, or Responses clients to a Messages upstream, using [ai-protocols](https://github.com/onmax/ai-protocols).

This pilot does not replace the Loadout sign-in flow, the OAuth panel or the account files. It reads its settings from its own environment and writes nothing to disk.

## Install ai-protocols locally

Building from source requires Node.js 22.13 or newer for `pnpm@11.18.0`. The offline smoke runner does not use pnpm.

ai-protocols has no npm release yet, so the pilot declares it as a peer dependency. Pack it from an ai-protocols checkout (PR #2, `b82aef2` or later) into `vendor/`, then install. Create the directory first.

```sh
mkdir -p /path/to/loadout/teleproxy/vendor
cd /path/to/ai-protocols
pnpm install --frozen-lockfile && pnpm build
npm pack --ignore-scripts --pack-destination /path/to/loadout/teleproxy/vendor

cd /path/to/loadout/teleproxy
pnpm install
pnpm build
```

`vendor/` is ignored by Git. When the tarball changes, run `pnpm install` again so the lockfile picks up its new hash.

## Run

```sh
export TELEPROXY_CLIENT_TOKEN="$(openssl rand -hex 32)"
export TELEPROXY_UPSTREAM_URL=https://api.example.com
export TELEPROXY_UPSTREAM_KEY=...      # from your own secret store, never the synced library
node dist/src/cli.js
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TELEPROXY_CLIENT_TOKEN` | required | Token clients send as `Authorization: Bearer` or `x-api-key`. At least 32 characters. |
| `TELEPROXY_UPSTREAM_URL` | required | Where the pilot sends requests, not the client base URL. The pilot appends `/v1/...` to this URL, so omit a trailing `/v1`. Use HTTPS, or HTTP on a loopback host, with no credentials, query or fragment. |
| `TELEPROXY_UPSTREAM_KEY` | required | Credential sent upstream. Must differ from the client token. |
| `TELEPROXY_UPSTREAM_AUTH` | `bearer` | `bearer` or `x-api-key`. |
| `TELEPROXY_ROUTE` | `native` | `native`, `messages-via-responses` or `responses-via-messages`. |
| `TELEPROXY_HOST` | `127.0.0.1` | `127.0.0.1` or `::1` only. |
| `TELEPROXY_PORT` | `8318` | Next to CLIProxyAPI's 8317. `0` picks a free port. |
| `TELEPROXY_MAX_TOKENS` | `4096` | `max_tokens` for Responses requests routed to Messages without one. |
| `TELEPROXY_TIMEOUT_MS` | `120000` | Time allowed for upstream response headers. Streams can run longer. |

Use the client token as the API key and choose the base URL for your SDK:

- **OpenAI-compatible SDKs:** `http://127.0.0.1:8318/v1`. The SDK appends paths such as `/responses`.
- **Anthropic SDKs:** `http://127.0.0.1:8318`. The SDK includes `/v1` in paths such as `/v1/messages`.

The pilot accepts:

- `GET /v1/models`, forwarding `limit`, `after_id` and `before_id`.
- `POST /v1/messages`, forwarding `beta`.
- `POST /v1/responses`.
- `POST /v1/messages/count_tokens`, forwarding `beta` to an upstream that supports token counting.
- `POST /v1/chat/completions`, including native SSE and its `[DONE]` marker.

The last two routes always use the native upstream format. Responses over WebSocket requires a separate transport and is unavailable here. Keep clients on their existing provider until they pass a live test.

Any other path returns 404 and never reaches the upstream. Other query parameters are dropped.

### What the pilot forwards

- Only the configured upstream credential. The client's `Authorization`, `x-api-key`, cookies and any other headers stay local. It forwards `accept`, `content-type`, `anthropic-version` and `anthropic-beta` on native routes.
- Responses keep the upstream status and body. Server-sent event streams pass through byte for byte. Only `content-type`, `cache-control`, `retry-after`, `request-id` and `x-request-id` come back.
- Requests without a valid token, with an `Origin` header or with a `Host` other than loopback are rejected before the body is read.
- An upstream redirect becomes a 502 and is not followed. An unreachable upstream returns a 502 and a slow one a 504, in the client's error format.

With `TELEPROXY_ROUTE` set, the matching path is translated in both directions, streaming included. The other path stays native. A request using a feature the other API cannot express, such as `stop_sequences` sent to Responses, returns 400 naming the field and is not forwarded. A stream cut off upstream ends with an error event in the client's format.

The pilot writes JSON lines to standard error. Each request logs its id, method, allowed path or `-`, route, status, duration and whether it completed. Bodies, headers, tokens and output are never logged. The same id is returned in `x-teleproxy-request-id`.

## Roll back

Send `SIGTERM` or press Ctrl-C. The pilot stops accepting connections immediately, gives open streams two seconds, then closes them and frees the port. Point clients back at their previous base URL, or restart with `TELEPROXY_ROUTE=native`. The pilot changes no client or Loadout settings, so stopping it reverts everything.

## Test

```sh
pnpm lint
pnpm test
```

The smoke test is synthetic. It starts a mock upstream and several pilot processes on loopback with random throwaway tokens. It covers both formats as JSON and streams, both routing directions, rejected requests, header and credential isolation, upstream errors, redirects, timeouts, an unreachable upstream, log contents and a rollback with an open stream.

### Offline archive

To run the same test on another computer without network access:

```sh
pnpm archive                       # writes teleproxy-pilot-offline.tgz
scp teleproxy-pilot-offline.tgz host:/tmp/
ssh host 'cd /tmp && tar xzf teleproxy-pilot-offline.tgz && sh teleproxy-pilot/run-smoke.sh'
```

The archive contains the two package tarballs and `run-smoke.sh`. The script installs them offline into a temporary directory with its own npm cache, runs the test and deletes the directory. The host needs Node.js 22.12 or newer and npm.
