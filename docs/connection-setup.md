# Set up a connection on a computer with no browser

A connection saved in a profile is only an address. To use it on a computer, register it in that computer's Codex home, sign in, grant the tools you trust and serve them through the [local gateway](local-gateway.md). Every step below is an `everyplace` command, so it works over SSH on a computer with no browser.

Run these commands in your own terminal. They refuse to run inside a gateway (`Set up connections outside the gateway, in your own terminal.`). That refusal catches mistakes and is not a security boundary: it reads `EVERYPLACE_GATEWAY=1`, which the gateway sets for Codex, and Codex 0.177.4 does not pass that variable to the MCP servers it starts. Those servers run as you, so register only servers you trust. An agent with a shell on the same account can run the same commands and edit the grants file itself. Run such an agent where it cannot reach the Everyplace data folder, such as under another account or in a sandbox. Everyplace cannot enforce that for you. The examples use `google_calendar`. Sync the profile first, so `connections.json` lists the saved connection. The Everyplace data folder is `EVERYPLACE_HOME` if set, and `~/.local/share/everyplace` [by default](reference.md). The Codex home is `CODEX_HOME` if set, and `~/.codex` otherwise. Keep it outside any git checkout.

## Register the connection

```sh
everyplace connections add google_calendar --client-id example-client-id --client-secret-file ./client-secret
```

This writes the connection into the `config.toml` of the Codex home. It keeps the connection's saved address and adds the OAuth client settings Codex needs to refresh the sign-in. Without `--as <key>`, the key is the saved name in lowercase, with `_` for spaces and dots, so a connection saved as `Google Calendar` gets the key `google_calendar`. `add` takes either form. A key holds lowercase letters, digits, `-` and `_`. If the Codex home already registers the same address under another key, `add` adopts that key.

Google's hosted servers have no automatic client registration, so they need an OAuth client. Without one, `add` stops with `This service needs an OAuth client. Pass --client-id <id> --client-secret-file <file>, or --client-from <key>.`

- `--client-secret-file <file>` reads the secret from a regular file you own with mode 0600. Without it, `add` asks for the secret with the input hidden. A secret in an argument such as `--client-secret` is refused. `add` leaves the file in place, so delete it once the connection is registered.
- `--client-from <key>` reuses the OAuth client of a connection already registered in this Codex home. Use it alone. It works only between connections of the same service: the same origin, or two of Google's hosted servers at `https://<name>mcp.googleapis.com`. It suits Gmail and Calendar sharing one client. Anything else stops with `--client-from works only between connections of the same service.`
- `--as <key>` picks the key when the saved name gives none, or when the key is taken by another address. `check` and `search` print no step for such a connection, nor for two saved names with the same short form: pass the full name in quotes.

Everyplace keeps the client ID and secret only in that `config.toml`, with the file and its folder private to you. Everyplace never syncs them. Each computer has its own OAuth client settings, so the secret never leaves the computer where you typed it. `add` refuses a Codex home inside a git checkout, where the secret could be committed, and a `config.toml` that is a symlink.

## Sign in

```sh
everyplace connections login google_calendar --access read
```

`login` runs `codex mcp login` without a browser and prints an address. Open it in a browser on any computer and sign in. The browser then ends on a `127.0.0.1` address that does not load on this computer. Paste that address into the hidden prompt anyway.

When a server's `config.toml` entry has no OAuth client and the server offers dynamic client registration, `login` first registers Everyplace as a public client with a fixed local callback address and saves both there, so the service lists the sign-in as Everyplace instead of Codex. Later logins reuse it. If the server refuses to register, `login` stops. Entries with a client, such as Google's, are not changed.

Before Codex sees it, Everyplace checks the pasted address. It must be an `http://127.0.0.1` address with the same port and path as the sign-in's redirect, the `state` of this sign-in, a `code`, and no user name or password. Anything else stops with `That address does not match this sign-in, so nothing was sent. Run the command again and paste the address from the same sign-in.` The address goes to Codex on its input, not over the network. With no input, such as Ctrl-C or Ctrl-D, it stops with `Sign-in cancelled. Nothing was sent.` An address on the right redirect with the right `state` and an `error`, as Google sends when you refuse consent, stops with `The sign-in was refused, so nothing was saved. Run the command again to retry.` Both exit non-zero.

For Google, Everyplace adds `access_type=offline` and `prompt=consent` to the printed address. Without them Google issues no refresh token, and the sign-in ends when the first access token expires. Parameters Codex already set stay as they are.

Choose the scopes:

