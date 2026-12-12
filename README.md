# Loadout

Give your agents the same skills and connections on all your computers.

Sign in to [Loadout](https://loadout.wordswithagents.com) with GitHub, Google or a passkey. Your account starts with Personal and Work. Use the workspace menu to create more. Each workspace belongs to one account and has its own library and computers.

## Publish a skill

Open **Skills → Add skill**. Write a task, paste a SKILL.md, upload files or preview a public source. Try `npm:@arcjet/skills` or `github:anthropics/skills/skills/pdf`. A website can share a skill index over HTTPS if it allows the browser to read it. Imports bring in the SKILL.md instructions only. Check the Source tab to review later changes.

Review a skill before publishing it. The editor offers visual and Markdown views. Every computer paired with that workspace receives every published skill. An offline computer fetches the latest version when sync resumes.

**Connections** shares MCP server addresses. Copy the configuration into your agent and sign in to the service there. Keep tokens and private keys out of the library, including the URLs. Scripts arrive as plain files. Instructions are saved alongside them for your project to reference.

## Pair a computer

Open **Computers → Pair computer**. Install Node.js 22.20 or newer. Run the command on that computer and enter the one-time code at the prompt. Codes expire in ten minutes.

```sh
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout pair
npx --yes --package=https://loadout.wordswithagents.com/loadout.tgz loadout sync --watch
```

You can also run the first command with `pair --tailscale` on a computer that already has trusted SSH access to the other one. Choose a peer from the list provided by fleethosts. Both computers need Node.js and Tailscale. The code travels over SSH on standard input. Run the second command on the paired computer.

- Keep the watcher running for automatic updates. It polls every 30 seconds, backs off when offline and stops when the computer is removed. Use `sync` for one update.
- The CLI reports free memory and disk space. Add `--jobs` to share names of running fleetjobs projects for the job map. Doctor reads Loadsheet and MCP JSON reports locally in the browser.
- `status` prints the workspace and local path. Loadout uses `$XDG_DATA_HOME/loadout`, defaulting to `~/.local/share/loadout`. Keep its private config file safe. The workspace folder contains skills, scripts, instructions and connections.json.
- Skills are linked into `~/.agents/skills` and `~/.claude/skills`. Loadout keeps any existing conflicting file or link. A sync that needs attention returns exit code 2 and lists the paths. Move or back up your changes before syncing again.
- `unpair` disconnects the computer, removes the links Loadout created and keeps a backup in its data directory. Pair again to change workspaces. Removing a computer from the web app revokes access and leaves its existing files on disk.

## Develop

Use Node.js 24.15 or newer and the pnpm version pinned in package.json. Set a fresh `BETTER_AUTH_SECRET` in .env. The dev server supports test accounts through Better Auth's email sign-up endpoint. Production uses social login and passkeys.

```sh
cp .env.example .env
openssl rand -base64 42
pnpm install
pnpm cli:pack
pnpm dev --host 127.0.0.1
```

Set each provider's ID and secret together. Configure its callback at `/api/auth/callback/github` or `/api/auth/callback/google` on the deployment origin. For local device tests use `node cli/bin/loadout.mjs pair --server http://localhost:3000` with an isolated home directory. The Tailscale shortcut targets the hosted app.

```sh
pnpm lint
pnpm test
LOADOUT_LIVE=1 node --test test/import.test.ts
pnpm typecheck
LOADOUT_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build
```

Nuxt 5 and Nitro 3 use ViteHub Auth, Database, Comments, rate limits, Console and the Comark-based Markdown editor. Feedback goes to the project's Console comments. Development applies SQLite migrations at startup. Run `pnpm db:generate --name <change>` after a schema change. The initial migration also advances the workspace revision with SQLite triggers in the same statement as each edit.

The Cloudflare build includes the CLI tarball. Deploy from a pushed revision with the D1 binding and custom domain in nuxt.config.ts. Supply the auth secrets and ViteHub Console verification key through the deployment environment. Keep secrets out of Git and build artifacts. Check the signed-out API, OAuth callbacks and the Console connection after deployment.
