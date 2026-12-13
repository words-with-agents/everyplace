# Everyplace

**One setup. Any agent.**

Keep your skills, instructions and app connections in one place. Take them with you when you switch agents, AI providers or computers.

[Open Everyplace](https://everyplace.dev) · [Read the guide](https://everyplace.dev/docs) · [Bring your existing skills](docs/skill-migration.md)

## From ChatGPT to Claude Code

Suppose ChatGPT helps you spot a bug in your checkout flow. Clicking twice could place two orders. Here’s how to make that check part of the next review in Claude Code.

### 1. Start in ChatGPT

In the conversation where you found the bug, ask for a reusable checklist.

> Turn this review into a short checklist for future checkout changes. Include double clicks and retries after a timeout. Leave out customer data and code from this conversation.

### 2. Save it in Everyplace

Sign in to [Everyplace](https://everyplace.dev) and choose **Work**. Each workspace has its own library and paired computers.

1. **Save a skill.** Open [Skills → Add skill](https://everyplace.dev/?view=add-skill). Enter **Checkout review** as the task and **When I review a checkout change** as the trigger. Review the checklist from ChatGPT and paste the steps you want to keep. You can also use this example and choose **Create skill**.

   ```text
   Check that clicking Place order twice creates only one order.
   Check that retrying after a timeout doesn’t charge the customer twice.
   Flag missing tests for either case.
   ```

2. **Add instructions.** In [Instructions](https://everyplace.dev/?view=instructions), choose **New instructions**. Write “Run `pnpm test` before you finish a review.” Substitute your project’s test command and publish the instructions.
3. **Connect an app.** In [Connections](https://everyplace.dev/?view=connections), search for **Linear**. Verify the server address (`https://mcp.linear.app/mcp`) and save it.

### 3. Review in Claude Code

[Pair your computer](#pair-a-computer) and run sync with `--project .` in your trusted checkout. Open Claude Code there, approve the project MCP server and sign in to Linear. In Codex, run `codex mcp list` from the checkout to find the generated server name, then run `codex mcp login <server-name>`. Replace `SHOP-42` with your issue ID and try this prompt.

> Read SHOP-42 in Linear. Use the Checkout review skill to review the current diff against the issue, then run the project tests. Tell me which cases still need coverage.

## Choose what to share

| Where you work | What the agent gets | How to use it |
| --- | --- | --- |
| A chat in Claude or ChatGPT | A copy of the skills and instructions you select, plus the names of selected apps. | On **Home**, choose **Use in Claude** or **Use in ChatGPT**. Review the selection, choose **Copy & open** and paste it into the chat. |
| An agent connected over MCP | The current published skills, instructions and app names in an authorized workspace. | [Connect the agent](https://everyplace.dev/docs#connect-an-agent) and ask it to read the latest version. |
| Claude Code or Codex on a paired computer | Published skills on disk, plus instructions and MCP server addresses when you link a project. | [Pair the computer](#pair-a-computer) and run sync in your project. |

## Pair a computer

Open **Computers → Pair computer**. Install Node.js 22.20 or newer. Open the trusted project directory and run the first command. Enter the one-time code in the terminal within ten minutes. Use a fresh code for each computer.

```sh
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace pair
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch --project .
```

Leave the second command running. The `--project .` flag links instructions as `AGENTS.md` and `CLAUDE.md`, and MCP settings as `.codex/config.toml` and `.mcp.json`. Read [project configuration](docs/guide.md#project-configuration) before linking a repository that already has these files. Omit the flag to sync your library without linking files into the project.

To try an update, add “Check that refreshing the confirmation page never submits another order” to the skill and publish the edit. Open **Computers** to see when your computer reports the new revision.

Every paired computer in that workspace receives every published skill. The watcher links them into `~/.agents/skills` and `~/.claude/skills`.

- Keep the watcher running for automatic updates. It polls every 30 seconds, backs off when offline and stops when the computer is removed. Use `sync` for one update.
- **Sync computers** requests a new revision from all paired watchers. Look for each computer to report the new revision.
- Run sync again without `--project` to detach the project links.

<details>
<summary>Local files, conflicts and unpairing</summary>

- The CLI reports free memory and disk space. Add `--jobs` to share names of running fleetjobs projects for the job map.
- `status` prints the workspace and local path. Everyplace uses `$XDG_DATA_HOME/everyplace`, defaulting to `~/.local/share/everyplace`. Keep its private config file safe. The workspace folder contains skills, scripts, instructions and connections.json.
- Everyplace keeps any existing conflicting file or link. A sync that needs attention returns exit code 2 and lists the paths. Move or back up your changes before syncing again.
- `unpair` disconnects the computer, removes the links Everyplace created and keeps a backup in its data directory. Pair again to change workspaces. Removing a computer from the web app revokes access and leaves its existing files on disk.

</details>

<details>
<summary>Pair over Tailscale</summary>

You can also run the first command with `pair --tailscale` on a computer that already has trusted SSH access to the other one. Choose a peer from the list provided by fleethosts. Both computers need Node.js and Tailscale. The computer initiating pairing needs OpenSSH 8.7 or newer. The code travels over SSH on standard input. Run the second command on the paired computer.

To see other computers in Everyplace, choose **Link Tailscale** on a paired computer, then run the watcher on that computer with `sync --tailscale --watch`. The workspace can see up to 100 peer names, opaque identifiers and online status. IP addresses stay on the computer. Choose an online peer, run the suggested command on the computer that shared the list and confirm the peer before entering the pairing code. **Disconnect** clears the list and rejects late reports. This leaves Tailscale itself connected.

</details>

## Bring your existing setup

- **One skill.** Paste a `SKILL.md`, upload files or preview a public source in **Skills → Add skill**. Try `github:anthropics/skills/skills/pdf`. Review the instructions before publishing.
- **A local library.** [Inventory your skills](docs/skill-migration.md) and choose which ones to import. [Keep supporting files on each computer](docs/skill-sidecars.md) if a skill depends on local scripts or templates.
- **App connections.** Save HTTPS MCP server addresses under **Connections**. Sign in to each service in your agent. Keep tokens, private keys and URLs containing credentials out of your library.

<details>
<summary>Connect an agent to your library</summary>

For current data, enable **Connect for live access** in a workspace and authorize the OAuth connector at `/mcp`. Authorized clients can read published skills, instructions and app names in every workspace you enable, including workspaces enabled later. Reading shared daily usage totals requires a separate opt-in. Publishing also lets authorized agents create and edit skills. Access is off by default. Disconnect clients in Settings → Account. Workspace access here applies to the OAuth connector. ViteHub Console operations have their own sign-in and authorization. The [plugin skill](plugins/everyplace/skills/everyplace/SKILL.md) describes the approval and version checks agents should use.

Existing Loadout connectors can keep using `https://loadout.wordswithagents.com/mcp`. To switch endpoints, add and authorize a connector at `https://everyplace.dev/mcp`. If you registered a Loadout passkey, sign in at the original domain; passkeys do not carry over to the new domain.

The repository includes Claude and Codex marketplace manifests and plugin sources under `plugins/everyplace`. The plugin targets the hosted Everyplace server. Web clients may require administrator approval or restrict plugin installation.

</details>

<details>
<summary>Add an MCP server</summary>

**Connections** shows your saved servers. Choose **Add custom MCP** to enter a name and HTTPS address. Search by name or host to find a saved connection. Matching apps from the Executor catalog appear below the saved results. If you don’t see your app, choose **Add custom MCP** at the end of the results. Direct MCP apps have a prefilled address. For other apps, create a scoped connection in Executor and paste its MCP URL. Copy the configuration into your agent and sign in to the service there. Everyplace syncs the server address. Your Executor account and credentials stay with Executor. Keep tokens and private keys out of the library, including the URLs. Scripts arrive as plain files. Instructions are saved alongside them for your project to reference.

</details>

<details>
<summary>Import from Executor</summary>

Choose **Import from Executor** during setup or in **Connections**. Copy the prompt into an agent that already has Executor access. The [migration skill](skills/migrate-from-executor/SKILL.md) asks before checking the last 30 days of activity or reviewing skills and instructions. It writes a local `everyplace-executor.json` file.

Open that file in the import dialog. Check the permissions and text for each item before you select it. Everyplace builds the addresses from its direct server list and Executor connection IDs. For scopes marked `"selfHosted": true`, enter the installation’s HTTPS origin in the dialog. Use a separate file for each installation. If you use Executor’s default Docker address (`http://localhost:4400`), configure a reachable HTTPS origin for Executor and regenerate the import file. Everyplace cannot import or manually save HTTP connection addresses.

Invalid rows are skipped by position. Duplicate names or addresses block the batch. The browser sends only selected items to the workspace. Reopen the file to pick up where you left off. Existing items stay untouched.

For each new server, copy its configuration from **Connections** into your agent and sign in. Check the account and try a familiar read-only task before disconnecting anything in Executor. A saved address still needs this check on each computer.

</details>

## Manage a workspace

<details>
<summary>Use agent prompts, ViteHub operations and Doctor</summary>

Choose **Copy prompt** beside a workspace action to prepare instructions for an agent. The prompt includes the workspace link and relevant IDs. It leaves out drafts, connection URLs and pairing codes. Pasting a prompt into an agent may allow it to read private workspace content. Review the proposed changes before approving them.

Everyplace workspace operations require access to the project in ViteHub Console and a Console request that carries a verified email. If that email matches a verified Everyplace account, no link is needed. With a passkey-only account, use the browser link in the prompt or connect a provider in Account, then sign out of Everyplace and sign back in through that provider to verify your email. Confirm passkeys and provider consent yourself on your device.

If your verified addresses differ, open **Account → ViteHub Console** in Everyplace and request a link to your Console email. Within ten minutes, accept from that Console account with `loadout.link-console` in ViteHub MCP. This grants MCP access to all your workspaces. The link does not grant CLI access: Console does not currently forward email verification for CLI requests. You can cancel the request or revoke the link in Account. Your sign-in methods stay the same. If the Console email matches a verified Everyplace account, MCP uses that account rather than a linked one.

From this checkout, sign in and inspect the CLI commands. Workspace commands such as `workspaces` and `show` require a verified email claim and return 403 without it; use MCP or the signed-in browser in that case.

```sh
pnpm vitehub login
pnpm vitehub everyplace --help
pnpm vitehub everyplace workspaces --url https://everyplace.dev
pnpm vitehub everyplace show <workspace-id> --url https://everyplace.dev
```

With ViteHub MCP, find the app with `list_apps`, then use `list_operations`. Use `read_operation` for `everyplace.show`, `item`, `catalog`, `config`, `doctor`, `preview` and `workspaces`. For every write, including workspace creation and feedback, ask the user to approve the change, then call `run_destructive_operation` with `confirm: true`. Keep pairing codes and server URLs out of chat and logs. File selection, local indexes and the computer's sync process run on your device.

In **Doctor**, choose **Run checks**. In the CLI or MCP, request the same check with the write operation `everyplace.run-doctor`, then read `everyplace.doctor` with the same workspace ID. Each paired computer checks disk space, free memory, managed files and skill links on its next sync. Offline computers respond when they reconnect. Only counts and resource measurements come back from the check. It never uploads files, runs your scripts or repairs local changes. If you were already running an older watcher, restart it with the latest `sync --watch` command above.

To edit, read `everyplace.item` first. Pass `{ "id": "<workspace-id>", "item": { ... } }` as the input to `everyplace.save`, preserving the item's id, source and version. The CLI accepts `--input @file.json`. If another edit wins, read the current version and review the difference before retrying.

</details>

<details>
<summary>Choose the primary computer</summary>

Under **Computers**, choose **Make primary** on the computer you use as the reference for local changes. Each workspace starts without a primary. Choose another computer to switch, or **Clear primary** to unset it. Removing the primary clears the choice. Selection alone never publishes local edits or replaces files.

In ViteHub CLI or MCP, read `everyplace.show` and pass its `primaryMachineId` as `previous` to `everyplace.primary`. Use `null` for an empty selection. Pass the new computer ID as `machineId` or `null` to clear it. Use `--input @file.json` in the CLI or confirm with `run_destructive_operation` in MCP. If the selection changed, read it again before confirming.

</details>

<details>
<summary>Configure Teleproxy</summary>

Set `EVERYPLACE_TELEPROXY_USERS` on the Everyplace server to a comma-separated list of Everyplace user IDs. The default is empty. Allowed users see **Library → Teleproxy**. Pair the computer that runs the proxy and choose it as the primary server. This uses the same primary as **Computers** and `everyplace.primary` in ViteHub CLI and MCP. Switching it leaves installed services, client routes and account files in place.

Copy the sign-in command from **Library → Teleproxy** and run it in a private terminal on the primary. Everyplace checks the paired device and current primary before directing you to the local OAuth panel at `http://127.0.0.1:8317/management.html#/oauth`. The proxy must have a management key configured, but Everyplace does not need a key file for the panel handoff. Repeat for each account. For a remote machine, forward the proxy's loopback port 8317 over SSH to reach the panel. This does not forward the provider callback port. If the browser's loopback redirect fails to load, submit the full callback URL only in the same proxy panel. Keep management keys, callback URLs and account files out of the synced library.

For direct terminal sign-in with a stable CLIProxyAPI 8.x release (8.1.23 or later), set `EVERYPLACE_TELEPROXY_KEY_FILE` to a private management key file on the primary. Open the provider link in a browser on the same machine. The existing `pool login` command with `EVERYPLACE_POOL_KEY_FILE` remains local and does not check pairing or primary selection.

</details>

## Review agent usage

Use the commands in **Usage** on the computer running your agents. With Node.js 22.20 or newer, run the downloadable CLI directly. The second command is optional and requires pairing.

```sh
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace usage
npx --yes --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch --share-usage
```

The shorter commands below assume `everyplace` is on your PATH. Once installed, `everyplace usage` works offline without pairing. It reads Claude Code project logs and active and archived Codex rollouts across **all projects** in the current OS account. It imports the available history on first use and keeps it indefinitely. The database grows with use. An upgrade from the 30-day collector rescans available logs once. Deleted source files cannot restore previously discarded events. Ordinary pairing and sync leave these logs alone.

Use `everyplace usage --from 2025-01-01 --to 2025-12-31 --json` for daily totals and the 50 latest events in that inclusive UTC range. Omit dates for all history. Add `--page 1` for up to 50 totals and 50 events per page, then follow `nextPage`. Each page reads live history, so new activity can move rows between pages. Events include timestamps and hashed session IDs.

To share the last 30 UTC days, copy the sharing command from **Usage**. It checks the saved pairing against the page's workspace and server before uploading. If the computer is still paired to the original Loadout hostname, copy the command from that hostname. Alternatively, `everyplace sync --share-usage` uses the saved pairing; check `everyplace status` first. Add `--watch` to keep it updated. **Usage** lets you filter by computer and compare 7 or 30 days. Stop the watcher and omit the flag to stop sharing. Removing or unpairing the computer deletes its shared history. Sharing covers the whole computer account, including activity before pairing.

If a saved watcher command still points to a versioned `/loadout-cli/…tgz` archive, replace it with a fresh command from **Usage** on the hostname the computer is paired to. Update the command in any startup scripts or services that run the watcher. You do not need to pair again.

- The CLI selects names, times and outcomes, hashes identifiers, and passes batches through evlog redaction before writing SQLite at `usage/usage.db` inside the CLI data directory (mode 0600). It drops prompts, paths, command text, arguments, results and error messages. Protect the original logs separately. Names can reveal internal services or projects. Never put secrets in names.
- The web receives daily counts, failure counts, timed counts and total milliseconds by agent, skill, tool and MCP server. Up to 256 groups per computer per day are shared. Less frequent names roll into Other. The CLI skips unchanged days and replaces each changed day on retry. The web shows the last 30 UTC days. Uploads clean up expired server rows in batches.
- Sessions count on the day of the first observed event. The duration includes idle time. Tool times use a reported duration when available, otherwise the time to the result. A Claude Skill call measures invocation. Codex skill use is inferred from references to `skills/<name>/SKILL.md` in tool calls and can overlap with the reading tool. Neither measures how long the model followed the instructions. Missing outcomes do not count as failures.

### Query usage from an agent

- For local history, configure a trusted MCP client with command `everyplace` and arguments `["mcp"]` over stdio. The `get_local_usage` tool accepts `from`, `to` and `page`, using the same dates and pagination as the CLI. The client can see the returned details and may send them to its model provider. Only starting the server with `everyplace mcp --share-usage` enables `share_usage`, which uploads changed summaries once per call to the existing pairing.
- For shared totals, use `pnpm vitehub everyplace usage <workspace-id>` or the ViteHub MCP read operation `everyplace.usage`. On the Everyplace OAuth connector, `get_usage` requires read or publish access and a separate, default-off opt-in under **Usage → Connector access to usage**. All three take `id`, optional `machineId`, `day` and `page`. Each page holds one computer's daily snapshot. Pass `nextPage` as `page` until it is null. Hosted tools cannot read local events or enable sharing.

### Local proxy input

An adapter at the tool executor on the user's chosen host can append one finished call per line to `usage/inbox/*.jsonl` under the Everyplace data directory (the legacy directory is reused when it holds the pairing). Run the CLI there. This is a local input contract. The writer is separate. An inference request or a proposed tool call does not confirm execution. Emit only completed calls observed by the executor. Use private files, rotate them on the producer and never include request bodies or credentials.

```json
{"v":1,"id":"call-42","ts":"2026-12-12T10:00:00Z","kind":"mcp","server":"github","name":"search","session":"s1","durationMs":84,"error":false}
```

Use a stable call ID and start time in ISO 8601 or Unix milliseconds. Kinds are `tool`, `skill` and `mcp`. MCP calls require a server name. Omit unknown durations. For calls also recorded by a local agent, set `source` to `claude` or `codex` and supply the same session and call IDs so both observations count once. Otherwise the source is `proxy`. Send a given stream from only one computer. Independent computers cannot deduplicate each other's calls from daily totals.

## Develop

Use Node.js 24.15 or newer, the pnpm version pinned in `package.json` and `zip`. Copy `.env.example` to `.env` and set `BETTER_AUTH_SECRET` to a fresh value from `openssl rand -base64 42`. The dev server supports test accounts through Better Auth's email sign-up endpoint. Production uses social login and passkeys.

```sh
pnpm install
pnpm cli:pack
pnpm plugins:pack
pnpm dev --host 127.0.0.1
```

Run `node scripts/update-connection-catalog.mjs` to refresh the public catalog and logo sheets from Executor. Review `public/executor-catalog.json` and `public/executor-logos-*.webp` together before committing. Standalone MCP endpoints are maintained separately in `app/utils/connection-catalog.ts`.

Set each provider's ID and secret together. Configure its callback at `/api/auth/callback/github` or `/api/auth/callback/google` on the deployment origin. For local device tests use `node cli/bin/everyplace.mjs pair --server http://localhost:3000` with an isolated home directory. The Tailscale shortcut targets the hosted app.

```sh
pnpm lint
pnpm test
EVERYPLACE_LIVE=1 node --test test/import.test.ts
pnpm typecheck
EVERYPLACE_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build
```

Nuxt 5 and Nitro 3 use ViteHub Auth, Database, Comments, rate limits, Console and the Comark-based Markdown editor. Feedback goes to the project's Console comments. Development applies SQLite migrations at startup. Run `pnpm db:generate --name <change>` after a schema change. The initial migration also advances the workspace revision with SQLite triggers in the same statement as each edit.

The Cloudflare build requires `zip` and includes the CLI tarball and both plugin archives. Leave `VITEHUB_PUBLIC_URL` unset on the hosted Worker so both custom domains retain their own auth origin. Apply the D1 migrations for OAuth and workspace access before enabling the connector. Set `EVERYPLACE_BUILD_ID` to the short commit SHA for manual builds. The sidebar offers to reload when Nuxt detects a newer manifest.

<details>
<summary>Inspect activity</summary>

In Cloudflare Workers Logs for the Worker named in `nuxt.config.ts`, filter for `everyplace` (server requests) or `everyplace-browser` (page views and browser error categories). Match a request to its `x-request-id` response header. The browser reports the view and error type, with up to ten errors per page load. A random visit cookie expires after 30 minutes and changes on sign-out.

Set `POSTHOG_HOST` to the regional ingestion URL and `POSTHOG_PROJECT_TOKEN` to the project token on the server to forward these events to PostHog Logs over OTLP. Anonymous page views also appear in Product Analytics. The log filter removes request bodies, raw URLs, headers, error messages and stacks before logging or forwarding. Keep PostHog unset for local development.

</details>

<details>
<summary>Publish release notes and deploy</summary>

Prepend an entry to `app/utils/releases.ts` with a higher numeric version, the release date and the user-visible changes. Deploy it with the app. A new version shows **What's new** in the sidebar until the notes are opened in that browser. Selecting the version beside Everyplace always reopens [the changelog](https://everyplace.dev/?changelog=1) and shows the running build. A new commit alone does not trigger an unread notification.

Deploy from a pushed revision with the D1 binding and custom domain in nuxt.config.ts. Supply the auth secrets and ViteHub Console verification key through the deployment environment. Keep secrets out of Git and build artifacts. Check the signed-out API, OAuth callbacks and the Console connection after deployment.

For each enabled social provider, register the exact HTTPS callback for the hostname where you offer that sign-in: `/api/auth/callback/google` for Google and `/api/auth/callback/github` for GitHub. Register both the `everyplace.dev` and `loadout.wordswithagents.com` URLs if the provider supports both on one client. A GitHub OAuth App accepts only one callback URL; register the new hosted domain for that app and use the original hostname for existing Loadout passkeys. Verify interactive sign-in on each hostname where the provider is configured to work.

</details>

## Self-host

Run one Everyplace per company. Each person still signs in to their own account and workspaces. Team members have separate libraries. The image is the one ViteHub writes to `.output/Dockerfile`, with SQLite in a Docker volume. Build on Linux for the architecture you plan to deploy: the Node build bundles a native SQLite library for the build platform. You need Docker Compose, `zip`, Node.js 24.15 and pnpm on the build machine, and a domain with HTTPS.

```sh
git clone https://github.com/words-with-agents/everyplace && cd everyplace
cp .env.example .env
${EDITOR:-nano} .env
pnpm install --frozen-lockfile
pnpm build
docker compose up -d --build
curl -s localhost:3000/_vitehub/health
```

In `.env`, set `BETTER_AUTH_SECRET` (`openssl rand -base64 42`) and `VITEHUB_PUBLIC_URL`, such as `https://everyplace.example.com`. The build writes that origin into the Claude and OpenAI plugin archives, so build again after changing it. Put the company's emails in `EVERYPLACE_MEMBERS` to make it invite only, and leave `VITEHUB_MEMBERS` unset. For invite-only signup, configure at least one of GitHub or Google with callbacks on that origin. Members must first sign in with a configured provider before adding a passkey. If `EVERYPLACE_MEMBERS` is empty, people can sign up with a passkey without using either provider. PostHog and Teleproxy stay off until their variables are set.

Compose builds `.output` into `everyplace:local` and binds port 3000 to localhost (`EVERYPLACE_PORT` changes it; `LOADOUT_PORT` still works). The `loadout` service, `loadout-data` and `loadout-vitehub` volumes, and `.data/loadout.db` filename retain their original names. Update from the same checkout with the same Compose project name to reuse them. With the loopback-only Caddy setup below, set `VITEHUB_TRUST_PROXY=1` in `.env` so Everyplace uses the HTTPS scheme for MCP discovery and guide URLs. The proxy must preserve the public `Host` and set `X-Forwarded-Proto` itself. Only enable proxy trust when the backend is reachable solely through trusted paths; don't publish its port directly to the network.

```caddy
everyplace.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

`GET /_vitehub/health` answers `{ ok, checks }` without a sign-in and checks the database. The container's health check uses it. Run one instance because SQLite has one writer and rate limits count in memory.

To update, `git pull`, then `pnpm install --frozen-lockfile && pnpm build && docker compose up -d --build`. Everyplace copies the database to `/app/.data/backups` before it applies new migrations. To back up everything, stop it and copy the volume. `docker compose down -v` deletes the data.

Computers pair with the command that Computers shows, which names your server. The Tailscale pairing shortcut works only with the hosted app.

## License

Everyplace is under the [Business Source License 1.1](LICENSE). Up to two people may use it in production across all installations combined. Each version becomes Apache 2.0 four years after it is published. For more people or other terms, write to hello@onmax.me.
