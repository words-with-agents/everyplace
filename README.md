# Loadout

Keep skills, instructions and app connections together for web chats and paired computers. Read the [illustrated guide](docs/guide.md) or open `/docs` in Loadout.

Sign in to [Loadout](https://loadout.wordswithagents.com) with GitHub, Google or a passkey. Your account starts with Personal and Work. Switch workspaces or create another one at the bottom of the sidebar. Each workspace belongs to one account and has its own library and computers.

## Publish a skill

Open **Skills → Add skill**. Write a task, paste a SKILL.md, upload files or preview a public source. Try `npm:@arcjet/skills` or `github:anthropics/skills/skills/pdf`. A website can share a skill index over HTTPS if it allows the browser to read it. Imports bring in the SKILL.md instructions only. Check the Source tab to review later changes.

Review a skill before publishing it. The editor offers visual and Markdown views. Every computer paired with that workspace receives every published skill. An offline computer fetches the latest version when sync resumes.

**Connections** lists the public Executor catalog. Search by app or category. Choose **Direct MCP** to add a known server in one click. For other apps, create a scoped connection in Executor and paste its MCP URL. Copy the configuration into your agent and sign in to the service there. Loadout syncs the server address. Your Executor account and credentials stay with Executor. Keep tokens and private keys out of the library, including the URLs. Scripts arrive as plain files. Instructions are saved alongside them for your project to reference.

## Use a web chat

On Home, choose **Use in Claude** or **Use in ChatGPT**. Review the selected text and choose **Copy & open**. Paste and send it yourself. A prompt applies to that conversation. The link leaves the content out of the URL.

For current data, enable **Connect for live access** in a workspace and authorize the OAuth connector at `/mcp`. Read access includes published skills, instructions and app names. Publishing also lets authorized agents create and edit skills. Access is off by default. Disconnect clients from Account. The [plugin skill](plugins/loadout/skills/loadout/SKILL.md) describes the approval and version checks agents should use.

The repository includes Claude and Codex marketplace manifests and plugin sources under `plugins/loadout`. The plugin targets the hosted Loadout server. Web clients may require administrator approval or restrict plugin installation.

## Pair a computer

Open **Computers → Pair computer**. Install Node.js 22.20 or newer. Run the command on that computer and enter the one-time code at the prompt. Codes expire in ten minutes.

```sh
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout pair
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout sync --watch
```

You can also run the first command with `pair --tailscale` on a computer that already has trusted SSH access to the other one. Choose a peer from the list provided by fleethosts. Both computers need Node.js and Tailscale. The code travels over SSH on standard input. Run the second command on the paired computer.

To see other computers in Loadout, choose **Link Tailscale** on a paired computer, then run the watcher on that computer with `sync --tailscale --watch`. The workspace can see up to 100 peer names, opaque identifiers and online status. IP addresses stay on the computer. Choose an online peer, run the suggested command on the computer that shared the list and confirm the peer before entering the pairing code. **Disconnect** clears the list and rejects late reports. This leaves Tailscale itself connected.

- Keep the watcher running for automatic updates. It polls every 30 seconds, backs off when offline and stops when the computer is removed. Use `sync` for one update.
- **Sync computers** requests a new revision from all paired watchers. Look for each computer to report the new revision.
- Add `--project .` to the sync command inside a trusted project to link instructions and MCP settings for Claude Code and Codex. See [project configuration](docs/guide.md#project-configuration) before using it. Sync without the flag to detach those project links.
- The CLI reports free memory and disk space. Add `--jobs` to share names of running fleetjobs projects for the job map. Doctor reads Loadsheet and MCP JSON reports locally in the browser.
- `status` prints the workspace and local path. Loadout uses `$XDG_DATA_HOME/loadout`, defaulting to `~/.local/share/loadout`. Keep its private config file safe. The workspace folder contains skills, scripts, instructions and connections.json.
- Skills are linked into `~/.agents/skills` and `~/.claude/skills`. Loadout keeps any existing conflicting file or link. A sync that needs attention returns exit code 2 and lists the paths. Move or back up your changes before syncing again.
- `unpair` disconnects the computer, removes the links Loadout created and keeps a backup in its data directory. Pair again to change workspaces. Removing a computer from the web app revokes access and leaves its existing files on disk.

## Add local pool accounts

Pool sign-in requires a stable CLIProxyAPI 8.x release (8.1.23 or later) running on `127.0.0.1:8317`. Set `LOADOUT_POOL_KEY_FILE` to a private management key file outside the synced library to enable the CLI command.

In a private terminal, run `loadout pool login claude` or `loadout pool login codex` and open the printed link on the same computer. Run the command again for each account you want to add. CLIProxyAPI handles the OAuth callback and stores the accounts locally.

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

Run `node scripts/update-connection-catalog.mjs` to refresh the public catalog from Executor. Review the changes to `public/executor-catalog.json` before committing. Standalone MCP endpoints are maintained separately in `app/utils/connection-catalog.ts`.

Set each provider's ID and secret together. Configure its callback at `/api/auth/callback/github` or `/api/auth/callback/google` on the deployment origin. For local device tests use `node cli/bin/loadout.mjs pair --server http://localhost:3000` with an isolated home directory. The Tailscale shortcut targets the hosted app.

```sh
pnpm lint
pnpm test
LOADOUT_LIVE=1 node --test test/import.test.ts
pnpm typecheck
LOADOUT_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build
```

Nuxt 5 and Nitro 3 use ViteHub Auth, Database, Comments, rate limits, Console and the Comark-based Markdown editor. Feedback goes to the project's Console comments. Development applies SQLite migrations at startup. Run `pnpm db:generate --name <change>` after a schema change. The initial migration also advances the workspace revision with SQLite triggers in the same statement as each edit.

The Cloudflare build requires `zip` and includes the CLI tarball and both plugin archives. Apply the D1 migrations for OAuth and workspace access before enabling the connector. Deploy from a pushed revision with the D1 binding and custom domain in nuxt.config.ts. Supply the auth secrets and ViteHub Console verification key through the deployment environment. Keep secrets out of Git and build artifacts. Check the signed-out API, OAuth callbacks and the Console connection after deployment.
