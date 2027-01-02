# Share skills with the Everyplace CLI

Use the CLI to publish a folder, invite a colleague and choose which version a computer receives. A publication keeps `SKILL.md` together with its text files. You can also publish to GitHub or import from GitHub and npm. To leave all attachments on each machine, use [local skill files](skill-sidecars.md).

For a library owned by your team, [create an organization](organization-skills.md). Members can propose edits, and each profile can pin its own versions.

## Choose a profile

Open **Skills → Invitations and CLI** in the profile. Select **Manage all skills**, create a token and store it in your password manager. Inject it into the shell as `EVERYPLACE_SKILLS_TOKEN`. Anyone with this token can publish and share your skills. Keep it out of command arguments, configuration files and chat. Revoke it under **Active tokens** when you finish. Pairing a computer only grants sync access.

Use the CLI command and profile ID shown with the token. These examples use the installed `everyplace` binary. If you use `npx`, replace `everyplace` with the full package command shown by your server.

```sh
export EVERYPLACE_SERVER=https://everyplace.dev
export EVERYPLACE_WORKSPACE=ws_example
everyplace skills list
everyplace skills --help
```

You can also pass `--profile` and `--server`. Use the HTTPS origin that issued your token. Add `--json` for machine-readable output. Omit `--yes` to preview a write locally, including the contents of files to upload. Keep previews out of shared terminal logs.

## Import a downloaded collection

Check the license and unpack the download into a separate directory. Point the command at the directory whose immediate children are skill folders. Review the offline preview first. Publishing sends the instructions and every accepted text file to your profile.

```sh
everyplace skills import ./skills
everyplace skills import ./skills --yes
```

The second command checks existing names before publishing anything. It skips identical releases and stops if a skill differs. Move that folder out of the import directory to keep your version, or review the differences and publish an explicit update. If the connection drops during publication, repeat the import. Each skill has its own revision.

For a single folder use `everyplace skills publish ./skills/review`. To keep attachments on your own computers or preserve executable files and images, use [local skill files](skill-sidecars.md). Both options publish `SKILL.md`. Only use them for instructions you can store in that profile.

## Publish to GitHub

Use the GitHub CLI account that can write to the destination repository. Preview the paths offline and check who can read the repository before publishing. Anyone with access can read the published files immediately.

```sh
everyplace skills publish ./review --github acme/tools --login octo --pr
everyplace skills publish ./review --github acme/tools --login octo --pr --yes
```

Choose how to publish before adding `--yes`.

- `--pr` creates a branch and opens a pull request against the default branch. If the branch was created but the PR could not be confirmed, follow the comparison link to finish on GitHub.
- `--direct` updates the default branch immediately. GitHub branch rules apply. The CLI never force-pushes.
- Omit both flags to create a branch and get a comparison link.

The CLI writes `skills/review/SKILL.md` and its attachments in one commit. The repository needs an initial commit. Files absent from the local folder stay in GitHub. If a local file would replace a directory, or vice versa, publishing stops without writing.

To keep a copy in Everyplace as well, publish the same folder to your profile separately. Neither destination tracks later edits to the other.

## Share a version by link

In **Skills**, open your skill and choose **Share → Access → Create link**, then **Copy link**. Anyone who receives the link can read and download every file in that version without signing in. The link stays on that version and does not add it to the public index.

Choose **Revoke** beside the link to stop future access through it. You can then create a new link for the latest version. Invitations and public listings are separate.

## Publish and invite

Start with a directory named `review`. Its `SKILL.md` needs frontmatter with `name: review` and a description. Put the checklist in `references/checklist.md`. Review the preview before uploading.

```sh
everyplace skills publish ./review
everyplace skills publish ./review --yes
everyplace skills share it_example colleague@example.org propose --yes
```

Use the returned item ID in place of `it_example`. A reader can install releases. A proposer can also send edits. A publisher can change the original skill for everyone who follows it. An accepted invitation gives the recipient access to this skill and its release history. Check older versions before sharing. Invite the same address with another role to change permissions. A published skill keeps its name. For a different name, publish a new folder.

The folder can contain up to 64 UTF-8 files totaling 512 KiB, including up to 256 KiB for `SKILL.md`. Remove links, hidden files, nested skills and private data first. Installed dependencies beside a package manifest and Python caches are skipped. The CLI and server check for likely secrets. Always review the actual files.

