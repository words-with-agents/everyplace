# Use one MCP server for selected reads

Give a client one stdio connection with a fixed set of tools. Each connection uses one dedicated Codex profile. It can serve Claude Code or another MCP client even when that client has no Codex model session.

1. Choose a separate, trusted directory outside any project checkout for each profile. Install the Codex CLI on the same machine and configure only the direct servers for that profile. A separate Codex home does not isolate system MCP settings, and trusted project configuration can also apply if the home is inside a checkout. Review the effective server configuration, since Codex may start servers that the gateway does not expose. Keep Executor and the gateway itself out of that configuration.
2. Check the account and permissions on each server. Use credentials with read access only. An MCP server declares its own tool annotations, so only select tools you trust.
3. Register this command as a stdio server in the **client**, outside that directory. Use the actual absolute path on this machine. Add one `--allow` per exact `server.tool` name.

For example, to read public ViteHub documentation, prepare a new profile once:

```sh
profile="$HOME/.local/share/everyplace/docs-codex"
mkdir -p "$profile"
CODEX_HOME="$profile" codex mcp add docs --url https://vitehub.dev/mcp
```

Use the following command as the client's MCP server:

```sh
everyplace gateway --codex-home "$profile" --allow docs.list-pages --allow docs.get-page
```

Replace `$profile` with its absolute path in clients that do not expand shell variables. The gateway sets the working directory and `CODEX_HOME` to that path even when you open a different project. A client cannot switch profiles through a tool argument. Operating system permissions still apply to agents that can run commands.

## Check the connection

To share synced skills with the same client, add `--skills-from /absolute/path/to/workspace/.everyplace-manifest.json` to the gateway command. Choose `.loadout-manifest.json` instead if that is the manifest your existing workspace uses. Select the trusted sync manifest belonging to this profile. This grants access to all current and future skill instructions in that workspace. Omit the option to keep them private.

Call `skills` with `{}` to list names or `{"name":"example"}` to read one `SKILL.md`. This local read skips symbolic links, changed files, untracked files and likely secrets. It never runs a script or returns attachments. The host agent may still load its own skills separately.

For Drop’s `read_drop`, the gateway omits the `watch` field and rebuilds the text from the remaining structured document. The same sensitive-data checks apply to that document and to other tool results.

| Tool | Arguments | Result |
| --- | --- | --- |
| `search` | `{"query":"page"}` or `{}` | Available paths and descriptions |
| `describe` | `{"path":"docs.get-page"}` | Description and input schema |
| `call` | `{"path":"docs.get-page","input":{"path":"/docs/console/mcp"}}` | The tool’s MCP content and any structured result |
| `execute` | `{"calls":[{"path":"docs.list-pages","input":{"query":"Queue"}},{"path":"docs.get-page","input":{"path":"/docs/queue"}}]}` | A JSON array of MCP results in request order |

The gateway checks all selected paths before starting a batch of 1–10 reads. It stops on the first failure and never retries. It does not evaluate code or pass one result into another call.

Each request starts a fresh, ephemeral Codex app-server thread with a 45-second deadline. There is no model turn. Only connected, uniquely named servers and explicitly selected tools marked `readOnlyHint: true` without `destructiveHint: true` qualify. If a tool disappears, check the selected profile, the server's sign-in and its current annotations. Upstream error details and results matching the CLI's sensitive-data checks are withheld. These checks cannot identify all private content. A successful read can return private information to the client.

This gateway requires a Codex CLI with `mcpServerStatus/list` and `mcpServer/tool/call` support. It was tested with version 0.177.1. Existing clients keep their current servers until you change their configuration.
