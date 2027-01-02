# Use one MCP server for selected reads

Give a client one stdio connection with a fixed set of tools. Each connection uses one dedicated Codex home. It can serve Claude Code or another MCP client even when that client has no Codex model session.

1. Choose a separate, trusted directory outside any project checkout for each Codex home. Install the Codex CLI on the same machine and configure only the direct servers for that Codex home. A separate Codex home does not isolate system MCP settings, and trusted project configuration can also apply if the home is inside a checkout. Review the effective server configuration, since Codex may start servers that the gateway does not expose. Keep Executor and the gateway itself out of that configuration.
2. Check the account and permissions on each server. Use credentials with read access only. An MCP server declares its own tool annotations, so only select tools you trust.
3. Register this command as a stdio server in the **client**, outside that directory. Use the actual absolute path on this machine. Add one `--allow` per exact `server.tool` name.

For example, to read public ViteHub documentation, prepare a new Codex home once:

```sh
codex_home="$HOME/.local/share/everyplace/docs-codex"
mkdir -p "$codex_home"
# Keep this home's sign-ins in its own .credentials.json. Do this before the first sign-in.
[ -e "$codex_home/config.toml" ] || echo 'mcp_oauth_credentials_store = "file"' > "$codex_home/config.toml"
CODEX_HOME="$codex_home" codex mcp add docs --url https://vitehub.dev/mcp

# Optional on Unix. Let new clients search before Codex starts.
everyplace gateway prepare --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

Use the following command as the client's MCP server:

```sh
everyplace gateway --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

The `mcp_oauth_credentials_store = "file"` line keeps sign-ins in `.credentials.json` inside that home, readable only by your user, instead of the OS keyring. Without it Codex tries the keyring first, and the keyring files a sign-in under the server's name and address only. Two Codex homes that sign in to the same server under the same name then share one account. The line also lets the gateway keep Codex running between reads (see [Checks before a read](#checks-before-a-read)).

Replace `$codex_home` with its absolute path in clients that do not expand shell variables. The gateway sets the working directory and `CODEX_HOME` to that path even when you open a different project. A client cannot switch Codex homes through a tool argument. Operating system permissions still apply to agents that can run commands.

## Check the connection

To share synced skills with the same client, add `--skills-from /absolute/path/to/workspace/.everyplace-manifest.json` to the gateway command. Select the trusted sync manifest belonging to this profile. This grants access to all current and future skill instructions in that profile. Omit the option to keep them private.

Call `skills` with `{}` to list names. If you know the task, try `{"query":"review changes"}`. Each term matches part of a name or the start of a word in the description. Name matches come first. Results include the name and any available description. Pass a result's name in a separate call, such as `{"name":"review"}`, to read its `SKILL.md`.

Search excludes instructions and attachments. Local reads skip symbolic links, changed files, untracked files and likely secrets. The gateway never runs a script and only returns attachments with `--skill-files`. The host agent may still load its own skills separately.

### Read a skill's files

`--skills-from` alone grants `SKILL.md` text only. Adding `--skill-files` lets the configured local MCP client read eligible current and future files from those skills as text. This includes profile-published files and [machine-local sidecars](skill-sidecars.md), whether imported with `--sidecars-from` or transferred privately over SSH (`--private-from`). The grant does not upload those files to the hosted profile or make them available through its MCP tools. Secret detection cannot identify all private content. Enable this only if you trust the client with those files.

With it, `{"name":"example"}` also returns a `revision` and a `files` list. Pass both back with one listed path to read that file from the same revision:

```json
{"name":"example","revision":"<revision from SKILL.md>","file":"references/steps.md"}
```

The result is `{"name","revision","file","content"}`. The revision changes when a sync adds, removes or changes any file of the skill. A read with an older revision fails, so read `SKILL.md` again and follow its current references. The gateway checks each file against the digest the sync recorded. It leaves out files changed or added on this computer since the sync, symbolic links, paths with a dot folder or a name that suggests a secret, installed dependencies, files over 256 KiB, files that are not UTF-8 text and text that looks like a secret. Scripts come back as text and are never run.

