# Loadout

Keep skills, instructions and app connections together for web chats and paired computers. Read the [illustrated guide](docs/guide.md) or open `/docs` in Loadout.

Sign in to [Loadout](https://loadout.wordswithagents.com) with GitHub, Google or a passkey. Your account starts with Personal and Work. Switch workspaces or create another one from your user menu at the bottom of the sidebar. Each workspace belongs to one account and has its own library and computers. Switch between light and dark beside your avatar. In **Settings → Appearance**, choose **System** to follow your device.

## Publish a skill

Open **Skills → Add skill**. Write a task, paste a SKILL.md, upload files or preview a public source. Try `npm:@arcjet/skills` or `github:anthropics/skills/skills/pdf`. A website can share a skill index over HTTPS if it allows the browser to read it. Imports bring in the SKILL.md instructions only. Check the Source tab to review later changes.

Review a skill before publishing it. The editor offers visual and Markdown views. Every computer paired with that workspace receives every published skill. An offline computer fetches the latest version when sync resumes.

**Connections** shows your saved servers. Choose **Add custom MCP** to enter a name and HTTPS address. Search by name or host to find a saved connection. Matching apps from the Executor catalog appear below the saved results. If you don’t see your app, choose **Add custom MCP** at the end of the results. Direct MCP apps have a prefilled address. For other apps, create a scoped connection in Executor and paste its MCP URL. Copy the configuration into your agent and sign in to the service there. Loadout syncs the server address. Your Executor account and credentials stay with Executor. Keep tokens and private keys out of the library, including the URLs. Scripts arrive as plain files. Instructions are saved alongside them for your project to reference.

## Import from Executor

Choose **Import from Executor** during setup or in **Connections**. Copy the prompt into an agent that already has Executor access. The [migration skill](skills/migrate-from-executor/SKILL.md) asks before checking the last 30 days of activity or reviewing skills and instructions. It writes a local `loadout-executor.json` file.

Open that file in the import dialog. Check the permissions and text for each item before you select it. Loadout builds the addresses from its direct server list and Executor connection IDs. For scopes marked `"selfHosted": true`, enter the installation’s HTTPS origin in the dialog. Use a separate file for each installation. If you use Executor’s default Docker address (`http://localhost:4400`), configure a reachable HTTPS origin for Executor and regenerate the import file. Loadout cannot import or manually save HTTP connection addresses.

Invalid rows are skipped by position. Duplicate names or addresses block the batch. The browser sends only selected items to the workspace. Reopen the file to pick up where you left off. Existing items stay untouched.

For each new server, copy its configuration from **Connections** into your agent and sign in. Check the account and try a familiar read-only task before disconnecting anything in Executor. A saved address still needs this check on each computer.

## Use a web chat

On Home, choose **Use in Claude** or **Use in ChatGPT**. Review the selected text and choose **Copy & open**. Paste and send it yourself. A prompt applies to that conversation. The link leaves the content out of the URL.

For current data, enable **Connect for live access** in a workspace and authorize the OAuth connector at `/mcp`. Read access includes published skills, instructions and app names. Publishing also lets authorized agents create and edit skills. Access is off by default. Disconnect clients in Settings → Account. Workspace access here applies to the OAuth connector. ViteHub Console operations have their own sign-in and authorization. The [plugin skill](plugins/loadout/skills/loadout/SKILL.md) describes the approval and version checks agents should use.

The repository includes Claude and Codex marketplace manifests and plugin sources under `plugins/loadout`. The plugin targets the hosted Loadout server. Web clients may require administrator approval or restrict plugin installation.

## Pair a computer

Open **Computers → Pair computer**. Install Node.js 22.20 or newer. Run the command on that computer and enter the one-time code at the prompt. Codes expire in ten minutes.

```sh
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout pair
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout sync --watch
```

You can also run the first command with `pair --tailscale` on a computer that already has trusted SSH access to the other one. Choose a peer from the list provided by fleethosts. Both computers need Node.js and Tailscale. The computer initiating pairing needs OpenSSH 8.7 or newer. The code travels over SSH on standard input. Run the second command on the paired computer.

To see other computers in Loadout, choose **Link Tailscale** on a paired computer, then run the watcher on that computer with `sync --tailscale --watch`. The workspace can see up to 100 peer names, opaque identifiers and online status. IP addresses stay on the computer. Choose an online peer, run the suggested command on the computer that shared the list and confirm the peer before entering the pairing code. **Disconnect** clears the list and rejects late reports. This leaves Tailscale itself connected.

- Keep the watcher running for automatic updates. It polls every 30 seconds, backs off when offline and stops when the computer is removed. Use `sync` for one update.
- **Sync computers** requests a new revision from all paired watchers. Look for each computer to report the new revision.
- Add `--project .` to the sync command inside a trusted project to link instructions and MCP settings for Claude Code and Codex. See [project configuration](docs/guide.md#project-configuration) before using it. Sync without the flag to detach those project links.
- The CLI reports free memory and disk space. Add `--jobs` to share names of running fleetjobs projects for the job map.
- `status` prints the workspace and local path. Loadout uses `$XDG_DATA_HOME/loadout`, defaulting to `~/.local/share/loadout`. Keep its private config file safe. The workspace folder contains skills, scripts, instructions and connections.json.
- Skills are linked into `~/.agents/skills` and `~/.claude/skills`. Loadout keeps any existing conflicting file or link. A sync that needs attention returns exit code 2 and lists the paths. Move or back up your changes before syncing again.
- `unpair` disconnects the computer, removes the links Loadout created and keeps a backup in its data directory. Pair again to change workspaces. Removing a computer from the web app revokes access and leaves its existing files on disk.

## Work with an agent

Choose **Copy prompt** beside a workspace action to prepare instructions for an agent. The prompt includes the workspace link and relevant IDs. It leaves out drafts, connection URLs and pairing codes. Pasting a prompt into an agent may allow it to read private workspace content. Review the proposed changes before approving them.

Loadout workspace operations require access to the project in ViteHub Console and a Console request that carries a verified email. If that email matches a verified Loadout account, no link is needed. For a passkey-only account, connect a provider with the same email in Account, then sign out and back in through that provider to verify it.

If your verified addresses differ, open **Account → ViteHub Console** in Loadout and request a link to your Console email. Within ten minutes, accept from that Console account with `loadout.link-console` in ViteHub MCP. This grants MCP access to all your workspaces. The link does not grant CLI access: Console does not currently forward email verification for CLI requests. You can cancel the request or revoke the link in Account. Your sign-in methods stay the same. If the Console email matches a verified Loadout account, MCP uses that account rather than a linked one.

From this checkout, sign in and inspect the CLI commands. Workspace commands such as `workspaces` and `show` require a verified email claim and return 403 without it; use MCP or the signed-in browser in that case.

```sh
pnpm vitehub login
pnpm vitehub loadout --help
pnpm vitehub loadout workspaces --url https://loadout.wordswithagents.com
pnpm vitehub loadout show <workspace-id> --url https://loadout.wordswithagents.com
```

With ViteHub MCP, find the app with `list_apps`, then use `list_operations`. Use `read_operation` for `loadout.show`, `item`, `catalog`, `config`, `doctor`, `preview` and `workspaces`. For every write, including workspace creation and feedback, ask the user to approve the change, then call `run_destructive_operation` with `confirm: true`. Keep pairing codes and server URLs out of chat and logs. File selection, local indexes and the computer's sync process run on your device.

In **Doctor**, choose **Run checks**. In the CLI or MCP, request the same check with the write operation `loadout.run-doctor`, then read `loadout.doctor` with the same workspace ID. Each paired computer checks disk space, free memory, managed files and skill links on its next sync. Offline computers respond when they reconnect. Only counts and resource measurements come back from the check. It never uploads files, runs your scripts or repairs local changes. If you were already running an older watcher, restart it with the latest `sync --watch` command above.

To edit, read `loadout.item` first. Pass `{ "id": "<workspace-id>", "item": { ... } }` as the input to `loadout.save`, preserving the item's id, source and version. The CLI accepts `--input @file.json`. If another edit wins, read the current version and review the difference before retrying.

## Choose the primary computer

Under **Computers**, choose **Make primary** on the computer you use as the reference for local changes. Each workspace starts without a primary. Choose another computer to switch, or **Clear primary** to unset it. Removing the primary clears the choice. Selection alone never publishes local edits or replaces files.

In ViteHub CLI or MCP, read `loadout.show` and pass its `primaryMachineId` as `previous` to `loadout.primary`. Use `null` for an empty selection. Pass the new computer ID as `machineId` or `null` to clear it. Use `--input @file.json` in the CLI or confirm with `run_destructive_operation` in MCP. If the selection changed, read it again before confirming.

## Teleproxy

Set `LOADOUT_TELEPROXY_USERS` on the Loadout server to a comma-separated list of Loadout user IDs. The default is empty. Allowed users see **Library → Teleproxy**. Pair the computer that runs the proxy and choose it as the primary server. This uses the same primary as **Computers** and `loadout.primary` in ViteHub CLI and MCP. Switching it leaves installed services, client routes and account files in place.

Copy the sign-in command from **Library → Teleproxy** and run it in a private terminal on the primary. Loadout checks the paired device and current primary before directing you to the local OAuth panel at `http://127.0.0.1:8317/management.html#/oauth`. The proxy must have a management key configured, but Loadout does not need a key file for the panel handoff. Repeat for each account. For a remote machine, forward the proxy's loopback port 8317 over SSH to reach the panel. This does not forward the provider callback port. If the browser's loopback redirect fails to load, submit the full callback URL only in the same proxy panel. Keep management keys, callback URLs and account files out of the synced library.

For direct terminal sign-in with a stable CLIProxyAPI 8.x release (8.1.23 or later), set `LOADOUT_TELEPROXY_KEY_FILE` to a private management key file on the primary. Open the provider link in a browser on the same machine. The existing `pool login` command with `LOADOUT_POOL_KEY_FILE` remains local and does not check pairing or primary selection.

## See activity

In Cloudflare Workers Logs for `wwa-loadout`, filter for `loadout` (server requests) or `loadout-browser` (page views and browser error categories). Match a request to its `x-request-id` response header. The browser reports the view and error type, with up to ten errors per page load. A random visit cookie expires after 30 minutes and changes on sign-out.

Set `POSTHOG_HOST` to the regional ingestion URL and `POSTHOG_PROJECT_TOKEN` to the project token on the server to forward these events to PostHog Logs over OTLP. Anonymous page views also appear in Product Analytics. The log filter removes request bodies, raw URLs, headers, error messages and stacks before logging or forwarding. Keep PostHog unset for local development.

## Develop

Use Node.js 24.15 or newer and the pnpm version pinned in package.json. Set a fresh `BETTER_AUTH_SECRET` in .env. The dev server supports test accounts through Better Auth's email sign-up endpoint. Production uses social login and passkeys.

```sh
cp .env.example .env
openssl rand -base64 42
pnpm install
pnpm cli:pack
pnpm plugins:pack
pnpm dev --host 127.0.0.1
```

Run `node scripts/update-connection-catalog.mjs` to refresh the public catalog and logo sheets from Executor. Review `public/executor-catalog.json` and `public/executor-logos-*.webp` together before committing. Standalone MCP endpoints are maintained separately in `app/utils/connection-catalog.ts`.

Set each provider's ID and secret together. Configure its callback at `/api/auth/callback/github` or `/api/auth/callback/google` on the deployment origin. For local device tests use `node cli/bin/loadout.mjs pair --server http://localhost:3000` with an isolated home directory. The Tailscale shortcut targets the hosted app.

```sh
pnpm lint
pnpm test
LOADOUT_LIVE=1 node --test test/import.test.ts
pnpm typecheck
LOADOUT_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build
```

Nuxt 5 and Nitro 3 use ViteHub Auth, Database, Comments, rate limits, Console and the Comark-based Markdown editor. Feedback goes to the project's Console comments. Development applies SQLite migrations at startup. Run `pnpm db:generate --name <change>` after a schema change. The initial migration also advances the workspace revision with SQLite triggers in the same statement as each edit.

The Cloudflare build requires `zip` and includes the CLI tarball and both plugin archives. Apply the D1 migrations for OAuth and workspace access before enabling the connector. Set `LOADOUT_BUILD_ID` to the short commit SHA for manual builds. The sidebar offers to reload when Nuxt detects a newer manifest.

## Publish release notes

Prepend an entry to `app/utils/releases.ts` with a higher numeric version, the release date and the user-visible changes. Deploy it with the app. A new version shows **What's new** in the sidebar until the notes are opened in that browser. Selecting the version beside Loadout always reopens [the changelog](https://loadout.wordswithagents.com/?changelog=1) and shows the running build. A new commit alone does not trigger an unread notification.

## Deploy

Deploy from a pushed revision with the D1 binding and custom domain in nuxt.config.ts. Supply the auth secrets and ViteHub Console verification key through the deployment environment. Keep secrets out of Git and build artifacts. Check the signed-out API, OAuth callbacks and the Console connection after deployment.