## Receive and install

In the recipient’s own profile, use `list` to find the invitation ID and the paired computer. Accepting creates a new local item ID. Choose each destination explicitly.

```sh
everyplace skills list
everyplace skills preview gr_example
everyplace skills accept gr_example --version 1 --yes
everyplace skills target it_local mc_example claude on --yes
everyplace sync
```

Read every file in the preview. Replace `gr_example` and `1` with the invitation ID and the version you reviewed. If a newer version appears before you accept, review it again. Use `everyplace skills decline gr_example --yes` to dismiss the invitation. Run `sync` on the selected computer or leave `sync --watch` running there. Use `codex` for the shared `~/.agents/skills` directory, which other agents can also read. Use `off` to remove a managed link. Upgrade the CLI on each computer before installing multi-file skills. Scripts arrive as plain files. Sync keeps local edits and reports a conflict instead of applying part of an update.

## Propose and review

Use `show` to see the revision, history and available changes. Save a copy in a new directory with the skill’s name. Edit those files or have your agent prepare a change there.

```sh
everyplace skills show it_local --version 1 --out ./review
everyplace skills propose ./review it_local --version 1
everyplace skills propose ./review it_local --version 1 --yes
```

A publisher can inspect the proposal and approve or reject it. Run `show` again if the base version changed.

```sh
everyplace skills show it_example
everyplace skills approve it_example pr_example --yes
```

To publish directly, use `everyplace skills publish ./review it_example --version 1 --yes`. To restore version 1 when the current version is 2, use `everyplace skills rollback it_example 1 --version 2 --yes`. This creates another release and keeps the history.

## Choose updates and visibility

- `everyplace skills pin it_local --version 2 --yes` updates the recipient to version 2 and keeps it there.
- `everyplace skills follow it_local --version 2 --yes` also accepts future publications from the original owner.
- `everyplace skills revoke it_example gr_example --yes` removes the recipient’s access. Find the grant ID with `show`. Sync removes managed links on the next poll. Files already copied elsewhere may remain.
- `everyplace skills public it_example --version 2 --yes` makes the selected release available to anyone. Use `private` to remove the listing.
- `everyplace skills browse` lists public releases. `everyplace skills install review --version 2 --yes` creates an independent copy. Use `target` to select destinations.

## Review in the web app

1. Open a skill and choose **Share**. Enter the verified email address of the recipient, choose a role and select **Invite**. Both accounts need verified email addresses. Invitations appear inside Everyplace.
2. In the receiving profile, open **Skills → Invitations and CLI → Review files**. Check the sender, version, instructions and all attachments. Accept the version or choose **Decline**.
3. Choose **Computers** and enable each agent that should receive the skill. New computers also start with both destinations off.
4. Open **Versions** to inspect changes before pinning another release or following future updates. Proposers can edit the instructions here. Use the CLI for changes to other files.
5. The owner can open **Share → Proposals** to review changes and **Share → Access → Revoke** to withdraw access. Recipients can leave a skill from **Versions**.

## Connect an agent to a release

Choose **Read only** for one skill when creating a token. Copy the release URL from Everyplace. A bot can read `GET /api/skills/{itemId}/releases/{version}` with the token in the Bearer authorization header. The response includes the local item ID, name, version, `SKILL.md` body, other files, creation time and digest. Verify the requested item and version before using them. A read token can read releases of that skill only. It cannot change a profile.

For an MCP client, add `/mcp` to the release URL and use the same token. List and read `skill://` resources to get the files for that version. The separate profile OAuth connector can submit `propose_skill` with **Read and publish** access and the appropriate skill role. First call `get_skill_proposal_base` with the local `itemId` to get the latest upstream `version`, `body`, and `files` together. You can omit the profile `id` for this read when only one profile is enabled. Always pass the profile `id` to `propose_skill`. Use that version and preserve unchanged files in the proposal. This does not change the installation: `get_skill` still returns the installed revision. If the owner publishes again before submission, read the new proposal base and review your changes again. Use the CLI to approve changes.

Public releases appear in `/.well-known/agent-skills/index.json` and `/.well-known/skills/index.json`. Both indexes and their downloads work without a token. Removing a listing stops downloads through the public index. It cannot recall copies already downloaded.
