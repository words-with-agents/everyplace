# Share skills in an organization

An organization owns its skills and release history. Each member chooses which releases to install in a personal workspace. An agent can propose a change for review or read a fixed release.

## Create or join an organization

Organizations and the Organization CLI require a verified email. If you signed up with a passkey, open **Verify email for organizations** in the sidebar switcher. If GitHub or Google is available, connect it in **Settings** using the same verified email, then sign out and sign back in with that provider. If neither provider is configured, organization access is unavailable to accounts with unverified emails.

Open **Personal → New organization** at the top of the sidebar. Enter a name such as `quiver`. Under **Members**, invite teammates by email and choose their roles. Invitations appear in Everyplace for seven days. Ask each teammate to sign in with that verified email and choose **Join quiver** in the sidebar switcher.

Select **quiver → Skills** to review releases. Choose **Install in Personal** to pin one in your private library, then select **Computers** to choose where to use it. If you have other private libraries, switch to the one you want before opening the organization.

## Connect the CLI

Select **CLI** in the organization or **Organization CLI** in your account menu. Create a CLI token and save it in a password manager. Inject it as `EVERYPLACE_ORG_TOKEN` in your shell. This token acts as you in your organizations. Keep it out of command arguments, configuration files and chat.

The token selects the private library shown when you created it. You can use skills from several organizations on the same paired computer.

```sh
export EVERYPLACE_SERVER=https://everyplace.dev
everyplace org list
everyplace org --help
everyplace skills --help
```

An explicit `--workspace` or `EVERYPLACE_WORKSPACE` must match the token’s private library. Add `--json` for machine-readable output. Omit `--yes` for a local preview of a write. The preview includes the files you would upload, so keep it out of shared logs.

## Create and invite from the CLI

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

The JSON result contains a `skills` array with `name`, `itemId`, `version` and `digest` for every folder. Use these values to pin each consumer to a release. Verify each release with `everyplace skills show <item-id> --org quiver --version <version> --json` before switching a consumer. Give a read-only agent access to the selected skills under **Agents** in the organization. Keep the organization CLI token with the person managing the team.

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

## Read a pinned release from a server

Install `everyplace` and set `EVERYPLACE_SKILL_TOKEN` to a read-only token for the selected skills. The standalone SDK reads the full folder for an exact release:

```js
import { readSkill } from 'everyplace'

const { files } = await readSkill('design/review@2')
```

Everyplace checks the organization, skill and token on each download. Publishing version 3 does not change the pin. Revoking the token stops new downloads but does not erase previously downloaded files.

The `everyplace/vitehub` export is pending a compatible release with [`skillSource` support](https://github.com/vite-hub/vitehub/pull/6991). An Agent using that adapter will need an explicit Workspace with read access to the skill mount path.