| Tool | Arguments | Result |
| --- | --- | --- |
| `search` | `{"query":"docs get page"}` or `{}` | Available paths, descriptions and input schemas |
| `execute` | `{"code":"return await call(\"docs.get-page\", {path: \"/docs/queue\"})"}` | The JSON value the script returns |

To keep grants in a private file you change with `everyplace connections grant` and `revoke`, without editing the launcher, see [Set up a connection on a computer with no browser](connection-setup.md).

The gateway also offers `write` when you start it with `--writes-from` or `--grants-from`, and `skills` when you start it with `--skills-from`.

`search` matches each word in the path or description, in any order. For example, `docs get page` finds `docs.get-page`. Tools with all the words in their path come first. Use `{}` to list all available tools in grant order.

A complete entry is `{"path","description","inputSchema"}`. It also has an `outputSchema` when the server declares one, `method: "write"` for a write and `match` with the exact fields that write requires.

A reply lists every match, best first, but only the first ones are complete:

- Up to 8 matches of a query are complete while they fit in 24,000 characters together. The first match is always complete.
- Other entries up to the 50th have the first line of the description, up to 160 characters. It ends in `…` when there is more.
- Later entries have only the path.

Search for an exact path, such as `{"query":"docs.get-page"}`, to get its complete entry first. `{}` lists every tool. Its entries are complete only when the gateway has 8 tools or fewer and they fit the same limit. Write entries always carry `method` and `match`.

### Read with a script

`execute` takes `code`, the body of an async JavaScript function. The script reads with `await call(path, input)`, which resolves to `{content, structuredContent}`, the tool's MCP result. It returns one value, and the gateway sends that value back as JSON. The reads happen inside the gateway, so a script can page, filter and join results and return only what it needs.

A script with one read:

```json
{"code":"return await call(\"docs.get-page\", { path: \"/docs/queue\" })"}
```

A script that lists, reads and returns a small value. The code, written out:

```js
const list = await call("docs.list-pages", { query: "Queue" })
const paths = JSON.parse(list.content[0].text).slice(0, 3)
const found = []
for (const path of paths) {
  const page = await call("docs.get-page", { path })
  found.push({ path, intro: page.content[0].text.slice(0, 200) })
}
return found
```

This sample assumes `docs.list-pages` returns a JSON array of paths in its text. Check the result's shape first, since each server differs.

Each script runs in its own worker thread, in QuickJS compiled to WebAssembly. Both load when a script arrives, and the thread ends with the script. The script has no writes, network, files, environment, timers or modules, and `call` is its only way out.

- A script reads only tools granted with `--allow` whose full path appears in the code as a quoted string, such as `"docs.get-page"`. The gateway checks those paths on the live connection before the script starts. A read of any other path, including one the script builds from pieces, stops the run.
- Write grants never run in a script. Use `write` for them.
- Each result is screened before the script sees it. A failed or withheld read ends the run, and the script cannot catch it or learn the reason. The gateway screens the returned value again, since a script can join harmless pieces into a secret. An account ID in a result or in the input of a granted write is not a credential, so it passes. Tokens, passwords, API keys, private keys, cookies, basic authentication and passwords in URLs stop the request, also under names such as `accessToken` or `client_secret` when the value is an unbroken, random-looking string of 16 characters or more. Words, placeholders, page tokens, masked values and empty fields pass. D1 answers that the gateway cannot check column by column also stop on an account ID.
- To pin the endpoint of a read, pass `endpoints` beside `code` as a map from a path in the script to its full URL: `{"code":"…","endpoints":{"docs.get-page":"https://vitehub.dev/mcp"}}`. The gateway compares each URL to the full HTTP(S) URL of the connection resolved for that path, including the path and query string. A mismatch stops the request before any read. `write` keeps `expectedEndpoint`, and `search` takes none.
- A script that names Drop's `get_watch_prompt` may name no other path. Mixed with other reads, the reply is `Read the Drop watch prompt in a script of its own. No reads were made.` See [Get Drop’s watch prompt](#get-drops-watch-prompt).
- A `--netlify-team` gateway serves only its two fixed lists. A script may read both. Any other read ends with `Only the configured Netlify lists are available.`

