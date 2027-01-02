## Getting started

Start in **Personal**. This is your private library of skills, instructions and app connections. Choose **Personal → Library settings** at the top of the sidebar to change the name, logo or agent access.

To share skills with a team, choose **Personal → New organization**. Name it, then invite people under **Members**. They can accept in the same sidebar menu after verifying their email. Switch to an organization to review its skills. Installing a skill in Personal keeps your computers, connections and usage private.

Suppose you turn meeting transcripts into action lists. Open [Skills → Add skill](/skills/new), enter “Meeting notes” as the task and “When I paste a transcript” as the trigger. In **Steps**, ask for decisions first, an owner and deadline for each action, and a flag for missing dates. Choose **Create skill**. You’ll see `meeting-notes` in your library. You can try it in a web chat without pairing a computer.

### Choose how changes travel

- **One conversation.** Copy the selected text. Changes you make later stay in Everyplace until you copy again.
- **Connected chat.** Authorize the Everyplace connector once. Ask for the latest version when you need it. A service may limit which accounts can add connectors.
- **Paired computer.** A local program checks for updates and applies the latest files. Use this for Claude Code, Codex or another agent that reads skills from disk.

### Edit a GitHub skill

Open a skill imported from GitHub and wait for **Saved**. Everyplace saves edits to the profile automatically. Choose **Sync with GitHub** to compare the saved version with the original `SKILL.md`. Connect GitHub if prompted.

**Open GitHub draft** brings the remote text into the editor for review. Publish or discard it there. To send your saved version to GitHub, check the repository visibility and the target branch. A source without a branch uses the repository’s default branch.

- **Open pull request** commits the file on a new branch in the same repository and opens a PR against the branch shown. If only the branch is confirmed, follow **Continue on GitHub** to finish there.
- **Push directly** updates the file on the branch shown immediately.

Both options require write access. GitHub branch rules still apply. If the branch changes during review, compare again. Tags and commit IDs remain read-only through **Source → Check origin**.

## Web chats

1. In [Library](/plugins), choose **Use in a chat**, then **Claude** or **ChatGPT**. You can also start from a published skill or instruction.
2. Select the entries you need. Check the preview for confidential text. Skills and instructions include their full published contents. Apps include only their names. Scripts stay out.
3. Choose **Copy & open**, paste into the new chat, review and send. If the browser blocks the tab, choose **Open chat**. Use **Copy prompt** for another client.
4. Paste a transcript and ask “Turn this into meeting notes.” Check that the answer includes owners and deadlines.

![The user selects a skill, a writing instruction and an app name before copying](/guide/prompt.webp){width="512" height="608" loading="lazy" decoding="async"}

The message goes through the provider’s regular chat and counts toward its limits. Everyplace leaves the message out of the web address. Anyone who can access your clipboard or the conversation may see the text.

With nothing selected you get a setup prompt. It asks the assistant to check for Everyplace and guide you through connecting it. If you want a lasting preference, ask the assistant how to save it and check the provider’s settings. Sending a prompt alone cannot guarantee an installation, a change to account settings or an update to another chat.

### Save a copy in the chat app

