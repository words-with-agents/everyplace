# Use one MCP server for selected reads

Give a client one stdio connection with a fixed set of tools. Each connection uses one dedicated Codex home. It can serve Claude Code or another MCP client even when that client has no Codex model session.

1. Choose a separate, trusted directory outside any project checkout for each Codex home. Install the Codex CLI on the same machine and configure only the direct servers for that Codex home. A separate Codex home does not isolate system MCP settings, and trusted project configuration can also apply if the home is inside a checkout. Review the effective server configuration, since Codex may start servers that the gateway does not expose. Keep Executor and the gateway itself out of that configuration.
2. Check the account and permissions on each server. Use credentials with read access only. An MCP server declares its own tool annotations, so only select tools you trust.
3. Register this command as a stdio server in the **client**, outside that directory. Use the actual absolute path on this machine. Add one `--allow` per exact `server.tool` name.

For example, to read public ViteHub documentation, prepare a new Codex home once:

```sh
codex_home="$HOME/.local/share/everyplace/docs-codex"
mkdir -p "$codex_home"
CODEX_HOME="$codex_home" codex mcp add docs --url https://vitehub.dev/mcp

# Optional on Unix. Let new clients search before Codex starts.
everyplace gateway prepare --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

Use the following command as the client's MCP server:

```sh
everyplace gateway --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

Replace `$codex_home` with its absolute path in clients that do not expand shell variables. The gateway sets the working directory and `CODEX_HOME` to that path even when you open a different project. A client cannot switch Codex homes through a tool argument. Operating system permissions still apply to agents that can run commands.

## Check the connection

To share synced skills with the same client, add `--skills-from /absolute/path/to/workspace/.everyplace-manifest.json` to the gateway command. Choose `.loadout-manifest.json` instead if that is the manifest your existing profile uses. Select the trusted sync manifest belonging to this profile. This grants access to all current and future skill instructions in that profile. Omit the option to keep them private.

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
| `search` | `{"query":"docs get page"}` or `{}` | Available paths and descriptions |
| `describe` | `{"path":"docs.get-page"}` | Description and input schema |
| `call` | `{"path":"docs.get-page","input":{"path":"/docs/console/mcp"}}` | The tool’s MCP content and any structured result |
| `execute` | `{"calls":[{"path":"docs.list-pages","input":{"query":"Queue"}},{"path":"docs.get-page","input":{"path":"/docs/queue"}}]}` | A JSON array of MCP results in request order |

`search` matches each word in the path or description, in any order. For example, `docs get page` finds `docs.get-page`. Tools with all the words in their path come first. Use `{}` to list all available tools in grant order.

