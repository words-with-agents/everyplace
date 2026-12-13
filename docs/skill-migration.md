# Move local skills into Loadout

`loadout migrate` lists the skills and MCP servers on this computer and writes an import file for the skills you choose. It needs no pairing and leaves agent files, links and settings untouched.

```sh
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout migrate
```

## What it reads

- Skill folders in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`, including links to folders elsewhere.
- The link records and state that skillrc-based tools, such as fleetrc, keep beside those folders and under `$XDG_STATE_HOME` (default `~/.local/state`). A skill they manage shows its tool and source. A skill with an unresolved merge in that tool is blocked.
- Loadout's own links. Skills Loadout already syncs are blocked, so nothing is imported twice.
- MCP servers in `~/.claude.json`, for the user and for each project, and in `~/.codex/config.toml`.

## What each skill needs

A skill is **ready** when its folder holds only a `SKILL.md` with a frontmatter `name` matching the lowercase folder name and a `description`, and every copy across the agent folders is the same. Loadout imports the SKILL.md text only.

A skill is **blocked** when it has:

- sidecar files, such as scripts or references, unless you explicitly select the skill with `--with-sidecars`. See [Keep local skill files](skill-sidecars.md) before publishing the matching text.
- a private marker, a linked SKILL.md or a file whose name suggests a secret, such as `.env`, a key or a credentials file.
- text that looks like a token, a private key, a password, a query-string key or an account ID.
- different copies in two agent folders, conflict markers, or a merge waiting in its skillrc tool.

The report names the problem. It never prints file contents or matched values.

## MCP servers

For each server, the report shows the agent, the scope (`user` or the project), the transport, the host and what sign-in it relies on: headers or environment values by name, a header helper, OAuth client settings, an Executor connection or a URL query. It never prints values, full URLs, commands, header helper paths or account details. `portable` says whether skillrc could write the server for other agents as is. Literal headers and secrets in `env` are not portable.

Nothing from MCP config goes into the import file. Add each server in **Connections** of the target workspace, then sign in again in each agent. The existing config stays as it is until you have checked the new connection.

## Write the import file

Choose skills by name, or take every ready one with `--all`. The file must not exist yet. It is written with mode 0600.

```sh
loadout migrate --skill triage --skill release-notes --out ~/loadout-skills.json
loadout migrate --all --out ~/loadout-skills.json
loadout migrate --json
```

A blocked skill stops the run before anything is written. The file holds up to 1 MiB and 200 skills as `{ "kind": "skill", "name", "body" }` entries, the format of **Import from Executor**.

Open Personal or Work in Loadout, choose **Connections → Import from Executor** and open the file. Review each skill and select the ones to save. Existing items stay untouched. Paired computers then receive them through sync. Loadout keeps any existing local skill folder with the same name, so remove or rename the old copy once the synced one works.

To undo, delete the imported skills in Loadout. Local folders, links and agent config were never changed.

## Split skills between profiles

Save a local `profiles.json` with a list of skill folder names for each destination. Use the exact profile name when you run the command.

```json
{
  "Work": ["triage", "release-notes"],
  "Personal": ["travel-notes"]
}
```

```sh
loadout migrate --profiles profiles.json --profile Work --json
loadout migrate --profiles profiles.json --profile Work --all --out work.json
loadout migrate --profiles profiles.json --profile Personal --skill travel-notes --out personal.json
```

The report still lists every local skill and MCP server. Skills outside the selected profile and skills missing from the file appear as blocked. `--all` takes only ready skills in the selected profile. Naming a blocked skill stops the entire export, including with `--with-sidecars`. Each skill can appear only once in the file.

Use both flags on every export. The CLI writes the exact destination workspace name in each skill’s `profile` field. **Import from Executor** shows that destination and checks the whole file before you select skills. Open the matching workspace to continue. A file that mixes profiles or combines tagged and untagged entries must be split at export. The server checks the destination again for each selected skill.

Omitting both flags keeps the original unfiltered format. Older files without a destination still work in any workspace. To protect an earlier export, regenerate it with both flags and use a version of Loadout that understands `profile`. The label is editable and only guards against mistakes. Keep separate home directories and `LOADOUT_HOME` values when syncing both profiles on one computer.