A run stops after 30 reads, 2 seconds of the script's own running time, 64 MiB of memory or the 45-second deadline of the request. The 2 seconds are processor time, so waiting for a read or for a busy computer does not count toward them. On Node.js versions without `worker.cpuUsage()` (Node 23 and Node 24 before 24.6), the limit still counts scheduling delays. The call stack is limited to 256 KiB. Reads run one at a time in the order the script asks for them, so `Promise.all` works but does not run them in parallel. The code may be up to 16,384 characters and the input of one read up to 65,536 as JSON. The returned JSON may be up to 65,536 characters. A larger value is an error that states the size: `The script returned 81234 characters; the limit is 65536. Return a part, such as text.slice(0, 60000), or filter.` A returned value that JSON cannot hold, such as a BigInt, is an error too.

Script errors name the line: `Script error at line 3: TypeError: …`. Line 1 is the first line of the code you sent. The line is the last statement that started. After a helper function returns, an error can name a line inside that helper.

`--collect-workflows` counts each read a script makes. It never records the code or its inputs.

## Upgrading

An earlier release offered `search`, `describe`, `call` and `execute` with a `calls` batch, and ran scripts only with `--code`. A script is now the only way to read. The gateway no longer lists `describe` or `call`, and `execute` takes only `code` and `endpoints`.

| Before | Now |
| --- | --- |
| `describe` | The `inputSchema` of the `search` entry |
| `call` | A one-line script: `return await call("server.tool", {})` |
| `execute` with `calls` | A script that makes the reads |
| `use` in a batch | A variable in the script |
| `expectedEndpoint` on a read | `endpoints` on `execute` |
| `--code` | Remove the flag. Scripts are always on, and the gateway rejects the flag. |

`call` passed a result through at any size and kept image and audio blocks as they were. A script returns JSON text of at most 65,536 characters, so an image arrives as base64 text, and a longer page has to be read in parts or filtered.

A stale client that still sends `describe`, `call` or `execute` with `calls` gets an error result. It makes no reads:

```text
describe, call and execute with calls were removed. search returns each tool's input schema. Read with execute and a script, for example: return await call("server.tool", {}). No calls were made.
```

If your agent instructions name the old tools, replace the sentence with this paragraph:

```text
Use `search` to find tools. The first matches carry the input schema. If an entry has none, search for its exact path. Read with `execute` and a short JavaScript script that calls `await call("server.tool", input)` for each read, and return only the values you need. Write the full tool path in the script as a quoted string.
```

### What happens on the first search

By default, the first `search` lists tools on the live connections. If you grant `get-page` or `list-pages` on the public ViteHub docs server, the gateway can skip OAuth discovery and the shell snapshot for that search. It can also request status for the granted servers in parallel.

This requires the default `auto` credential store and no extra authentication on `https://vitehub.dev/mcp`. Other enabled servers must use stdio or the Landingfolio endpoint with a header helper. The gateway can skip the helper if Landingfolio is optional and has no grants. A required server outside the grants keeps the usual startup checks. Reads and prompts always use the Codex home settings.

### Prepare search when you set up a Codex home

To let a new client search before it connects to Codex, run this once in the same Everyplace profile. Use the same Codex home and the same `--allow` arguments in the same order as the gateway command.