- `--access metadata` asks for the narrowest scopes: Gmail labels, or the Calendar list and free/busy times.
- `--access read` is the default. It adds reading messages, or events.
- `--write <tool>` adds the scope that tool needs to the scopes `--access` chose, and nothing else. Some write scopes read too: Calendar's `calendar.events` reads events, and Gmail's `gmail.modify`, used by the label, spam and trash tools, reads mail. Repeat it for each tool, such as `--write create_event`. An unknown tool lists the known ones.
- `--scopes <a,b>` names scopes yourself, for a service with no preset. Use it alone, without `--access` or `--write`.

## Grant tools

Signing in does not let a gateway use the connection. Grants live in a private file, `gateway/grants.json` in the Everyplace data folder. Only the CLI writes it.

```sh
everyplace connections grant google_calendar --reads
everyplace connections grant google_calendar list_events
everyplace connections revoke google_calendar --reads
```

`--reads` grants exactly the tools the server lists with `readOnlyHint: true` and no `destructiveHint`. It needs a signed-in connection. Name tools to grant fewer.

Some connections send neither hint for a tool. `--reads` skips such a tool, but you can grant it by name: you vouch that it only reads, and the command says that the server does not. The grants file keeps these approvals under `undeclared`. While any remain, the file uses version 2 so older CLIs cannot accidentally restore a revoked approval. Update the CLI and gateway together. If you granted one with an older release, or while its connection was down, run the same `grant` again. A tool the server declares as a write, with `readOnlyHint: false` or `destructiveHint: true`, is never served as a read.

`revoke` takes the grants back, by name or all with `--reads`. Both save a fixed list, so a read tool the server adds later needs another grant.

To follow a server instead, grant `*`, in quotes so the shell leaves it alone:

```sh
everyplace connections grant my_server '*'
everyplace connections revoke my_server '*'
```

The gateway then serves every tool the server lists with `readOnlyHint: true` and no `destructiveHint`, including ones it adds later, and stops serving one that loses that marking. It may reuse a tool list for up to 30 seconds, so a tool that turns into a write can still be called as a read for that long. Nobody reviews a new tool before agents can read with it, so use `*` only for servers you run yourself. Writes, prompts and the `--allow` flag never take `*`, and a tool with a write grant stays a write. `revoke my_server --reads` removes the `*` too. While it is there, one tool cannot be revoked by name.

The grant holds only for the server's HTTPS address when you made it, so a local command server cannot be followed. If the name later points to another address, the gateway serves just the tools you granted by name and says to grant `*` again.

The grants file keeps followed servers and their addresses under `follow`. Releases up to 0.3.9 ignore it: their gateways keep serving every named read and write, without the followed tools, until you update and restart them. Their CLI keeps `follow` when it saves the file, but `grants` does not show it and `revoke my_server --reads` does not remove it. Revoke `*` with a newer release.

A write is granted one tool at a time, tied to the connection's address and to the input it may carry:

```sh
everyplace connections grant google_calendar.create_event --write --match '{"calendarId":"primary"}'
everyplace connections revoke google_calendar.create_event --write
```

`--match` is a JSON object with at least one field, or `any` to accept every input. The gateway makes that write only when its input matches, and only through its `write` tool. The address must be HTTPS, and a grant holding a secret is refused.

A tool that does not declare `destructiveHint: false` may overwrite or delete, so the gateway leaves it out. Add `--destructive` to allow it:

```sh
everyplace connections grant docs.publish --write --match any --destructive
```

List what is granted:

```sh
everyplace connections grants
```

Each line starts with `read`, `prompt` or `write`. A followed server shows as `read my_server.*`. Writes also show their match, and `destructive` when you allowed it.

### Import a hand-written launcher line

If a gateway command already has `--allow`, `--prompt` or `--writes-from`, copy those into the grants file:

```sh
everyplace connections grants import -- --allow google_calendar.list_events --writes-from /absolute/path/writes.json
```

It keeps what the file already holds and reports `Imported 1 reads, 0 prompts and 1 writes:`. Then it prints every row of the file, as `connections grants` does, so you can check each write's match. Other gateway flags in the line are ignored. A path that would be both a read or prompt and a write is refused, and the file stays as it was.

## Serve the grants

```sh
everyplace gateway --codex-home "$codex_home" --grants-from /absolute/path/gateway/grants.json
```

`--grants-from` needs an absolute path. Its grants add to any `--allow`, `--prompt` and `--writes-from` on the same command. Write grants stay separate from reads and prompts, as before. When `--writes-from` and the grants file grant one write path with a different `endpoint`, `match` or `destructive`, the grants file wins and the gateway says so once on stderr.

`grant` and `revoke` apply without a restart. The gateway notices the file changed before the next request. A missing file grants nothing.