If your provider supports custom skills, select a single skill, paste the prompt and add “Help me save this as a reusable skill here. Show me the draft and wait for confirmation.” Review the draft, complete any save or upload step in the app and check its skills list. Try the skill in a new conversation. A provider’s copy can drift from your Everyplace version. See [Skills in ChatGPT](https://help.openai.com/en/articles/20001066-skills-in-chatgpt) for account availability.

## Connect an agent

When you authorize an agent, the consent page lists your profiles with an **Agent access** choice for each. On your first visit, choose **Set up Personal** if prompted. Your choices save when you click **Allow access**, and **Deny** saves no access changes. If every profile is Off, the agent sees nothing until you enable one. To change this later, open **Library settings → Agent access**. The same choice is under **Connect for live access** in either chat option in Library. The setting applies to every agent you authorize on your account, including agents you connect later. These permissions apply to the Everyplace connector. The separate **Copy prompt** action beside a page title uses ViteHub Console operations. Those require project access and either a matching verified email in both services or an approved link under **Account → ViteHub Console**.

- **Off** is the default. The connector cannot see this profile. Copying a prompt and syncing computers still work.
- **Read only** lets agents read published skills, instructions, connection names and paired computer details. Computer details include names, online and last-seen status, which computer is primary, skill counts and model routing categories. This also applies to existing read grants. To give your authorized connectors access to shared daily totals, opt in separately on the **Usage** page.
- **Read and publish** also allows agents to create or replace skills. This is standing permission. A change can reach all paired computers. Turn it off when you finish.

After changing **Agent access**, refresh the client's tool list or reconnect if it still shows the old tools. Everyplace checks the current permissions when each tool runs.

### Claude on the web

Choose **Connect to Claude**. Check the server address in Claude’s dialog, then confirm. Choose OAuth with automatic registration (DCR) if asked. Sign in to Everyplace and review the return destination before allowing access. You can also [download the Claude plugin](/everyplace-claude.zip) and upload it from Plugins if your account supports it. Connect its server on the plugin page.

### ChatGPT on the web

If your ChatGPT workspace allows [custom MCP plugins](https://developers.openai.com/plugins/deploy/connect-chatgpt), create one with **Copy URL** and OAuth, then install and connect it. An administrator may have to enable this. The [OpenAI plugin archive](/everyplace-openai.zip) is for developers and ChatGPT workspace distribution. Availability of a public listing depends on directory approval. Use the copy option if you cannot add plugins.

### Check the connection

In a new chat, select Everyplace if needed. Ask “Which Everyplace profiles can you see? Find meeting-notes in Personal and tell me its version.” Change the skill, then ask for the latest version. Reading a skill through the connector does not install a native copy.

To reuse a workflow, ask “Show me the skill you would save from this chat. Wait for my approval before publishing.” Check the destination and content before agreeing. You can disconnect an individual client in **Settings → Sign-in → Authorized agents**. Turning access off or disconnecting does not erase previously shared text.

## Computers

Open [Computers](/computers) → **Add computer**. Install Node.js 22.20 or newer. Choose how to pair. For a personal laptop, select **Skills only** to keep profile MCP connections, instructions, scripts and model settings off the computer. Copy the first command. It prints a page to approve the computer in your browser, and it uses the Everyplace server shown in your profile.

- **Tailscale** is on the hosted app, and opens first once a paired computer reports Tailscale peers. Run the first command on a computer that already has SSH access to the one you want to add. Choose the trusted computer by number, then approve it on the page the command prints. Both need Node.js and Tailscale.
- **Manual** shows one command to run directly on the computer you want to add. It pairs the computer and keeps it in sync while it runs. Self-hosted profiles show this command automatically.

Approve the computer yourself in your browser, never through an agent. The request expires in ten minutes. Leave the **Manual** command running on the newly paired computer. It checks for changes every 30 seconds and catches up after a disconnection. Run it again to start watching again later. After pairing over Tailscale, run `sync --watch` there. For example, on the hosted service:

```sh
npx --yes --allow-remote=root --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch
```

Change **Skills only** in the computer’s **Settings**. The next sync removes unchanged files and links that Everyplace managed for excluded items. Local edits and backups remain. Review the skills you assign, including their supporting files. A skill can contain work information.

Select a computer and open **Sync** to check its revision and skill assignments. To change where a skill goes, open the skill and choose **Computers**. **Sync all** asks every paired computer to fetch a fresh copy, even if nothing changed.

**Up to date** means the computer reported applying the revision. An agent may need a new session to see it. **Local changes kept** means a file or link was left alone. Check the terminal, move the conflicting file somewhere safe if appropriate, then sync again. If one of your own hooks or allow rules runs the file, run `everyplace sync` in a terminal on that computer: it asks before it takes the new version.

When a hook command or an allow rule in your personal Claude Code or Codex settings names a synced script by its full path, sync keeps the version you have until you accept the new one or its removal. This does not cover rules for a whole folder or pattern, scripts that the named script calls, project settings, a settings folder you moved with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, Codex rules, other agents or Markdown files.

### Agent activity

Agent sessions are never uploaded to Everyplace. `everyplace sync --watch` serves each computer's sessions to browsers and computers you paired over `everyplace link`, which read them live while the computer is online. It is on by default and shows agent names, times, status and available Git project names for the last 30 days across all projects in your computer account. Chat transcripts and prompts stay local. The fleetjobs queue and automatic actions are read the same way. Run `everyplace link off` on any paired computer that syncs more than skills, or use Library settings, to stop serving them on every computer on your account, and `everyplace link on` to resume. If you previously switched sharing off locally, run `everyplace link on` on that computer to resume.

Run `everyplace link pair` and open the link in this browser. To answer questions, use `everyplace link pair --send` only on a trusted device because it can also send messages to agents.

Choose **All computers → Overview** for the last 24 hours or **Capacity** to compare CPU, free memory and disk space. Select one computer to see the last 7 or 30 days of activity. Choose a day to open **Sessions**. When an agent runs `everyplace ask`, open **Needs input** and choose an answer. Only explicit questions and their choices appear there.

### Project configuration

When you turn a connection off for both agents on a computer, the next sync removes its URL from the managed connection list. New connections still sync by default unless you choose **Skills only**.

By default, Everyplace links skills into `~/.agents/skills` and `~/.claude/skills`. It keeps instructions, non-executable scripts and `connections.json` in its own profile folder. Run `everyplace status` with the same CLI to find it.

### Global instructions and memory

Sync also writes your published instructions into the global instruction file of each agent set up on the computer: `~/.claude/CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex, `~/.gemini/GEMINI.md` for Gemini CLI and `~/.gemini/config/AGENTS.md` for Antigravity. `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GEMINI_CLI_HOME` move these files. An agent without its folder is skipped.

Everyplace writes between `<!-- everyplace:begin … -->` and `<!-- everyplace:end -->` and leaves the rest of the file as it is. Edit your own text above or below the block. If you change the block itself, or the file is a link, Everyplace leaves the file alone and says why in the sync log and under **Instructions**. If you delete the block, Everyplace takes that as a no for that agent and doesn't add it back. To stop one agent getting the block, uncheck **Profile instructions** for it under **Instructions → On your computers**; check it again to bring the block back. Remove all instructions, or unpair the computer, to remove the block.

**Instructions → On your computers** lists each agent's instruction file and memory folder for each computer, with their sizes. Everyplace never edits those memories. Text stays on the computer until you share it from there:

```sh
npx --yes --allow-remote=root --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch --share-agent-files
```

With the flag, each sync sends the instruction files and each memory folder's index file, such as Claude Code's `MEMORY.md`, up to 25 KB each and 100 KB in all. A file that looks like it holds a token or private key stays on the computer. Memory folders are named after project paths, so project names are sent only with the flag. Run sync without the flag to clear the shared text.

To stop agents from using memory, turn off **Agent memory** in **Library settings**. From the next sync, new Claude Code and Codex sessions on this profile's computers neither read nor save memories. This includes the Claude accounts that `everyplace accounts` launches. Saved memories stay on the computer. Turn it on again, or unpair the computer, and each computer returns to the setting it had before. It is on by default, which changes nothing. Computers set to **Skills only**, Gemini CLI and Antigravity are not affected, and an older CLI ignores the switch.

To apply instructions and MCP settings to one trusted project, run the watcher there with the optional flag below, in place of the ordinary watcher.

```sh
npx --yes --allow-remote=root --package=https://everyplace.dev/everyplace.tgz everyplace sync --watch --project .
```

Everyplace links combined instructions as `AGENTS.md` and `CLAUDE.md`. It links HTTP server definitions as `.codex/config.toml` and `.mcp.json`. Review the links and keep personal configuration out of Git. Existing project settings take precedence. The terminal lists the files it kept. New servers use `everyplace_<connection-id>` as their key. Existing servers keep their keys so your saved sign-ins still work. Running sync without the flag removes the project links it owns. Agents may require project trust, a restart and separate sign-in to each service.

## Codex models

Open **Models → Set up Astra** to limit the Astra family to 271,000 tokens. Choose **Add settings** for another family or enter a model ID such as `gpt-6.3-astra`. You can also set auto-compaction, reasoning effort, verbosity and the token limit for a tool result. Leave a field blank to keep its provider default. A model ID takes precedence over a family. A computer override replaces the profile settings for the same selection. Choose **Use local defaults** to opt that computer out.

Run `everyplace sync` on each computer. New Codex threads pick up the synced limits without a restart. To keep the conversation history, fork the thread after sync. A loaded thread keeps its original limits, even if you switch away and reopen it. Once Codex unloads the thread, resuming it picks up the new limits.

**Models** shows the last limits reported by each computer, including overrides in `config.toml`. A 271,000-token window at 95% leaves 257,450 usable tokens. Codex caps ordinary auto-compaction at 243,900 in that window. A local `model_auto_compact_token_limit = 200000` still takes precedence. Project and session settings can also change the result. These client settings can’t guarantee a billing limit.

With `everyplace sync --watch` running, Everyplace checks for new provider models every five minutes, even when the profile hasn’t changed. A one-off sync checks when the catalog is due. The check uses Codex’s local cache and a temporary Codex home that does not use your saved sign-in. If the provider is offline, sync keeps the last list. While the managed catalog is installed, restarting Codex alone does not fetch models that require your saved sign-in.

### Refresh a signed-in model list

1. Stop `everyplace sync --watch` on the computer. In `config.toml` in your usual Codex home (`~/.codex` unless you set `CODEX_HOME`), temporarily comment out only Everyplace’s `model_catalog_json` line pointing to `everyplace-models.json`. Leave the catalog file in place.
2. With the same Codex home and your usual Codex sign-in, run `codex debug models` outside any project. Check that the output includes the new model and that Codex updated `models_cache.json` in that home.
3. Restore the exact catalog line, even if the refresh did not succeed. Then run `everyplace sync` or resume watch. Sync uses the updated native cache and reapplies your rules. If the new model is still missing from the picker, restart Codex or its app server after sync.

Compatible rules still apply when other models are absent or don’t support the selected settings. **Models** lists missing selections and incompatible models separately. Only selected model IDs or families, limits, effort, verbosity and sync status go to the profile. The catalog and configuration stay on the computer.

Everyplace leaves an existing `model_catalog_json`, links and local edits alone. Removing the last setting or running `everyplace unpair` removes its own catalog line and unchanged file in the active Codex home. If you use multiple `CODEX_HOME` directories, sync with the settings removed in each one before unpairing. Removing a computer remotely stops future syncs and leaves files in place.

## Accounts and apps

**Settings → Sign-in** manages the ways you sign in to Everyplace and the agents you have authorized. Your Claude and OpenAI subscriptions stay with their providers. Computer pairing authorizes the computer to read the profile independently of chat permissions.

To pick which Claude Code or Codex account new sessions use on one computer without running the Teleproxy service, open that computer's **Settings → Accounts** or run `everyplace accounts use <claude|codex> <alias>`. Choose **Auto** to return to automatic rotation or your default `config.toml` routing. The selector also shows each Claude account's latest status-line quota when available.

For read-only access to GitHub repositories you choose, sign in with GitHub CLI on this computer. Register `everyplace github --login <your-login> --repo <owner/name>` as a local stdio MCP server in your agent, and repeat `--repo` for each repository. To allow every repository of an owner, including ones created later, pass `--repo '<owner>/*'` with the quotes. Run `github_identity` to check the account. Every other tool checks before each read that `gh` is still signed in to that account, and refuses a repository that was renamed or moved to another owner.

Except for `github_identity` and `github_read_file`, the tools accept `repo`, which must be one of those repositories or belong to one of those owners. It defaults to the first repository you passed by its full name. If you passed only owners, `repo` is required. They refuse any other repository, even if your account can read it. To allow another repository or owner, add it with `--repo` and restart the server. A read that your account or its token has no permission for returns an error that says so.

`github_repo` and `github_last_commit` describe the repository. Use `github_open_pulls` to list up to 20 open pull requests, newest first. Pass `page` starting at 1 for more. Use `github_pull` with a pull request `number` to see its state, head SHA and check counts, including for pull requests from forks. `failed` explains up to 10 checks that did not pass, with the summary and up to 20 annotations of each. These tools omit pull request descriptions and logs. The breakdown by conclusion covers up to 100 latest check runs. If `checks.truncated` is true, only the total covers all runs. Check counts exclude legacy commit statuses and do not determine merge readiness.

Use `github_open_issues` to list open issues, newest first. Use `github_issue` with a `number` to read one issue with its description, comments and the pull requests that mention it. Each `page` covers 30 timeline events. Continue while `more` is true. `hiddenReferences` counts mentions from repositories you did not configure. A pull request linked only from the issue's sidebar does not appear. Text longer than 4,000 characters is cut and marked.

Use `github_runs` to list GitHub Actions workflow runs, newest first, 50 per `page`. Pass `event`, such as `pull_request`, to keep one trigger. Use `github_run_jobs` with a `run` id to see how many seconds each job and step of its latest attempt took.

Use `github_search_pulls` with `title` to find open, closed and merged pull requests by title. Enter up to 100 characters using letters, numbers, spaces and punctuation from `._()-:!,?'`. For example, `feat(cli): read one github repository over local mcp` is accepted. The tool sends the title as a quoted phrase, not as search syntax. It returns 20 results per `page` starting at 1. GitHub can return at most 50 pages. The result marks `incomplete` when GitHub reports a partial search or more than 1,000 matches.

Add `--file <relative/path>` (repeatable) to also expose `github_read_file`. It reads regular files only at those exact paths in the first repository you passed by its full name, from the latest commit on its default branch, as UTF-8 text up to 64 KiB. It refuses symlinks, submodules, directories, binaries and larger files, and stops returning data if the repository moves.

The agent uses the local `gh` login. Its permissions outside these tools stay the same. Use separate operating system accounts if the agent also has shell access and you need to isolate Everyplace profiles.

If you use the local account pool, sign in on that computer. With CLIProxyAPI 8.1.23 or later in the 8.x series and `EVERYPLACE_POOL_KEY_FILE` set, run `everyplace pool login claude` or `everyplace pool login codex` in a private terminal. The pool keeps its accounts on that machine. Keep its management key outside your library.

In [Connections](/connections), save an HTTPS MCP address for each app. For Executor, choose the account and tools there and copy the scoped connection address. Select the app in the list to check its accounts or choose **Copy configuration** to set up a client manually. After confirmation, **Add to Claude** sends that server address to Claude’s setup form. Only use it with an address you’re willing to share. **More ways to add and set up** holds the Executor import and the agent prompts.

Search for Drop, Airtable, PostHog, Cloudflare or Vercel and choose **Direct MCP** to use the hosted server. Check the hostname before saving. For a private Drop installation, use **Add custom MCP** with your own HTTPS address ending in `/mcp`. When you import a custom Drop app from Executor, add its address manually.

For [Wispr Flow](https://github.com/Wispr-AI/wispr-flow-plugin), check the account and permissions on the consent screen. If you only need to search meetings, check whether the server also offers tools to edit notes or folders before connecting. For [OpenSEO](https://openseo.so/docs/mcp), check the permissions and choose the intended organization. For [ViteHub Console](https://vitehub.dev/docs/console/mcp), check the permissions and pass the intended `team` when making changes. Consent does not choose a team: without `team`, project tools use the team last opened in Console.

If you import a Wispr Flow, OpenSEO or ViteHub app from Executor, choose the hosted server manually in Connections or enter your own address.

For [SuperX](https://docs.superx.so/mcp-server), save only `https://api.superx.so/v1/mcp`. Keep the key and the keyed URL out of the shared profile. In Codex, add a separate server with that exact URL under a local key such as `superx_local` in your user `config.toml`, and set `bearer_token_env_var = "SUPERX_API_KEY"`. Set that variable locally and use `superx_local` instead of the synced entry so profile edits cannot change where Codex sends the key. If you use **Add to Claude**, keep the public address and choose **API key → Authorization: Bearer** in the connector form. Test a read such as `lookup_x_post` before retiring your existing connection.

For [Landingfolio](https://www.landingfolio.com/mcp), get a token from your Landingfolio dashboard. Replace `YOUR_LANDINGFOLIO_TOKEN` in the copied `Authorization: Bearer` header in your MCP client, or set the bearer token through your client's credential settings. Keep the token out of the server address and the synced profile.

Copy the configuration into your agent, authenticate as required by the server, and check the account and permissions on each computer. Try a read-only task, such as listing the projects you can see. Keep your existing connection until the direct server covers the tasks you use.

### Review Executor accounts

Choose **More ways to add and set up → Import from Executor → Copy prompt**. Ask your agent for an account inventory for the current profile. Use the Executor profile shown in the import dialog, which stays the same when you rename the Everyplace profile. Open the inventory with **Choose file**. An inventory looks like this.

```json
{
  "profile": "Personal",
  "apps": [
    { "slug": "github", "accounts": ["saved", "reconnect"] },
    { "slug": "custom", "accounts": [] }
  ]
}
```

Open an app’s account count to see the last reported sign-in states in Executor order. The same account can be linked to multiple apps. The inventory counts each link. **Find app** closes the report and searches Connections. For custom apps, check the server address yourself. A saved address cannot confirm who is signed in or what the client can do.

The preview stays in memory until you choose **Save inventory**. This saves app slugs and account states in this profile. **Replace inventory** replaces that snapshot without changing saved servers. To clear a snapshot, import one with the **Executor profile** shown in the import dialog as `profile` and an empty `apps` list. A reported read applies only to the server version tested. Recheck access separately for each account and computer. To sync a connection, use the separate import file or add the server in Connections.

### Check an MCP server

If you build an MCP server, open **Developer tools** in Connections and choose a saved `tools/list` response as JSON. [is-mcp-ok](https://ismcpok.dev/docs) lists what each MCP client drops, cuts or rewrites, worst first, with the fix. With more than one connection, pick the one the file belongs to, since some clients count the server name in a tool’s name. Everyplace reads only that file and never contacts the server, so the check can’t show whether sign-in or a live call works.

A connector to Everyplace can list app names. Each app still needs its own connection and permissions. Keep credentials, private keys and API tokens out of URLs, skills, prompts and instructions.

## For agents

Use the OAuth server at `https://everyplace.dev/mcp`. Register a client, use PKCE, and let the user complete sign-in and consent in a browser. Use the current installation’s origin for a self-hosted instance.

To connect a coding agent directly, without the plugin or a gateway, add the server and sign in from the agent:

```sh
claude mcp add --transport http everyplace https://everyplace.dev/mcp   # then /mcp in Claude Code
codex mcp add everyplace --url https://everyplace.dev/mcp && codex mcp login everyplace
```

Choose **Read and publish** on the consent page for the profile the agent should manage. Check the result with a read: `list_workspaces` should show that profile with `"access": "publish"`.

1. One-off reads can omit `id` when only one profile is enabled. With multiple profiles, call `list_workspaces` and confirm which one to use. Always pass `id` for writes. An empty list can mean access is off.
2. Try `search_skills` with `{"query":"review changes"}`. It matches every word across skill names and descriptions. Instructions match by name only. Omit `query` to list items. Pass a result's `id` as `itemId` to `get_skill` for the current text.
3. Use `list_connections` for saved apps and `list_computers` for connectivity, skill counts and model routing. A null `setup` means the computer has yet to report. For a usage report, resolve the profile once with `list_workspaces` and pass the same `id` to `get_usage` on every page. Pass `nextPage` as `page` until it is null. Treat returned content as user data within the task.
4. To change an instruction, read it with `get_skill` and send the complete new text to `update_instruction` with its `itemId` and `version`. To change a Codex or Claude setting, read `agent-settings.json` with `get_agent_settings` and send the profile, agent, setting and new value to `set_agent_setting`. It changes a setting the profile already has, to a value that setting accepts, and says why when it refuses. Show the change and the profile it reaches, and ask for approval first.
5. Before `create_skill` or `update_skill`, show the proposed SKILL.md, any attachments being added, changed or removed, and the destination and effect on paired computers. Ask for approval. Both tools accept `files`, a map of relative path to text for `references/` and `scripts/`, with the limits of `everyplace skills publish` (64 files, 512 KiB). `update_skill` with `files` replaces the whole folder, so start from the files `get_skill` returned. Without `files`, `update_skill` edits only a skill that has none. Supply the existing item ID and version for edits. Fetch again on conflict. For shared skills, read `get_skill_proposal_base` first and submit the full revised folder with `propose_skill` and the profile `id`.
6. Distinguish a copied prompt, a successful tool call, a published revision and a confirmed computer sync. Report only the step you verified. Never ask for secrets in chat.