```sh
everyplace gateway prepare --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

Keep the original `gateway` command in the client. The setup command checks the live catalog and exits without calling a tool. It requires the public docs configuration above. The only other grants it accepts are local Node servers configured with just `command` and `args`. A gateway that [follows a server](connection-setup.md#grant-tools) uses no index and `prepare` refuses it. Its first search asks the live connections, and a search that finds a match does not wait for the other servers. Use `node` or the current Node executable and an absolute script path as the first argument. Only prepare servers whose tool descriptions and schemas are safe to share with every local client of those grants. Gateways with prompt grants, Drop watch or Netlify team access always use live discovery.

On Unix, the gateway saves only the complete list of approved paths with their descriptions and schemas and a Codex home fingerprint in the private `gateway-search` directory under the Everyplace data directory. It saves no queries, results or credentials. The index may be up to 2 MiB; `gateway prepare` fails above that. A listing may be up to 24 hours old. A live search refreshes an expired index. To pick up remote changes sooner, run `gateway prepare` again. Repeat it after changing grants, the pairing, Codex home configuration, credential files or server scripts. A missing, changed or unreadable index falls back to live discovery. Remove the index to return to live search on startup.

### Checks before a read

When all selected tools are available, a client can repeat a search for up to 30 seconds. Incomplete lists refresh on every search. On a warm session, `execute` reuses each healthy connection's status for up to 30 seconds while keeping the in-memory search list; `write`, `endpoints` pinning, errors and configuration changes check live again.

Live checks inspect server status with a 45-second deadline. The gateway reuses an ephemeral Codex app-server thread for Codex homes with `mcp_oauth_credentials_store = "file"` and for known non-OAuth servers. When Codex may use the OS keyring, which is its default, OAuth reads start a fresh process so account changes take effect on the next request. That start adds a second or more to every read. An entry in `.credentials.json` does not make reuse safe on its own: Codex reads the keyring first, another Codex home can change the keyring entry for the same server name and address, and nothing in this home's files changes when it does. To move an existing gateway home, add the line to the top of its `config.toml`, then run `everyplace connections check` with that home selected and sign in again to any server that now needs it, because Codex stops reading sign-ins kept only in the keyring. Check that each server still uses the account you expect: a server with a sign-in in both places changes from the keyring's to the file's. The gateway recycles warm threads after 60 seconds idle, when `config.toml` or the ChatGPT account changes, when a sign-in is added, removed or replaced, and on transport errors or timeouts. A renewed token keeps the thread for reads and writes of every other server. A request starts a new thread when a server it covers has a new refresh token, because that can be a sign-in to another account, or when that server's last call failed and its saved token has changed since. A search covers every granted server, and can repeat its last list for up to 30 seconds first. There is no model turn. Only connected, uniquely named servers and explicitly selected tools marked `readOnlyHint: true` without `destructiveHint: true` qualify. A tool that sends neither hint needs [a grant by name](connection-setup.md#grant-tools) in the grants file, and `--allow` does not serve it. If a tool disappears, check the selected Codex home, the server's sign-in and its current annotations. Upstream error details and results matching the CLI's sensitive-data checks are withheld. A failed read names the tool, the kind of failure (timed out after 45 seconds, Codex unreachable or refusing the request, the tool returned an error) and one next step, and says when later reads in a script did not run. When the tool itself answers a read with a 4xx about its input, such as 400, 404 or 422, the failure adds the tool's reason with quoted text, links, emails and identifiers masked. When a connector the gateway grants cannot be used, `search` adds a second text block that names it and says why (not signed in, did not start, answered an error when asked for its tools, still starting, not enabled), and `execute` answers with the same cause instead of `Tool unavailable`. A `search` that finds nothing adds a text block that lists each server the gateway holds with its number of reads and writes, so a tool the gateway does not grant is not mistaken for a connector that failed to load. When a loaded server has a write grant the gateway does not serve, `search` adds a text block that names the write, or counts them per server, and says why: the server's address is not the one the grant names, the server comes from a plugin, Codex cannot confirm its sign-in (a server that signs in through `http_headers_helper` reports `unknown`; OAuth or a fixed `Authorization` header is needed), the server does not list the tool, the tool does not declare `readOnlyHint: false`, or the tool may be destructive and the grant lacks `"destructive": true`. `write` answers with the same cause. The cause comes from Codex's per-server status, never from error text, and a connector the gateway does not grant is never named. These checks cannot identify all private content. A successful read can return private information to the client.

This gateway requires a Codex CLI with `config/read`, `mcpServerStatus/list` and `mcpServer/tool/call` support. It was tested with version 0.177.4. Existing clients keep their current servers until you change their configuration.

## Get Drop’s watch prompt

Codex 0.177.4 can call tools but has no `prompts/get` method in its app server. Drop exposes the same prompt as `get_watch_prompt`. The gateway still removes watch data from both the text and the structured result of `read_drop`.

1. Use a direct HTTPS Drop connection signed in through the selected Codex home. Grant the client `--allow drop.get_watch_prompt`, replacing `drop` with that connection’s name. This grants access to private subscription URLs. Use a client that keeps calls and results out of logs.
2. Search for `watch prompt`. The entry has the path and input schema. If search is empty, check the Codex home’s connection and grant, then check whether the server lists `get_watch_prompt` in its tools.
3. Run a script of its own that reads that path, such as `return await call("drop.get_watch_prompt", {})`. The input is an object. The optional strings are `drops`, `folder`, `events`, `from` and `harness`. To include guest comments on one drop, set `drops` to its ID and `from` to `anyone`. Drop checks ownership and returns the instructions with a private URL. Keep it out of chat and shared artifacts.

The gateway accepts one subscription URL from the connected Drop origin. It checks the rest of the response for secrets. The script's first read ends it and returns the screened prompt text, so the private URL never enters the script.

### Get the watch prompt through MCP

When at least one `--allow` grant names `get_watch_prompt`, the gateway also advertises the MCP `prompts` capability. Clients that support prompts can use `prompts/list` and `prompts/get` instead of the tools above. The gateway still answers these through the Codex app server's tool call, so it works with app servers that have no `prompts/get`.

- `prompts/list` returns one prompt per allowed connection that passes the checks in step 1, named by its `server.tool` path. Its arguments are the tool's string fields, and `_meta` carries `"everyplace/backing": "tool"`.
- The first `prompts/list` of a connection is always empty, so a slow Codex start does not delay the tools. When there are prompts to show, the gateway sends `notifications/prompts/list_changed`, and the next `prompts/list` has the answer.
- `prompts/get` takes that name and string arguments only. It returns one user message with the same screened text as a script that reads the tool.
- An unknown name, an unlisted argument or a non-string value is refused before any read. A failed read, a URL from another origin or any other secret becomes an error without content.

Without a `get_watch_prompt` grant or a `--prompt` grant, the gateway advertises tools only and answers prompt requests with `Method not found`.

## Serve other read-only tools as prompts

Codex 0.177.4's app server has `mcpServer/tool/call` and `mcpServer/resource/read`, but no `prompts/list` or `prompts/get`. The gateway cannot see or fetch the prompts an upstream MCP server defines itself, and it does not connect to upstream servers outside Codex, so it never needs their credentials. Instead, you can name a read-only tool that returns prompt text and the gateway serves it as an MCP prompt.

Add one `--prompt <server.tool>` per tool to the gateway command:

```sh
everyplace gateway --codex-home "$codex_home" --prompt docs.get-page
```

With the ViteHub docs connection configured above, look for `docs.get-page` in `prompts/list`. To read a page as a prompt, call `prompts/get` with `{"name":"docs.get-page","arguments":{"path":"/docs/console/mcp"}}`.

- A `--prompt` grant serves the tool through `prompts/list` and `prompts/get` only. It does not add the tool to `search` or `execute`; use `--allow` for that. A gateway may have only `--prompt` grants.
- The tool must pass the same checks as `--allow`: a uniquely named, connected server outside Executor, `readOnlyHint: true`, no `destructiveHint` and no likely secrets in its description or schema. A tool with a required field that isn't a string is not listed.
- Arguments are the tool's string fields. Each value is a string of at most 4,096 characters. Unknown fields, missing required fields and other types are refused before any call.
- The tool's result must be 1–8 text blocks with at most 32,768 characters in total and no likely secrets. Each block becomes one user message. The gateway omits structured data sent alongside the text. If the result has no text, includes images or resources, exceeds the limit or reports an error, the gateway returns a JSON-RPC error without content.
- Every listed prompt carries `_meta` `"everyplace/backing": "tool"`. No prompt from this gateway is an upstream server's native MCP prompt.
- Grants apply to the Codex home named by `--codex-home` only. The same grant on another Codex home lists only the tools that Codex home’s own connections provide.
- A `--prompt` grant on Drop's `get_watch_prompt` keeps the watch screening described above.

The gateway does not fetch URLs found in prompt text. A client may still act on them.