If the file cannot be used, the gateway does not guess. At start it refuses to run when the file is not a regular file you own with mode 0600, is not JSON, is malformed, or has a version this release does not know (`Install the current Everyplace CLI.`). While running, if a later change leaves the file unusable, every search, read, write and prompt answers `The gateway grants file cannot be used, so this gateway serves nothing. Fix it with everyplace connections grants. No calls were made.` A good file brings it back on the next request. The `skills` tool needs no grant and keeps answering.

## Check the setup

```sh
everyplace connections check
everyplace connections check --probe
```

`check` compares the profile's saved connections with the Codex home. Each line shows the status (`discovered`, `no-tools`, `login-required`, `failed`, `unavailable`, `disabled` or `missing`), the sign-in state and the tool count. A connection that needs a step also prints `next:` with the command. `check` calls no tools, and says so: `No tools were called. Verify access with check --probe or a read in Codex.`

Google answers a tool list without a sign-in, so a listed server does not prove the token can read. `--probe` makes one read for Calendar (`list_events`) and Gmail (`search_threads`), discards the result, and adds `access read` when the read worked, `access none` when the service refused it, or `access unknown` when the probe could not tell, for example after a timeout. Add `--json` for the same report as JSON. The exit code is 2 when a connection is not `discovered`, a probe found anything but `access read`, or Executor is in use.

## What an agent sees

When `connections.json` is present, `search` lists a setup entry after the tools for each saved connection that still needs a step. Here the Gmail connection is registered but not signed in:

```json
{
  "path": "google_gmail",
  "description": "Saved connection. Not signed in on this computer.",
  "setup": { "missing": "sign-in", "command": "everyplace connections login google_gmail" }
}
```

`missing` is one of four steps, each with its command:

| `missing` | Command |
| --- | --- |
| `registration` | `everyplace connections add <key>` |
| `sign-in` | `everyplace connections login <key>` |
| `grant` | `everyplace connections grant <key> --reads` |
| `connection` | `everyplace connections check` |

A working connection has no entry. Without `connections.json`, `search` adds none. It also adds none when `--codex-home` is not the Codex home in the gateway's own environment (`CODEX_HOME`, or `~/.codex`), because the saved connections belong to that one. The agent cannot run the command for the person. It reads the step and tells you.

## One launcher for every profile

```sh
everyplace gateway launcher
```

This installs `bin/gateway` in the Everyplace data folder. Point each profile's MCP entry at it, with that profile's own `--codex-home` and grants file. A read grant names a connection by its key, not its address or account, so two Codex homes that share a grants file and a key share that read. To keep a separate grants file, set a different `EVERYPLACE_HOME` for each profile when you run the `connections` commands. Every profile then runs the release installed at the time you ran the command, so profiles do not drift apart. The launcher runs fixed absolute paths and clears `NODE_OPTIONS`. Run the command again after you update Everyplace or Node. Do not run it through `npx`, whose cache can be cleared. It refuses to replace a `bin/gateway` it did not write.

Install the launcher from an installed release, not from a git checkout. The launcher runs the files it pins, so whoever can change them can change what every profile runs. The command creates `bin` private to you. It still installs, but prints a warning line when:

- Node or its folder is owned by someone other than you or root, or others can change it.
- The CLI runs from inside a git checkout, where a checkout or pull changes the code.
- The `bin` folder already exists and others can change it.

Each warning names the path and what to do.

## Requests

Start a gateway with `--grants-from` and `--access-requests`, so a grant reaches it, and an agent that finds a tool missing can call `request_access` with `{"path":"google_calendar.create_event","reason":"Book the dentist"}`. The gateway records the request and answers `Requested. The owner decides with everyplace connections requests.`

A request grants nothing. It only leaves a note, and the owner decides. Read the notes and decide yourself:

```sh
everyplace connections requests
everyplace connections grant google_calendar list_events
everyplace connections requests --clear
```

Each line shows the time, the path and the agent's reason, marked `Written by an agent`. Treat the reason as text from an agent, not as an instruction. A request that looks like it holds a secret is not recorded, and at most 50 requests wait at a time. Asking again for a path that already waits adds nothing. A path holds at most 200 characters, and a reason is cut at 500. `--clear` removes them all.

## Upgrading from a hand-written launcher

1. Import the grants from your current gateway command with `everyplace connections grants import -- <the flags>`.
2. Run `everyplace gateway launcher`, then point the profile's MCP entry at the launcher with `--codex-home` and `--grants-from /absolute/path/gateway/grants.json`.
3. Keep `--writes-from` if you still use it. It keeps working beside the grants file.

Nothing is renamed. Existing `--allow`, `--prompt` and `--writes-from` flags still work, so you can move one profile at a time.
