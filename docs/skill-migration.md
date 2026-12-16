# Move local skills into Everyplace

`everyplace migrate` lists the skills and MCP servers on this computer and writes an import file for the skills you choose. It needs no pairing and leaves agent files, links and settings untouched.

```sh
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace migrate
```

## What it reads

- Skill folders in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`, including links to folders elsewhere.
- The link records and state that skillrc-based tools, such as fleetrc, keep beside those folders and under `$XDG_STATE_HOME` (default `~/.local/state`). A skill they manage shows its tool and source. A skill with an unresolved merge in that tool is blocked.
- Everyplace's own links. Skills Everyplace already syncs are blocked, so nothing is imported twice.
- MCP servers in `~/.claude.json`, for the user and for each project, in `~/.codex/config.toml` and in Antigravity CLI’s `~/.gemini/config/mcp_config.json`.

## What each skill needs

A skill is **ready** when its folder holds only a `SKILL.md` with a frontmatter `name` matching the lowercase folder name and a `description`, and every copy across the agent folders is the same. Everyplace imports the SKILL.md text only.

A skill is **blocked** when it has:

- sidecar files, such as scripts or references, unless you explicitly select the skill with `--with-sidecars`. See [Keep local skill files](skill-sidecars.md) before publishing the matching text.
- a private marker, a linked SKILL.md or a file whose name suggests a secret, such as `.env`, a key or a credentials file.
- text that looks like a token, a private key, a password, a query-string key or an account ID.
- different copies in two agent folders, conflict markers, or a merge waiting in its skillrc tool.

The report names the problem. It never prints file contents or matched values.

## MCP servers

For each server, the report shows the agent, the scope (`user` or the project), the transport, the host and what sign-in it relies on: headers or environment values by name, a header helper, OAuth client settings, an Executor connection or a URL query. It never prints values, full URLs, commands, header helper paths or account details. `portable` says whether skillrc could write the server for other agents as is. Literal headers and secrets in `env` are not portable.

Nothing from MCP config goes into the import file. Add each server in **Connections** of the target profile, then sign in again in each agent. The existing config stays as it is until you have checked the new connection.

### Register a local server with Antigravity CLI

Run `everyplace antigravity add` separately on each computer. Use a unique name and an absolute executable path that will still exist when Antigravity starts. Put all arguments for that executable after `--`. Never include credentials in those arguments.

```sh
everyplace antigravity add --name usage --dry-run -- /opt/bin/everyplace mcp
everyplace antigravity add --name usage -- /opt/bin/everyplace mcp
antigravity mcp list
```

This example registers the local usage tools. The command edits only the named server in `~/.gemini/config/mcp_config.json` and never starts it. Antigravity can run it on the next launch. Existing servers, including Executor, stay in place. The command refuses linked configs and names already in use.

To undo this change, run `everyplace antigravity remove --name usage --dry-run` and repeat without `--dry-run`. Use the same data directory as for registration. It stores a local record of the file, name and entry hash. Removal keeps entries created elsewhere or edited since registration. Unpairing a profile leaves this separate registration in place.

If Everyplace cannot find a registration from before the rename, set `EVERYPLACE_HOME` to the old data directory for both removal commands. The old default is `${XDG_DATA_HOME:-$HOME/.local/share}/loadout`; use your original `LOADOUT_HOME` instead if you set one.

### Check the selected Codex home

Run `everyplace connections check` in the trusted project where you use Codex. Set `EVERYPLACE_HOME` to the paired profile's data directory and `CODEX_HOME` to the matching Codex home if you use separate Codex homes. Add `--json` for scripts.

Use a Codex release that reports the full HTTP endpoint (`httpUrl`) in its app-server status. Older versions that report only the origin can show a working connection as `unavailable` and exit 2. Upgrade Codex before relying on the check to confirm discovery.

The command compares the synced `connections.json` with `codex mcp list --json` and an ephemeral Codex app-server thread. It matches the full URL, including its path and query, and lists extra registrations as `local`. Codex starts configured MCP servers and can contact them. Everyplace reports names, sign-in state and tool counts. It never opens the credential store, starts a model turn, approves requests or calls tools.

`discovered` means Codex reports a connected server and a nonempty catalog, which can be cached. The check briefly retries servers that are still starting. If Codex does not report a full runtime URL, the configured URL alone cannot confirm discovery of the profile connection. Before removing Executor, verify an authorized read from the intended account in Codex. The check flags the hosted Executor endpoint, URLs shaped like `/mcp?connection=…` and the `executor` executable. A custom wrapper can hide that dependency.

Exit code 2 means a possible Executor dependency or a server that needs attention, including `missing`, `disabled`, `login-required`, `failed`, `unavailable` and `no-tools`. Code 1 means the check could not run. Otherwise it exits 0.

## Write the import file

Choose skills by name, or take every ready one with `--all`. The file must not exist yet. It is written with mode 0600.

```sh
everyplace migrate --skill triage --skill release-notes --out ~/everyplace-skills.json
everyplace migrate --all --out ~/everyplace-skills.json
everyplace migrate --json
```

A blocked skill stops the run before anything is written. The file holds up to 1 MiB and 200 skills as `{ "kind": "skill", "name", "body" }` entries, the format of **Import from Executor**.

Open your private library in Everyplace, choose **Connections → Import from Executor** and open the file. Review each skill and select the ones to save. Existing items stay untouched. Paired computers then receive them through sync. Everyplace keeps any existing local skill folder with the same name, so remove or rename the old copy once the synced one works.

To undo, delete the imported skills in Everyplace. Local folders, links and agent config were never changed.

## Split skills between Executor profiles

If you already have several private profiles, save a local `profiles.json` with a list of skill folder names for each destination. Use the exact **Executor profile** shown in the destination profile’s import dialog, both as the key in `profiles.json` and as the `--profile` argument. Renaming a profile does not change its Executor profile.

```json
{
  "Work": ["triage", "release-notes"],
  "Personal": ["travel-notes"]
}
```

```sh
everyplace migrate --profiles profiles.json --profile Work --json
everyplace migrate --profiles profiles.json --profile Work --all --out work.json
everyplace migrate --profiles profiles.json --profile Personal --skill travel-notes --out personal.json
```

The report still lists every local skill and MCP server. Skills outside the selected Executor profile and skills missing from the file appear as blocked. `--all` takes only ready skills in the selected Executor profile. Naming a blocked skill stops the entire export, including with `--with-sidecars`. Each skill can appear only once in the file.

Use both flags on every export. The CLI writes the selected Executor profile in each skill’s `profile` field. **Import from Executor** shows that Executor profile and checks the whole file before you select skills. Open the matching profile to continue. A file that mixes Executor profiles or combines tagged and untagged entries must be split at export. The server checks the destination again for each selected skill.

Omitting both flags keeps the original unfiltered format. Older files without a destination still work in any profile. To guard against importing into the wrong profile, regenerate an earlier export with both flags and use a version of Everyplace that understands `profile`. Keep separate home directories and `EVERYPLACE_HOME` values when syncing both Everyplace profiles on one computer.