The gateway checks all selected paths before starting a batch of 1–10 reads. It stops on the first failure and never retries. It evaluates code only when you start it with `--code`, described under [Read with a script](#read-with-a-script).

To restrict `describe`, `call`, or an individual read in `execute` to a known endpoint, add `expectedEndpoint` alongside `path`. The gateway compares it to the full HTTP(S) URL of the connection resolved for that request, including the path and query string. A missing URL or mismatch stops the request before any reads. This field is not forwarded to the upstream tool.

### Use a value from an earlier read

To page through results or open an item you found, add `use` to a later read in `execute`. Each entry names an input field, the position of an earlier read in `from`, counting from 0, and a [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) into that result in `select`.

This example uses a test fixture, not the ViteHub connection above. The fixture's `my-docs.get-page` read accepts a `page` string and returns it in `structuredContent.page`:

```json
{"calls":[
  {"path":"my-docs.get-page","input":{"page":"two"}},
  {"path":"my-docs.get-page","use":{"page":{"from":0,"select":"/structuredContent/page"}}}
]}
```

Use `describe` to check the destination tool's input fields, and inspect an earlier result to choose a pointer. A pointer can select a text field as a whole, but it does not parse JSON encoded inside that field.

The pointer must reach one non-empty string, a number or a boolean, such as a cursor or an ID. It applies to the result the client would receive, after watch data and sensitive results have been withheld. The gateway rejects the whole batch before any read when `from` does not point to an earlier read, the pointer is malformed or a field is also set in `input`. If the selected value is missing when the read is due, it stops there and makes no further calls. `call` accepts no `use`.

### Read with a script

A batch returns every result in full and cannot loop, filter or read JSON inside a text field. Add `--code` to the gateway command to replace the batch with a script. The client's model writes a short script, the reads happen inside the gateway, and only the script's value comes back.

```sh
everyplace gateway --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page --code
```

With `--code`, `execute` takes `code` in place of `calls`. The code is the body of an async JavaScript function. It reads with `await call(path, input)`, which resolves to the same `{content, structuredContent}` the `call` tool returns, and it returns one value that the gateway sends back as JSON.

```json
{"code":"const found = []\nfor (const path of [\"/docs/queue\", \"/docs/kv\"]) {\n  const page = await call(\"docs.get-page\", { path })\n  found.push(page.content[0].text.slice(0, 200))\n}\nreturn found"}
```

Each script runs in its own worker thread, in QuickJS compiled to WebAssembly. Both load when a script arrives, and the thread ends with the script. The script has no files, network, environment, timers or Node modules, and `call` is its only way out. The same rules as a batch apply to every read:

- A script reads only tools granted with `--allow` whose full path appears in the code as a quoted string, such as `"docs.get-page"`. The gateway checks those paths on the live connection before the script starts. A read of any other path, including one the script builds from pieces, stops the run.
- Write grants, Drop's `get_watch_prompt` and `--netlify-team` gateways are never available to a script. `execute` stays a read-only tool.
- Each result is screened before the script sees it. A failed or withheld read ends the run, and the script cannot catch it or learn the reason. The gateway screens the returned value again, since a script can join harmless pieces into a secret.
- To pin endpoints, pass `endpoints` beside `code` as a map from a path in the script to its full URL: `{"code":"…","endpoints":{"docs.get-page":"https://vitehub.dev/mcp"}}`. A mismatch stops the request before the script starts.

A run stops after 30 reads, 2 seconds of the script's own running time, 64 MiB of memory or the 45-second deadline of the request. Time spent waiting for a read does not count toward the 2 seconds. The call stack is limited to 256 KiB. Reads run one at a time in the order the script asks for them, so `Promise.all` works but does not run them in parallel. The code may be up to 16,384 characters, the input of one read up to 65,536 as JSON and the returned JSON up to 32,768. A larger value is an error, so filter or summarize inside the script. A returned value that JSON cannot hold, such as a BigInt, is an error too. Script errors come back as the error's name and message without a line number.

`--collect-workflows` counts each read a script makes. It never records the code or its inputs.

### What happens on the first search

By default, the first `search` lists tools on the live connections. If you grant `get-page` or `list-pages` on the public ViteHub docs server, the gateway can skip OAuth discovery and the shell snapshot for that search. It can also request status for the granted servers in parallel.

This requires the default `auto` credential store and no extra authentication on `https://vitehub.dev/mcp`. Other enabled servers must use stdio or the Landingfolio endpoint with a header helper. The gateway can skip the helper if Landingfolio is optional and has no grants. A required server outside the grants keeps the usual startup checks. Reads and prompts always use the Codex home settings.

### Prepare search when you set up a Codex home

To let a new client search before it connects to Codex, run this once in the same Everyplace profile. Use the same Codex home and the same `--allow` arguments in the same order as the gateway command.

```sh
everyplace gateway prepare --codex-home "$codex_home" --allow docs.list-pages --allow docs.get-page
```

Keep the original `gateway` command in the client. The setup command checks the live catalog and exits without calling a tool. It requires the public docs configuration above. The only other grants it accepts are local Node servers configured with just `command` and `args`. Use `node` or the current Node executable and an absolute script path as the first argument. Only prepare servers whose tool descriptions and schemas are safe to share with every local client of those grants. Gateways with prompt grants, Drop watch or Netlify team access always use live discovery.

On Unix, the gateway saves only the complete list of approved paths with their descriptions and schemas and a Codex home fingerprint in the private `gateway-search` directory under the Everyplace data directory. It saves no queries, results or credentials. A listing may be up to 24 hours old. A live search refreshes an expired index. To pick up remote changes sooner, run `gateway prepare` again. Repeat it after changing grants, the pairing, Codex home configuration, credential files or server scripts. A missing, changed or unreadable index falls back to live discovery. Remove the index to return to live search on startup.

### Checks before a read

When all selected tools are available, a client can repeat a search for up to 30 seconds. Incomplete lists refresh on every search. A `describe`, `call` or `execute` request discards that in-memory list and checks the live connection before returning a schema or reading data.

Live checks inspect server status with a 45-second deadline. The gateway reuses an ephemeral Codex app-server thread for Codex homes with `mcp_oauth_credentials_store = "file"` and for known non-OAuth servers. When Codex may use the OS keyring, OAuth reads start a fresh process so account changes take effect on the next request. The gateway recycles warm threads after 60 seconds idle, on changes to `config.toml`, `auth.json` or `.credentials.json`, and on transport errors or timeouts. There is no model turn. Only connected, uniquely named servers and explicitly selected tools marked `readOnlyHint: true` without `destructiveHint: true` qualify. If a tool disappears, check the selected Codex home, the server's sign-in and its current annotations. Upstream error details and results matching the CLI's sensitive-data checks are withheld. A failed read names the tool, the kind of failure (timed out after 45 seconds, Codex unreachable or refusing the request, the tool returned an error) and one next step, and says when later reads in an `execute` did not run. When a connector the gateway grants cannot be used, `search` adds a second text block that names it and says why (not signed in, did not start, answered an error when asked for its tools, still starting, not enabled), and `describe`, `call` and `execute` answer with the same cause instead of `Tool unavailable`. A `search` that finds nothing adds a text block that lists each server the gateway holds with its number of reads and writes, so a tool the gateway does not grant is not mistaken for a connector that failed to load. The cause comes from Codex's per-server status, never from error text, and a connector the gateway does not grant is never named. These checks cannot identify all private content. A successful read can return private information to the client.

This gateway requires a Codex CLI with `config/read`, `mcpServerStatus/list` and `mcpServer/tool/call` support. It was tested with version 0.177.4. Existing clients keep their current servers until you change their configuration.

## Get Drop’s watch prompt

Codex 0.177.4 can call tools but has no `prompts/get` method in its app server. Drop exposes the same prompt as `get_watch_prompt`. The gateway still removes watch data from both the text and the structured result of `read_drop`.

1. Use a direct HTTPS Drop connection signed in through the selected Codex home. Grant the client `--allow drop.get_watch_prompt`, replacing `drop` with that connection’s name. This grants access to private subscription URLs. Use a client that keeps calls and results out of logs.
2. Search for `watch prompt` and pass the returned path to `describe`. If search is empty, check the Codex home’s connection and grant, then check whether the server lists `get_watch_prompt` in its tools.
3. Use `call` with that path and an `input` object. The optional strings are `drops`, `folder`, `events`, `from` and `harness`. To include guest comments on one drop, set `drops` to its ID and `from` to `anyone`. Drop checks ownership and returns the instructions with a private URL. Keep it out of chat and shared artifacts.

The gateway accepts one subscription URL from the connected Drop origin. It checks the rest of the response for secrets and rejects an `execute` batch containing this tool before any read starts.

### Get the watch prompt through MCP

When at least one `--allow` grant names `get_watch_prompt`, the gateway also advertises the MCP `prompts` capability. Clients that support prompts can use `prompts/list` and `prompts/get` instead of the tools above. The gateway still answers these through the Codex app server's tool call, so it works with app servers that have no `prompts/get`.

- `prompts/list` returns one prompt per allowed connection that passes the checks in step 1, named by its `server.tool` path. Its arguments are the tool's string fields, and `_meta` carries `"everyplace/backing": "tool"`.
- `prompts/get` takes that name and string arguments only. It returns one user message with the same screened text as `call`.
- An unknown name, an unlisted argument or a non-string value is refused before any read. A failed read, a URL from another origin or any other secret becomes an error without content.

Without a `get_watch_prompt` grant or a `--prompt` grant, the gateway advertises tools only and answers prompt requests with `Method not found`.

## Serve other read-only tools as prompts

Codex 0.177.4's app server has `mcpServer/tool/call` and `mcpServer/resource/read`, but no `prompts/list` or `prompts/get`. The gateway cannot see or fetch the prompts an upstream MCP server defines itself, and it does not connect to upstream servers outside Codex, so it never needs their credentials. Instead, you can name a read-only tool that returns prompt text and the gateway serves it as an MCP prompt.

Add one `--prompt <server.tool>` per tool to the gateway command:

```sh
everyplace gateway --codex-home "$codex_home" --prompt docs.get-page
```

With the ViteHub docs connection configured above, look for `docs.get-page` in `prompts/list`. To read a page as a prompt, call `prompts/get` with `{"name":"docs.get-page","arguments":{"path":"/docs/console/mcp"}}`.

- A `--prompt` grant serves the tool through `prompts/list` and `prompts/get` only. It does not add the tool to `search`, `describe`, `call` or `execute`; use `--allow` for that. A gateway may have only `--prompt` grants.
- The tool must pass the same checks as `--allow`: a uniquely named, connected server outside Executor, `readOnlyHint: true`, no `destructiveHint` and no likely secrets in its description or schema. A tool with a required field that isn't a string is not listed.
- Arguments are the tool's string fields. Each value is a string of at most 4,096 characters. Unknown fields, missing required fields and other types are refused before any call.
- The tool's result must be 1–8 text blocks with at most 32,768 characters in total and no likely secrets. Each block becomes one user message. The gateway omits structured data sent alongside the text. If the result has no text, includes images or resources, exceeds the limit or reports an error, the gateway returns a JSON-RPC error without content.
- Every listed prompt carries `_meta` `"everyplace/backing": "tool"`. No prompt from this gateway is an upstream server's native MCP prompt.
- Grants apply to the Codex home named by `--codex-home` only. The same grant on another Codex home lists only the tools that Codex home’s own connections provide.
- A `--prompt` grant on Drop's `get_watch_prompt` keeps the watch screening described above.

The gateway does not fetch URLs found in prompt text. A client may still act on them.
