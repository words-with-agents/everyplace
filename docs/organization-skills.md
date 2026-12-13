# Manage team skills with the Everyplace CLI

An organization owns its skills and release history. Each member chooses which releases to install in a personal workspace. An agent can propose a change for review or read a fixed release.

## Connect a workspace

Open **Skills → Organizations → CLI** in the workspace that should receive installations. Create a CLI token and save it in a password manager. Inject it as `EVERYPLACE_ORG_TOKEN` in your shell. This token acts as you in your organizations. Keep it out of command arguments, configuration files and chat.

Use the CLI and workspace ID shown by Everyplace. These examples use the installed `everyplace` command.

```sh
export EVERYPLACE_SERVER=https://everyplace.dev
export EVERYPLACE_WORKSPACE=ws_example
everyplace org list
everyplace org --help
everyplace skills --help
```

You can specify `--workspace` and `--server` on each command. Add `--json` for machine-readable output. Omit `--yes` for a local preview of a write. The preview includes the files you would upload, so keep it out of shared logs.

## Invite the team

```sh
everyplace org create quiver --yes
everyplace org invite colleague@example.org --org quiver --yes
everyplace org members --org quiver
```

The recipient runs `everyplace org list` with their own verified account, then `everyplace org accept <invitation-id> --yes`. Use the IDs from `org members` to manage access.

- `everyplace org cancel <invitation-id> --org quiver --yes` cancels a pending invitation.
- `everyplace org role <member-id> admin --org quiver --yes` promotes a member.
- `everyplace org remove <member-id> --org quiver --yes` removes a member.

The default role is `member`. Members can read releases and propose changes. Admins and owners can publish. Only owners can invite an admin or another owner. To choose a role when inviting someone, put it after the email address.

## Move a collection into Everyplace

Choose a directory that contains one folder per skill. Each folder needs a `SKILL.md` whose frontmatter name matches the directory name. Include the text files that the skill uses. See the [folder limits](skill-releases.md#publish-and-invite).

```sh
everyplace skills import ./skills --org quiver
everyplace skills import ./skills --org quiver --yes --json
```

The CLI checks every local folder before sending a request. With `--yes`, it compares existing releases before publishing new ones. An identical skill keeps its version. If an existing skill differs, import stops before publishing. Use `publish` to make an intentional change. Each new skill is published separately. If a network failure interrupts the import, rerun it to finish.

The JSON result contains a `skills` array with `name`, `itemId`, `version` and `digest` for every folder. Use these values to pin each consumer to a release. Verify each release with `everyplace skills show <item-id> --org quiver --version <version> --json` before switching a consumer. Give a read-only agent access to the selected skills under **Organizations → Agents**. Keep the organization CLI token with the person managing the team.

## Install and update

Read the release before installing it. Replace the example item IDs and versions with the ones from your organization.

```sh
everyplace skills list --org quiver
everyplace skills show it_source --org quiver --version 1
everyplace skills install quiver/review --version 1 --yes
```

Omit `--version` to pin the latest release. Installation returns a local item ID. Choose **Computers** on that item in your workspace or use [the workspace CLI token](skill-releases.md#choose-a-workspace) and `everyplace skills target it_local mc_example claude on --yes`. Run `everyplace sync` on the selected computer.

The installed version stays pinned until you request an update. Use `everyplace skills update quiver/review --yes` for one skill, `everyplace skills update --org quiver --yes` for one organization or `everyplace skills update --yes` for all installed organization skills in this workspace.

## Review a change

Save the current release in a new directory named after the skill, edit it and submit the update.

```sh
everyplace skills show it_source --org quiver --version 1 --out ./review
everyplace skills propose ./review it_source --org quiver --version 1 --yes
```

An admin or owner runs `everyplace skills show it_source --org quiver` to inspect the proposed files. Use `everyplace skills approve it_source pr_example --org quiver --yes` to publish or replace `approve` with `reject` to dismiss the proposal.

To publish directly, use `everyplace skills publish ./review it_source --org quiver --version 1 --yes`. To restore version 1 when version 2 is current, run `everyplace skills rollback it_source 1 --org quiver --version 2 --yes`. This creates version 3 and preserves earlier releases.

## Load a release in a ViteHub Agent

Use a version of ViteHub that exports `skillSource` from `vite-hub/skills` and install `valibot` in the app. The Everyplace CLI includes a TypeScript adapter for everyplace.dev. Save it in your app and commit it with the Agent Definition. The command works offline.

```sh
everyplace skills adapter > server/everyplace.ts
```

Set `EVERYPLACE_SKILL_TOKEN` on the server to a read-only agent token for the selected skills. The Agent Definition must declare an explicit Workspace with read access to the skill mount path (`skills/` by default). Use the reference printed by `everyplace skills import` in the Agent Definition.

```ts
import { skills } from 'vite-hub/agent/capabilities'
import { everyplace } from '../../everyplace'

const capabilities = [
  skills({ source: everyplace('design/review@2') }),
]
```

This mounts `skills/SKILL.md` and its attachments. For several skills, give each capability a separate ID and path. Pass a callback as the second argument to read a token from your server's secret store.

```ts
const source = everyplace('design/review@2', readToken)
const review = skills({
  id: `skills.${source.skillName}`,
  path: `.agents/skills/${source.skillName}`,
  source,
})
```

Everyplace checks the organization, skill and token on each download. ViteHub checks the returned revision and folder. Publishing version 3 leaves this Agent on version 2. Change the reference to adopt a release. Revoking the token stops new downloads. Existing Workspace snapshots can still contain files.
