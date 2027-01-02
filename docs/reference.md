# Everyplace reference

[Getting started](../README.md) · [Illustrated guide](https://everyplace.dev/docs)

- [Publish a skill](#publish-a-skill) · [Import from Executor](#import-from-executor) · [Use a web chat](#use-a-web-chat)
- [Pair a computer](#pair-a-computer) · [Share agent activity](#share-agent-activity) · [Work with an agent](#work-with-an-agent) · [Choose the primary computer](#choose-the-primary-computer)
- [Teleproxy](#teleproxy) · [Review agent usage](#review-agent-usage) · [See activity](#see-activity)
- [Develop](#develop) · [Publish release notes](#publish-release-notes) · [Deploy](#deploy) · [Self-host](#self-host)

This reference covers the repository version. The hosted app and CLI can differ. Use the commands shown in your profile for pairing and sync. Everyplace still recognizes older configuration keys, paths and commands.

## Profiles

Sign in to [Everyplace](https://everyplace.dev/dashboard) with GitHub, Google or a passkey. You start in **Personal**, your private profile. Other private profiles you already have, including Work, stay under **Private**.

Open the switcher at the top of the sidebar to [create an organization](organization-skills.md), accept an invitation or switch libraries. Organizations share skills. Each member chooses which releases to install and keeps their own computers, connections and usage private.

Open your account menu at the bottom for Settings, Documentation, Doctor, Feedback, What's new and the theme switch. Above it, open **Usage**, or **History** for every change to the profile: library edits, skill releases, computers, access, tasks and webhooks, with who made each one (you, an agent or a computer). Filter it by area, person, computer, dates or name; open a row to see what it recorded. Each library item shows its own history under **History** in its editor. Accounts with Teleproxy also see account changes, resets and hourly request counts there. Nothing is removed on its own; a profile keeps up to 25 GB, and at that size only request counts stop being recorded. Agents read the same history with `list_history` on the hosted connector, without Teleproxy events. Press ⌘K (Ctrl+K on Windows and Linux) or choose **Search** in the sidebar to find a page, computer, skill, connection, script or instruction in the current profile. Search also lets you switch profiles, add a computer or start a new library item. In **Settings → Appearance**, choose **System** to follow your device.

## Share a skill with your team

[Use the CLI](skill-releases.md) to publish a folder, invite a coworker, review changes and select a revision for each installation. The public catalog only includes releases you explicitly make public.

## From ChatGPT to Claude Code

Suppose ChatGPT helps you spot a bug in your checkout flow. Clicking twice could place two orders. Here’s how to make that check part of the next review in Claude Code.

### 1. Start in ChatGPT

In the conversation where you found the bug, ask for a reusable checklist.

> Turn this review into a short checklist for future checkout changes. Include double clicks and retries after a timeout. Leave out customer data and code from this conversation.

### 2. Save it in Everyplace

Sign in to [Everyplace](https://everyplace.dev) and choose **Personal**. Each profile has its own library and paired computers.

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
| A chat in Claude or ChatGPT | A copy of the skills and instructions you select, plus the names of selected apps. | In **Library**, choose **Use in a chat**, then **Claude** or **ChatGPT**. Review the selection, choose **Copy & open** and paste it into the chat. |
| An agent connected over MCP | The current published skills, instructions and app names in an authorized profile. | [Connect the agent](https://everyplace.dev/docs#connect-an-agent) and ask it to read the latest version. |
| Claude Code or Codex on a paired computer | Published skills on disk, plus instructions and MCP server addresses when you link a project. | [Pair the computer](#pair-a-computer) and run sync in your project. |

## Publish a skill

Open **Skills → Add skill**. Write a task, paste a SKILL.md, upload files or preview a public source. Try `npm:@arcjet/skills` or `github:anthropics/skills/skills/pdf`. A website can share a skill index over HTTPS if it allows the browser to read it. Imports bring in the SKILL.md instructions only. Check the Source tab to review later changes.

Review a skill before publishing it. The editor offers visual and Markdown views. Choose destinations in **Computers**. Shared skills start with no destinations. An offline computer fetches the latest version when sync resumes.

**Connections** shows your saved servers. Choose **Add custom MCP** to enter a name and HTTPS address. Search (⌘K) finds saved connections by name, and apps from the Executor catalog under **Add a connection**. Choose an app to add it, or choose **Find … in all apps** to list every matching app in Connections, filtered by category. If you don’t see your app, choose **Add custom MCP** at the end of the results; it starts with the name or address you searched for. Direct MCP apps have a prefilled address. For other apps, create a scoped connection in Executor and paste its MCP URL. Copy the configuration into your agent and sign in to the service there. Everyplace syncs the server address. Your Executor account and credentials stay with Executor. Keep tokens and private keys out of the library, including the URLs. Scripts arrive as plain files. Instructions are saved alongside them for your project to reference.

## Import from Executor

Choose **Import from Executor** during setup or in **Connections**. Copy the prompt into an agent that already has Executor access. The [migration skill](../skills/migrate-from-executor/SKILL.md) asks before checking the last 30 days of activity or reviewing skills and instructions. It writes a local `everyplace-executor.json` file.

Open that file in the import dialog. Check the permissions and text for each item before you select it. Everyplace builds the addresses from its direct server list and Executor connection IDs. For scopes marked `"selfHosted": true`, enter the installation’s HTTPS origin in the dialog. Use a separate file for each installation. If you use Executor’s default Docker address (`http://localhost:4400`), configure a reachable HTTPS origin for Executor and regenerate the import file. Everyplace cannot import or manually save HTTP connection addresses.

Invalid rows are skipped by position. Duplicate names or addresses block the batch. The browser sends only selected items to the profile. Reopen the file to pick up where you left off. Existing items stay untouched.

For each new server, copy its configuration from **Connections** into your agent and sign in. Check the account and try a familiar read-only task before disconnecting anything in Executor. A saved address still needs this check on each computer.

### Prefer verified reads

Your agents keep using Executor until you opt in. After importing the account inventory, set up the app's direct connection and try a read-only task through it. Check the account and permissions. In **Connections**, open the app and choose **Record verified read** beside the direct connection to confirm the successful test. A saved address or a tool list alone isn't a verification.

Once at least one app shows **Direct read verified**, open **Connections → More ways to add and set up → Prefer verified reads**. Choose the one computer it applies to and review the instruction before adding it. Everyplace saves it as `prefer-everyplace-reads.md` in Instructions and syncs it only to that computer's enabled agents. It doesn't add the preference to project instruction files.

The instruction names the computer ID that `everyplace status` prints and the profile's Executor profile. Agents read only the verified apps through Everyplace. Writes and every other app stay on Executor. Agents stop and report, without retrying elsewhere, when Everyplace denies the read, the connection uses another account or Executor profile, or the account is unclear. They never ask for wider access. When they fall back to Executor for a covered read, they state why: the connection is not configured, cannot be reached, or does not offer the read. If a connection is edited or its verification is removed, it drops out on the next sync. Open **Manage read preference** to remove the preference or choose **Update preference** after recording a new verification.

## Use a web chat

In **Library**, choose **Use in a chat**, then **Claude** or **ChatGPT**. Review the selected text and choose **Copy & open**. Paste and send it yourself. A prompt applies to that conversation. The link leaves the content out of the URL.

For current data, authorize the OAuth connector at `/mcp` and choose each profile's **Agent access** (Off, Read only, Read and publish) on the consent page. On your first visit, choose **Set up Personal** if prompted. **Allow access** saves the access choices; **Deny** saves none. You can change them later under **Library settings → Agent access**, or under **Connect for live access** in a profile's chat setup. Changes in Library settings save immediately, separate from name and logo edits.

Read access includes published skills, instructions, app names, paired computer details and shared daily usage totals when separately enabled. When exactly one profile is enabled, one-off reads can omit `id`. Otherwise, call `list_workspaces` to choose one. Writes always require an explicit profile `id`. Publishing lets authorized agents create skills, edit owned skills and set profile and computer images with `set_workspace_logo` and `set_computer_icon`. Both accept PNG data URLs up to 65,536 characters or `null` to reset. They can also replace the text of an instruction with `update_instruction`, read `agent-settings.json` with `get_agent_settings` and change one of its values with `set_agent_setting`. That tool only changes a setting the profile already has, among those `everyplace settings` applies, so a computer keeps applying the profile. With approval, `set_history_retention` can extend the [history minimum](#follow-agent-preferences) across enrolled computers. Other scripts stay closed to agents. For a shared skill, read `get_skill_proposal_base` and submit the complete edited folder with `propose_skill`. `create_skill` and `update_skill` take an optional `files` map of relative path to text, checked like `everyplace skills publish` (64 files, 512 KiB, no `..`, absolute paths or private content), and `get_skill` returns the files, so an agent can publish and round-trip a whole skill folder without a skills token. `get_skill` and `get_skill_proposal_base` leave out the content of a `design-sheet.html` at the top of the folder and name it under `omitted`. An update or proposal without that file keeps the saved one. Each authorized connector can read every profile you enable, including profiles enabled later. Access is off by default. Disconnect clients in Settings → Sign-in. ViteHub Console operations have their own sign-in and authorization. The [plugin skill](../plugins/everyplace/skills/everyplace/SKILL.md) describes the approval and version checks agents should use.

The repository includes Claude and Codex marketplace manifests and plugin sources under `plugins/everyplace`. The plugin connects to the hosted Everyplace server and includes two skills: Everyplace and [design-sheet](../plugins/everyplace/skills/design-sheet/SKILL.md), which draws a design system as one HTML page that shows what is missing or contradictory. A client without the plugin finds design-sheet with `search_skills`. Add app-specific skills to your profile library. Web clients may require administrator approval or restrict plugin installation.

## Pair a computer

Open **Computers → Add computer**. Use Node.js 22.20 or newer. Choose **Skills only** if needed, then copy the first command and run it: it prints a page to open and shows a code. Check that the page shows the same code, choose the profile and approve.

**Skills only** limits the server response to assigned skills and their supporting files, starting with the first sync. It excludes MCP connections, instructions, standalone scripts and model settings even with `--project`. Review the skills themselves for sensitive content. Usage sharing and separately authorized OAuth clients have independent permissions.

- Use `everyplace pair --skills-only`, choose **Skills only** on the approval page, or run `everyplace sync --skills-only` on an existing computer. A skills-only approval holds even if the CLI omits the flag. Future syncs and background services keep the restriction. Check the last applied mode with `everyplace status`.
- Change the mode in **Computers → Settings → Skills only**. On the next sync Everyplace removes unchanged managed files and links for excluded items. Local edits, backups and manually configured servers remain. Previously applied agent preferences stay in place but no longer receive updates. Turning the setting off resumes the previous assignments and sends profile connection URLs again.
- The OAuth MCP tool `list_computers` reports `skillsOnly`. With owner access, use the ViteHub CLI or Console MCP operation `everyplace.sync-scope` with `id`, `machineId` and `skillsOnly`. Confirm the computer and the change before writing.

- **Tailscale** is on the hosted app, and opens first once a paired computer reports Tailscale peers. Run `everyplace pair --tailscale` on a computer with trusted SSH access to the other one. Choose the computer to add by number, then open the page it prints and approve that computer. The other computer gets the request over SSH on standard input (`everyplace pair --device-code-stdin`) and claims its own token. Both need Node.js and Tailscale. The initiating computer needs OpenSSH 8.7 or newer.
- **Manual** pairs the computer you’re on. Run the displayed `everyplace pair --server <url> --watch --profile <id>` command there, open the page it prints and approve it. The command then keeps running and keeps the computer in sync. When the computer is already paired with that profile, the command pairs nothing and keeps it in sync again. The computer receives its own token, never a session of your account. Self-hosted profiles use this method.
- **Take over another manager's skill links** with `everyplace sync --adopt-links-from <folder>`. Repeat it for each folder. A skill link that points into one of them is replaced with Everyplace's, and the old target is saved in `adopted-links.json` in the data folder. Regular folders and links elsewhere are left alone. `everyplace unpair` puts the old links back. Computers with `~/.gemini` also get skills in `~/.gemini/config/skills` for Antigravity, which follows the Codex setting. `everyplace status` counts the skills in each agent folder.
  For skills with required local files, pass `--sidecars-from <folder>` in the same command. Everyplace leaves Antigravity's other skill folders (`~/.gemini/antigravity-cli/skills` and `~/.gemini/skills`) untouched; same-name skills there can still take precedence.

Approve the computer within ten minutes. Choose one watcher for the newly paired computer:

- **Foreground:** Leave the **Manual** command running, and run it again to start watching again later. After pairing over Tailscale, run `everyplace sync --watch` on that computer.
- **Background (Linux or macOS):** Instead of a foreground watcher, run `everyplace service install --name <name>`. Stop an existing foreground watcher with Ctrl+C before installing, and repeat any `--adopt-links-from <folder>` options when installing. If you also need to import required local files, first run a one-time `sync` with `--sidecars-from` and `--adopt-links-from` without `--watch`.

On Linux, the installer writes `~/.config/systemd/user/everyplace-<name>.service` (under `$XDG_CONFIG_HOME` if set) and runs `systemctl --user enable --now`. On macOS, it writes `~/Library/LaunchAgents/dev.everyplace.<name>.plist` and enables the label before bootstrapping it. Both launch `sync --watch --interval 90` directly with the Node.js and CLI paths used at install time, so use a stable installation rather than `npx`.

Use `--data <dir>` to select the pairing's data folder (`EVERYPLACE_HOME`), `--home <dir>` to set the watcher's `HOME`, and `--interval <seconds>` to change the polling interval. Use `--dry-run` to print the definition without writing it. `everyplace service status --name <name>` checks whether the definition exists and the unit is active on Linux or the agent is loaded on macOS. A loaded agent isn't necessarily running, and neither check verifies successful sync. Run `everyplace service uninstall --name <name>` to stop and remove the service before switching back to a foreground watcher. On macOS, pass the same `--label` to status or uninstall if you overrode it at install time. Run install again to update the definition.

When switching watchers, keep the same home and pairing data folder, and repeat any `--adopt-links-from <folder>` options. If the service used `--home <dir>`, set `HOME` to that same directory for the foreground command so sync keeps managing links in that home. Set `EVERYPLACE_HOME` to the same data directory the service used.

If you use `npx`, replace `everyplace` in the examples with the full command prefix shown in your profile. It includes `--allow-remote=root` because npm 12 refuses to run a package from a URL without it. Some npm 11 versions do not know the option and print a warning you can ignore. Run `everyplace --help` to see which commands your version supports.

The offline archive at `/everyplace.tgz` installs as `everyplace` and matches the server that serves it. The `everyplace` package on npm can be older than the server and unable to pair with it.

To list peers in the app, select a paired computer and choose **Settings → Link Tailscale**. Peer sharing uses a foreground watcher; the background service does not share peers. Before running `everyplace sync --tailscale --watch` on that computer, stop any existing foreground watcher with Ctrl+C or uninstall the background service with `everyplace service uninstall --name <name>` (include `--label` on macOS if you set a custom label). Carry over the old watcher's `HOME`, `EVERYPLACE_HOME` and any `--adopt-links-from <folder>` options as described above. The profile sees up to 100 peer names, opaque identifiers and online status. IP addresses stay on the computer. On the hosted app, select an online peer, run the suggested command on the computer that shared the list and confirm the peer before entering the code. **Disconnect** clears the list and leaves Tailscale connected.

- Keep the watcher running for automatic updates. It polls every 30 seconds, backs off when offline and stops when the computer is removed. Use `sync` for one update.
- **Sync → Sync all** requests a fresh copy on every paired computer. Select a computer and open **Sync** to check its status and skill assignments.
- Add `--project .` to the sync command inside a trusted project to link instructions and MCP settings for Claude Code and Codex. See [project configuration](guide.md#project-configuration) before using it. Sync without the flag to detach those project links.
- **All computers → Capacity** compares the last reported CPU use, free memory and disk space, even for offline computers, with the busiest CPU and the least free memory of the last 24 hours. Add `--jobs` to share names of running fleetjobs projects for the job map.
- Each sync also reports the computer's setup for the MCP tool `list_computers`: how many skills in each available agent folder (Claude Code, Codex and Antigravity) come from Everyplace or from elsewhere, and whether Claude Code and Codex use Teleproxy on port 8318, another local proxy, a remote proxy or the default endpoint. Claude Code uses `ANTHROPIC_BASE_URL` from `settings.json` or the environment. Codex uses `openai_base_url` for its built-in OpenAI provider or the selected custom provider's `base_url` from `config.toml`. Routing detection respects `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Only counts and category names leave the computer, never URLs, hostnames or tokens.
- `status` prints the profile and local path. New installations use `$XDG_DATA_HOME/everyplace`, defaulting to `~/.local/share/everyplace`. Existing pairings keep their original data directory. Set `EVERYPLACE_HOME` to override it. Keep its private config file safe. The profile folder contains skills, scripts, instructions and connections.json.
- Published instructions go into a marked block of each installed agent's global instruction file, such as `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Text outside the block stays yours. Add `--share-agent-files` to show those files and each agent's memory index in **Instructions**. See [global instructions and memory](guide.md#global-instructions-and-memory).
- Skills are linked into `~/.agents/skills` and `~/.claude/skills`. Everyplace keeps any existing conflicting file or link. A sync that needs attention returns exit code 2 and lists the paths. Move or back up your changes before syncing again.
- `unpair` disconnects the computer, removes the links Everyplace created and keeps a backup in its data directory. Pair again to change profiles. Removing a computer from the web app revokes access and leaves its existing files on disk.

## Fleetjobs

On a paired computer with [fleetjobs](https://fleetjobs.wordswithagents.com) installed, **Computers → Jobs** reads the queue live over `everyplace link`, as sessions are read. Nothing is uploaded, so jobs show only while the computer is online and paired with this browser. The same `everyplace link on|off` switch controls it. `--jobs` is separate and shares only running project names.

**Computers → Jobs** shows up to 100 queued and running jobs per computer and the 20 most recent results. **Usage → Jobs** compares average queue and run times by UTC day for the past seven days, including today. Select Heavy or Light to see that lane. Jobs that never started are counted separately. Remote attempts and retries count once per job.

The link method `jobs.report` reads `fj status --json` and the current and rotated fleetjobs logs for this OS account, including jobs from before pairing. It returns project folder names, lanes, timings, outcomes, local or remote placement and retry counts, and `report: null` when fleetjobs is not installed. Commands, output, environment variables, full paths and remote host names stay on the computer.

## Automatic actions

Everyplace records each thing it does on a computer without being asked, such as reviving or parking a thread, switching a Claude or Codex account, warming a weekly quota or running a webhook. Each action goes into `actions.db` in the CLI data directory with its kind, actor, cause, outcome and time. The local store always works and needs no pairing. Read it with `everyplace actions` (`--kind`, `--subject`, `--after`, `--before`, `--limit`, `--json`) or add `--actions` to `everyplace mcp` to expose `get_my_actions`. Both can show local detail.

**Computers → Actions** reads the last 30 days live over `everyplace link` through the link method `actions.list` (`{ limit }`, up to 200 per computer), newest first, for one computer or all of them. Nothing is uploaded. Readers get the kind, actor, cause, outcome, times, parent action, the project name when the action records one, and a subject hashed with the pairing key. Thread titles, prompts, paths, error text and other detail stay local.

## Start agent sessions from webhooks

A webhook turns an HTTP request into an agent session on one of your paired computers. Create one in **Webhooks**, or with the `everyplace.create-webhook` operation, and write a prompt. Provider and model, project and computer are optional. Without a provider and model the computer uses its own default: T3's, or the first of Claude Code and Codex that is signed in. Without a project the session works in the `tasks` folder of the CLI data directory, which T3 lists as a project called Everyplace. Name a project when the work is about its code. Without a computer, any computer with quota can take it. Everyplace shows the URL once, at creation. It ends in a secret token, so treat it like a password. **New URL** replaces the token.

Send a `POST` with a body up to 64 KiB. Everyplace answers `202` with a delivery id, then keeps the delivery until a computer picks it up. Other answers: `200` for a duplicate or a request your filters left out, `401` for a bad signature, `410` for a disabled webhook, `429` when the webhook reached its runs per hour, `404` for a wrong id or token and `413` for a larger body. Every delivery except a wrong token is listed under the webhook with its outcome. Deliveries are kept for 14 days.

To verify a signature, choose a header, `hex` or `base64`, and a prefix. For GitHub, use `x-hub-signature-256`, `hex` and `sha256=`. Everyplace has to read the signing secret to check it, so it stores the secret unencrypted in its database and never shows it again. Use a secret that only signs this webhook.

The prompt is saved as written. Pick which values of the request the agent should see with `fields`, such as `title` from `body.pull_request.title` or `event` from `header.x-github-event`. Without fields the agent sees the whole body. The CLI adds those values after your prompt inside a block that tells the agent they are untrusted data, and passes everything on stdin, never in a command line.

A computer runs webhooks only after you run `everyplace webhooks enable` on it, and only while `everyplace sync --watch` runs, such as the installed service. It starts a session on its next poll, so expect a delay of up to the poll interval (90 seconds for the service). With T3 installed the session is a T3 thread. Without T3 it runs `claude -p` or `codex exec` in the project folder, which must be a path on that computer, and records the session id, but model options and worktrees need T3. T3 doesn't pick those sessions up on its own. It looks for outside sessions only when you open its import flow, in folders of its projects and in the Claude or Codex config folder it uses.

Turning webhooks on covers the current pairing only. After you unpair and pair again, run `everyplace webhooks enable` again.

To keep one session per GitHub pull request, pin a signed webhook to this computer and set its replay key to `{{header.x-github-delivery}}`. Use the full GitHub payload, or map `repository` to `body.repository.full_name` and `number` to `body.pull_request.number`. For issue comments on pull requests, use the full payload. Use a project id with T3 and a project folder with Claude Code or Codex.

Run `everyplace webhooks enable --reuse-pr <webhook-id>` on that computer. Repeat the flag for each webhook you trust. This replaces the previous selection. Each delivery goes to the session for that webhook, project, runner, repository and PR number. Requests without a verified PR identity fail for the selected webhooks. A T3 thread that changed or needs input stops automatic reuse. Check the last delivery and the session before running the enable command again to start fresh. Plain `everyplace webhooks enable` restores separate sessions for every request.

Everyplace passes no permission settings to the agent. A T3 thread starts in T3's default mode, and `claude` and `codex` use the permissions configured on the computer. Nobody watches the session start, and marking request values as untrusted lowers the risk of prompt injection without removing it. Before you enable webhooks, check what those defaults allow.

If Teleproxy reports no quota for the provider, the delivery waits and runs once quota is back, unless it is older than the webhook's maximum age (one hour by default). A computer that claims a delivery and doesn't report within 10 minutes loses it to the next computer. Each run is recorded in the local action log.

### Scheduled tasks

A scheduled task runs a saved prompt on a schedule instead of on a request. Create one with the `everyplace.create-task` operation. It takes the same prompt and optional provider, model, project and computer as a webhook, plus a schedule: `{ "every": "day", "at": "09:00", "days": [1, 2, 3, 4, 5], "timeZone": "Europe/Madrid" }`. `every` is `hour`, `6h`, `day` or `week`. `at` and `days` apply to `day` and `week`, and days count from 0 for Sunday. The time follows the time zone's clock through daylight saving changes. A time that a change skips runs at the next valid minute, and a time that happens twice runs once.

A task has no URL. A run starts when a computer that can run it syncs: one that ran `everyplace webhooks enable` and has the agent and quota for the task's provider, or any signed-in agent when the task names none. The new task and new webhook forms say so when no computer is ready. A CLI too old to report whether it is ready only takes work that names a provider, model and project. Other computers leave the task alone. Each slot runs at most once, even when two computers sync together. After a long gap, such as a weekend with every such computer off, a task runs once and then waits for its next slot. A paused task resumes from its next slot after now. `everyplace.run-task` runs it once without changing the schedule.

## Reach agent sessions from another device

`everyplace link` lets a device you pair, such as a phone or a browser tab, list this computer's Claude Code, Codex and T3 sessions from the last seven days, watch one as it runs and, if you allow it, send it a message.

Run `everyplace link serve` and keep it running. It listens on loopback at port 18477 (`--port` changes it) and, when Tailscale is up, publishes the same address to your tailnet with `tailscale serve` on port 443 (`--tailscale-port` picks another, `--no-tailscale` skips it). Serve stops if another `tailscale serve` mapping already holds that port. Only pages on the Everyplace site may call it. Add `--origin` once for each other page that may, either `http://localhost:<port>` or an exact `https://` origin with no path, such as a development server on your tailnet. A page from an allowed origin still needs a pairing link before it can read anything.

While serve runs, these commands manage devices:

- `everyplace link pair` prints a one-time link. Open it on the device within five minutes (`--ttl <seconds>` changes that). The page asks before it pairs, so a link someone else sends you pairs nothing by itself. It works once, and `--label <name>` names the device. The device can list sessions and read their transcripts.
- `everyplace link pair --send` also lets the device send a message to a session. Everyplace hands the text to T3 for a T3 thread. For any other Claude Code or Codex session it runs `claude -p --resume` or `codex exec resume` in the session's folder, with the permissions configured on this computer, and nobody approves the turn. A session of a Teleproxy account runs through that account's launcher, or through the pool's launcher when its accounts share one transcripts folder. Give `--send` only to devices you would let type into your terminal.
- Devices paired with `everyplace link pair` can also read the Teleproxy quota history. `teleproxy share` writes one reading per account and hour, and an event each time a reset is granted, spent or expired, to `teleproxy-history.sqlite` in the Everyplace data folder on the primary. Hourly rows are kept 90 days, then one row per day for two years, and events stay. The file never leaves the computer; the Teleproxy page's History tab reads it through `everyplace link serve`.
- `everyplace link pair --drop` also lets the device connect this computer to a Drop from the browser (see below). It combines with `--send`. Connecting gives this computer lasting access to act on messages from that Drop, and the access outlives the paired device, so neither the default pairing nor `--send` can do it. Give `--drop` only to a browser you trust.
- `everyplace link list` shows paired devices with their permissions and when each was last seen, and links that are not used yet.
- `everyplace link revoke <id>` takes a device or a pending link back. A connected device is cut off at once.

Chrome asks once whether `everyplace.dev` may reach devices on your local network. Choose **Allow**, because loopback and Tailscale addresses count as local. A tunnel doesn't need it.

A paired device can also read the history this computer keeps locally, such as its automatic actions. Everyplace pages use this to read history from the profile's [primary computer](#choose-the-primary-computer).

A paired device stays paired for 30 days. Its key never leaves the device, so a copied token is useless on its own.

A Claude Code session that is open in a terminal still takes a message from a device, but that terminal doesn't show it. The page warns about this before you send.

`/link?session=<id>` opens one session, such as `claude:<id>` or `codex:<id>`, from a link in another app. The page shows the computer, the project and the command that resumes it in a terminal. A session the computer no longer lists, after seven days, says so. A T3 thread id, `t3:<thread>` or `t3-thread://v2/<environment>/<thread>`, opens the Claude Code or Codex session that the thread's latest run uses. The computer finds it and tells only the paired device.

### Show a session inside Drop

`/link/embed?session=<id>` is a read-only live view of one session for Drop to frame. It has no composer, session list or trace. It is the only Everyplace page another site may frame, and only an origin in `NUXT_PUBLIC_LINK_EMBED_ORIGINS` may do it (space separated, default `https://drop.vitehub.dev`). The page is public because a frame gets no Everyplace cookies. It holds no data and makes no Everyplace API call. It reads only from a computer that this frame paired with. Its storage is separate from the main site's, so the first time it asks for a pairing link.

Chrome reaches loopback and Tailscale addresses from a frame only when the parent delegates the local network permission. Frame it with:

```html
<iframe src="https://everyplace.dev/link/embed?session=claude:<id>" allow="local-network-access; local-network; loopback-network"></iframe>
```

The frame posts `{ type: "everyplace:link-embed", state, height }` to the allowed origin whenever its state or height changes. `state` is `unpaired` (including a blocked pairing), `live` (connected and the session was found), `working` (looking up the session, waiting for a retry or reconnecting) or `gone`. `height` is the content height in pixels. Nothing from the session is in the message. The first message comes once the frame has read the pairings it stored, so a paired frame starts at `working`, never `unpaired`.

### Reach this computer through a tunnel

If the watcher already hosts the link, stop the foreground watcher or uninstall its background service first. Start `everyplace link serve --tunnel quick` and leave it running, then restart the watcher or reinstall the service. The watcher leaves the existing host in charge of activity.

Loopback and Tailscale keep the traffic between the device and this computer. To reach it from anywhere, add `--tunnel quick` or `--tunnel managed` to `serve`. Serve then opens a second listener and publishes it through Cloudflare. If the tunnel fails, serve keeps running without it.

Everyplace's servers never create a tunnel for you, and no tunnel runs on anyone else's Cloudflare account. You have three routes:

- Tailscale is the default and needs no tunnel.
- `quick` needs no account. Its address on `trycloudflare.com` changes each time the tunnel restarts. A connected device learns the new address; one that was away needs loopback, Tailscale or a new pairing.
- `managed` keeps one address, always on your own Cloudflare account. Either bring a tunnel you made yourself, or let serve make one with your API token.

To bring your own tunnel, set `EVERYPLACE_LINK_TUNNEL_HOSTNAME` to its public hostname and `EVERYPLACE_LINK_TUNNEL_TOKEN` to its connector token. Set the hostname without a scheme, as in `tunnel.example`. Set both or neither: one without the other stops serve and names the missing one. If the Cloudflare variables below are also set, serve still runs your own tunnel and ignores them. Serve then runs the connector with them and never calls the Cloudflare API. The token is never logged or written to disk.

To let serve make the tunnel, set `EVERYPLACE_LINK_CF_ACCOUNT_ID`, `EVERYPLACE_LINK_CF_ZONE_ID`, `EVERYPLACE_LINK_CF_API_TOKEN` and `EVERYPLACE_LINK_CF_BASE_DOMAIN`. The API token is never written to disk. Stop serve and run `everyplace link tunnel release` to delete the tunnel and its DNS record. A tunnel of your own is never deleted.

Cloudflare ends TLS for a tunnel, so it sees request paths, sizes, timing and the device's session id. Transcripts, messages, pairing secrets and tokens are encrypted between the device and this computer before they reach Cloudflare.

### Wake sessions from Drop

When someone comments on a drop, answers a decision on an Inbox card or presses a page button, or the owner writes in the Agent panel, Drop adds an event to its owner's agent feed. While `everyplace link serve` runs, it can read that feed and wake the agent session the event names on this computer. The feed is for Drop admins, and it is off until you turn it on:

Connect in the browser or in a terminal. The browser comes first:

- On the computer itself, in Drop's Agents page, press **Connect with Everyplace** and choose **This computer**. It opens `http://127.0.0.1:18478/drop/connect?origin=<your Drop>`, a page serve answers only on loopback (`--connect-port` moves it, and Drop's button then misses it). The page shows the full Drop address and this computer's name, notes when the computer is already connected to that Drop (connecting again replaces its sign-in), and asks before it does anything. Other Drops stay connected. **Connect**, with a box for whether Drop may start new sessions, signs in to Drop in the same browser and turns the reader on, exactly like the next way, with no pairing and no terminal. The page needs no permission: it answers only a browser on this computer at `127.0.0.1`, run by the same user as serve, and connects only on a POST from the page itself carrying the one-time token it was shown and a ticked box saying you trust that Drop, so another site that sends you there connects nothing. Serve checks who opened the page from the connection's owner, on Linux in `/proc/net` and on macOS with `lsof`. On other systems it can't check, so the page connects nothing there and points to `everyplace drop connect`. If another program holds the port, serve says so when it starts: Drop's button would then open that program's page, so connect another way. It warns, but does not refuse, a Drop other than `https://drop.vitehub.dev`, because people run their own Drops and an allowlist would need a terminal to edit. If serve is not running, the address does not load: start Everyplace and press **Connect** again. On a computer where other people have accounts, use this way only while your serve is running, or use another way: while it is off, another account could answer at that port with a page that looks the same and send you to Drop's sign-in for itself.
- On another computer, press **Connect with Everyplace** and choose **Another computer**. It opens `https://everyplace.dev/link/drop?origin=<your Drop>`. Pick a computer paired with `everyplace link pair --drop` (the page shows the command and a field for the link when there is none), read which Drop it will connect to and what that lets the computer do, choose whether Drop may start new sessions, and press **Connect**. The computer signs in to Drop, saves the token and turns the reader on, with starting sessions set as you chose for that Drop only. If the computer is already connected to that Drop, the page says so and connecting again replaces its sign-in. Other Drops stay connected. For any Drop other than `https://drop.vitehub.dev` the page warns that whoever runs it can send messages to agents on this computer. The computer checks the address again, keeps the sign-in secrets in memory, allows one pending sign-in for 10 minutes and tells the page only status words, never a token.
- `everyplace drop connect` signs in to Drop in a terminal (`--origin <url>` picks another Drop than `https://drop.vitehub.dev`). Open the address it prints in any browser. On another device, paste back the address the browser ended on, even if the page did not load. Connecting adds that Drop: one computer can connect to several Drops, or other apps that support Everyplace Connect, each with its own sign-in and reader. The sign-in only opens the agent feed. Its tokens stay in a file only you can read in the Everyplace data folder, and Everyplace refreshes them on its own. The browser way does this for you.
- `everyplace drop enable` turns the reader on, and `everyplace drop disable` turns it off. Serve checks this on every read, so neither needs a restart. When more than one Drop is connected, pass `--origin <url>` to `enable`, `disable` and `disconnect`.
- `everyplace drop status` shows each connected Drop, whether its reader is on, whether it may start sessions, the last successful check and the last error.

An event holds ids only: the drop, its version, the comment, message, decision or button, and the session. Serve sends the session a short message with those ids, and the session reads the rest in Drop with its own Drop tools. Serve tells Drop whether the session got it, is busy, is gone or could not be reached, and tells it once more when the woken turn ends. A Claude Code or Codex session takes one turn at a time: a message for one that is still running a turn serve started waits, in order, in that Drop's `queue.json`, and goes out when that turn ends, even after a restart, unless it was cancelled in Drop meanwhile. The same file keeps each woken turn's process id until Drop hears that the turn ended, so a restart still reports the end, and a turn whose process outlived serve keeps its session busy. A session you are typing into in a terminal does not count as busy, and one that can't take messages at all, such as a read-only session, counts as gone. A failed wake is tried again each minute for ten minutes. When a private message, a button press or **Start a session**, which only the drop's owner can cause, runs a plain Claude Code turn, that one turn may call the Everyplace tools `search`, `execute`, `write` and `skills` without asking, so it can read the drop and reply. It gets no other tool and no change of permission mode. Comments and decision answers, which other people can cause, and messages from paired devices never carry this allowance. Such a turn can still read what other people wrote in the drop, so your Everyplace grants are the limit on what it can change. Message text never reaches this computer's logs or files. Drop sees this computer's name, a random id this computer keeps so two computers with one name stay apart, when it last read the feed, when serve stopped, and whether this computer lets it start sessions right now. When serve stops cleanly it tells Drop, which shows the computer offline at once; it waits at most 2 seconds for Drop to answer.

When an event names no session, a resolver can pick one. Set it with `everyplace drop enable --resolver <command>` and remove it with `--no-resolver`. Everyplace runs the command with `{"op":"lookup","drop":"<drop id>"}` on stdin and waits up to 10 seconds for `{"session":"<id>"}` on stdout, where the id looks like `claude:<id>`, `codex:<id>` or `t3:<thread>`. Any other output or a non-zero exit means no session. The command gets no arguments, so wrap a longer command line in a script.

After connecting, run `everyplace drop enable --reuse-sessions` to remember the last confirmed comment session for each drop and project on this computer. An explicit session or a configured resolver takes precedence. Decisions and private messages still follow their own targets. Use `--no-reuse-sessions` to stop remembering sessions. Reconnecting, changing the resolver or disabling the reader clears this permission. If a delivery is uncertain, check the session before re-enabling reuse.

When a drop's session is gone, its owner can press **Start a session** in Drop and pick a T3 project or a folder on this computer. Serve then starts one new session there, with a first message that holds the drop and version ids and asks the session to read the drop and its Agent thread with its Drop tools. Drop stores the new session as the one responsible for the drop. Starting sessions is off by default. Once you allow it, the connected Drop can request new sessions without further confirmation on this computer.

- `everyplace drop enable --allow-start` turns it on for that Drop, and `--no-allow-start` turns it off. Each connected Drop has its own setting.
- `--start-provider <name>` and `--start-model <name>` pick the provider and model. An empty value clears one. Without them, Serve uses T3 when it is installed, otherwise Claude Code, otherwise Codex, and the tool picks its own model. With T3 and no provider or model set, a project that has a default model uses it, and otherwise the new session takes the provider and model of the project's newest thread. T3 needs a model when you set a provider.
- With T3, a project can be a name: the project's title, or the `owner/repo` of its git remote. Only an exact match counts, and nothing starts when no project or more than one matches. Without T3, the project must be a folder. A path must always be an existing folder.

Serve runs one start at a time and at most 6 in an hour. A start that fails is not tried again, because it may have half run. `everyplace drop status` shows whether starting is on and the last reason a start did not run, including the reason the tool gave when it failed. That reason stays on this computer. Drop only learns that the start failed.

If Drop no longer accepts the sign-in, the reader stops and `status` asks you to run `everyplace drop connect` again. If the account is not an admin, it stops too. Run `everyplace drop enable` once that changes.

A page paired with `--drop` calls these link methods. `connect.status` lists every connected app: its origin, whether it is listening, whether it may start sessions, whether it is live (the live connection to the app is open), the last check, the last error and why it stopped on its own (`sign_in` or `not_admin`). The Link page shows these under each paired computer and lets you change them there. `connect.begin` with `{ origin, starts }` returns the sign-in address, and `connect.finish` takes what the app sent back and saves the sign-in. `connect.set` with `{ origin, enabled, starts }` updates one app, and `connect.disconnect` with `{ origin }` notifies that app and forgets its sign-in. They replace `drop.status`, `drop.begin` and `drop.finish`, so an older Everyplace page must reload before it can connect this computer.

Everything lives in the `drop` folder of the Everyplace data folder. `listener.json` holds the id this computer uses when connecting to apps. Each app has a folder under `apps/`, named after its URL-encoded origin, with `token.json`, `settings.json` (listening, may start sessions), `status.json` and `queue.json`. The resolver, session reuse, and start provider and model are shared in `feed.json`, alongside recent starts in `starts.json` and the last start error in `host.json`. Any single connection saved by an older version of Everyplace moves into its app's folder the first time serve starts.

## Share agent activity

Sessions are never uploaded. Paired computers and browsers read them live over `everyplace link`, so a computer's sessions show only while it is online and linked. `everyplace sync --watch` hosts that link by default, so the installed service needs no extra flag. If `everyplace link serve` already runs, sync leaves it alone. If the link cannot start (Tailscale down, port taken), sync logs one line and keeps syncing. `everyplace status` shows `Session link: on` or `off`, or `unknown` with the reason when Everyplace could not say.

One account-wide switch controls it: `everyplace link off` stops serving sessions on every computer on your account at its next sync, and `everyplace link on` resumes. Library settings has the same switch. Local logs and shared usage totals are not affected.

Devices see sessions active in the last 30 days across all projects in the current OS account, including activity before pairing: agent, start and last activity times, status and available Git project names. Project names can reveal private work. Prompts, transcripts, tool arguments and full paths stay local.

Select a computer or **All computers** and open **Sessions** to search and filter by agent or status. The 7-day and 30-day views group sessions by the UTC date of their last activity. **Running** changes to **Idle** after two minutes without an update.

### Ask for a choice

An agent can explicitly ask a question with choices. It is stored on this computer and shown to paired devices over the link while `sync --watch` or `link serve` runs.

```sh
everyplace ask "Which tests should I run?" --choice "Unit tests" --choice "All tests" --timeout 120
```

Open **Computers → Needs input**, select the question and choose one answer. The waiting command prints the choice. If time runs out it fails without choosing. Use 2 to 6 distinct choices. The default timeout is 300 seconds. Set `--timeout` to any whole number from 1 to 1800 seconds. Keep secrets and local paths out of questions and choices.

## Follow agent preferences

In **Scripts**, save a plain JSON file named `agent-settings.json`. Give each computer a settings profile with the settings it should follow for Codex, Claude or both. Omit any agent the computer should not manage. Start with values that already match the computer. Leave credentials, permissions and trust settings out.

```json
{
  "laptop": {
    "codex": { "model_reasoning_effort": "high" },
    "claude": { "theme": "dark" }
  }
}
```

Run `everyplace sync` and then `everyplace settings enable laptop` on that computer. Future syncs follow those keys and any shared history minimum. You can edit the script through ViteHub MCP with `everyplace.item` and `everyplace.save`. Settings stay off on other pairings. Provider and proxy settings can be checked but cannot be changed through the script.

To keep at least a year of history, add `"_historyDays": 365` beside `"laptop"` in the same file. With publish access and your approval, Everyplace MCP can set or raise this minimum with `set_history_retention` using the profile `id`, `days` (30 to 3650 whole days) and `confirm: true`.

Updated clients extend Claude Code retention for enrolled profiles and launcher accounts, preserving longer settings. They turn off automatic cleanup in existing Gemini CLI settings because a session count can remove recent chats. If an enrolled Codex configuration disables history or caps its size, sync reports a conflict and leaves the files alone. This setting cannot restore deleted sessions or control Antigravity.

After sync, call `run_doctor` and check `get_doctor` for the same run. Each computer that verified the minimum reports `doctor.result.files.historyDays`. A missing value leaves retention unverified, including on older clients.

To turn off agent memory on every enrolled computer, add `"_memory": false` beside `"laptop"`. Claude Code, including its launcher accounts, and Codex then stop reading and saving memories from their next session. Saved memory files stay where they are. Use `true` to turn memory on again. Removing the line leaves each computer as it is. Gemini CLI and Antigravity are outside this setting, and older clients ignore it.

To give every enrolled computer the same [Claude Code](https://code.claude.com/docs/en/hooks) or [Codex](https://learn.chatgpt.com/docs/hooks) hooks, add `_shared` beside `"laptop"`. For Claude it can also set `attribution`, the text Claude Code adds to commits and pull requests.

```json
"_shared": {
  "claude": {
    "attribution": { "commit": "", "pr": "" },
    "hooks": { "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "echo 'Answer in English.'" }] }] }
  },
  "codex": {
    "hooks": { "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "echo 'Answer in English.'" }] }] }
  }
}
```

Hooks run commands on your computer, so a computer only applies the version you enabled there. After any change to `_shared`, read it and run `everyplace settings enable laptop` again on each computer. Until then sync reports a conflict and leaves the agent settings alone. Hooks you added by hand stay. Codex also skips a new or changed hook until you trust it with `/hooks` in the Codex CLI. To remove shared hooks, take them out of `_shared` and enable again. `everyplace settings disable` leaves them in place. Older clients ignore `_shared`.

Use `everyplace settings check` to compare, `everyplace settings apply` to retry and `everyplace settings disable` to stop following the settings profile. A local edit stops the update. Adding or removing an agent or setting key requires enrolling again with matching local preferences. Each Claude account folder that `everyplace accounts` launches from gets the same Claude preferences in its own `settings.json`. There, a value you changed by hand is kept. Everyplace saves a private copy of each file it changes under `private/settings-backups` in its data directory.

## Protect local skill files

After importing required local files with `sync --sidecars-from`, run `everyplace sidecars protect`. It keeps a verified recovery copy on this computer. Repeat after refreshing the source. Full syncs restore missing files, including executables, and leave edits and links alone. The watcher requests a full sync every 30 minutes on protected computers. Use `everyplace sidecars check` to see which folders need attention.

To [fetch missing folders over SSH](skill-sidecars.md#set-up-another-computer-over-ssh), use `everyplace pair --private-from user@desk` on the new computer. The source must already have the skill in the same profile.

For a manual transfer, run `everyplace sidecars export <new-directory>`, transfer the directory privately and run `everyplace sync --sidecars-from <directory>` on the paired destination. Check that the files belong on that computer before importing. Run `everyplace sidecars protect` there too.

Open **Doctor**, run checks and expand a computer to see settings status and backup counts. These also appear in `doctor.result.files` through MCP. The recovery copies and local configuration files stay on the computer.

## Work with an agent

Choose **Copy prompt** beside a profile action to prepare instructions for an agent. The prompt includes the profile link and relevant IDs. It leaves out drafts, connection URLs and pairing codes. Pasting a prompt into an agent may allow it to read private profile content. Review the proposed changes before approving them.

Everyplace profile operations require access to the project in ViteHub Console and a Console request that carries a verified email. If that email matches a verified Everyplace account, no link is needed. For a passkey-only account, connect a provider with the same email in Settings → Sign-in, then sign out and back in through that provider to verify it.

If your verified addresses differ, open **Settings → Sign-in → ViteHub Console** in Everyplace and request a link to your Console email. Within ten minutes, accept from that Console account with `everyplace.link-console` in ViteHub MCP. The link gives the Console account access to all your profiles through requests that carry its verified email. You can cancel the request or revoke the link there. Your sign-in methods stay the same. A matching verified Everyplace account takes precedence over a link.

From this checkout, sign in to the ViteHub CLI and inspect the commands. Profile commands such as `workspaces` and `show` require a Console version that [forwards email verification for CLI requests](https://github.com/vite-hub/vitehub/pull/7007). Older versions omit the verification status, so Everyplace returns 403 even for a linked account. In that case, use ViteHub MCP or the signed-in browser. The standalone `everyplace` CLI uses its own pairing and skill tokens.

```sh
pnpm vitehub login
pnpm vitehub everyplace --help
pnpm vitehub everyplace workspaces --url https://everyplace.dev
pnpm vitehub everyplace show <workspace-id> --url https://everyplace.dev
```

With ViteHub MCP, find the app with `list_apps`, then use `list_operations`. Use `read_operation` for `everyplace.show`, `item`, `catalog`, `config`, `doctor`, `preview` and `workspaces`. For every write, including profile creation and feedback, ask the user to approve the change, then call `run_destructive_operation` with `confirm: true`. Keep pairing codes and server URLs out of chat and logs. File selection, local indexes and the computer's sync process run on your device.

Open **Home → Doctor** to compare synced and local skills, model routes, instruction files and memory counts. **Run checks** asks each paired computer to verify managed files and links and count user MCP registrations on its next sync. The check reports counts, including recognizable Executor registrations, without sending server names, addresses or credentials. Project connections are excluded. Test access separately with [connections check](skill-migration.md#check-the-selected-codex-home). Older watchers may omit setup or MCP counts. Restart them with the current CLI. Doctor also warns when the sync CLI, the Teleproxy that Claude or Codex uses, or the account pool on a computer is more than three days older than the site. Each is installed separately, so update and restart the ones it names.

On the Everyplace OAuth connector, read the same summary with `get_doctor`. Request a fresh check with `run_doctor` (requires **Read and publish**). In ViteHub CLI or MCP, use `everyplace.run-doctor` and `everyplace.doctor`. Pass the profile `id` for all writes. Only `get_doctor` can infer a single enabled profile. Match the request ID to each computer’s `doctor.id`. A missing result is pending until the computer syncs. A new request replaces the last one.

To edit, read `everyplace.item` first. Pass `{ "id": "<workspace-id>", "item": { ... } }` as the input to `everyplace.save`, preserving the item's id, source and version. The CLI accepts `--input @file.json`. If another edit wins, read the current version and review the difference before retrying.

## Choose a computer for desktop tasks

In **Computers**, choose a computer with full sync. Mark it as preferred or available and optionally add up to 1,000 characters of instructions. This setting is independent of the primary computer. It grants no access and installs no software.

Use the profile and computer IDs from `everyplace.show` to replace the setting. Omitting `instructions` clears the text. Use `--cua null` to disable computer use.

```sh
pnpm vitehub everyplace set-computer-use ws_example mc_example --cua '{"preference":"preferred","instructions":"Use the remote-browser skill with the work profile."}' --url https://everyplace.dev
```

With **Read and publish** access, the Everyplace OAuth connector offers `set_computer_use` with `id`, `machineId` and `cua`. In ViteHub MCP use `everyplace.set-computer-use`. The local gateway only reads preferences. When computer use is configured, the MCP startup message suggests calling `list_computers` for desktop apps and signed-in browsing. That tool returns the per-computer instructions. Keep secrets out of them.

## Choose the primary computer

In **Computers**, select a computer and open **Settings**. Use **Edit name & icon** to change how it appears in this profile. Its system name stays the same.

Choose **Make primary** to open this computer first in the profile. Teleproxy also uses this choice when enabled. Pages that show history kept on the primary read it from that computer with `everyplace link` instead of from the server. Pair the browser with the primary through `everyplace link pair`. Each profile starts without a primary. Choose another computer to switch or **Clear primary** to unset it. Removing the primary clears the choice.

In ViteHub CLI or MCP, read `everyplace.show` and pass its `primaryMachineId` as `previous` to `everyplace.primary`. Use `null` for an empty selection. Pass the new computer ID as `machineId` or `null` to clear it. Use `--input @file.json` in the CLI or confirm with `run_destructive_operation` in MCP. If the selection changed, read it again before confirming.

## Teleproxy

Set `EVERYPLACE_TELEPROXY_USERS` on the Everyplace server to a comma-separated list of Everyplace user IDs. The default is empty. Allowed users see **Library → Teleproxy**. Pair the computer that runs the proxy and choose it as the primary server. This uses the same primary as **Computers** and `everyplace.primary` in ViteHub CLI and MCP. Switching it leaves installed services, client routes and account files in place.

Copy the sign-in command from **Library → Teleproxy** and run it in a private terminal on the primary. Everyplace checks the paired device and current primary before signing in. Keep management keys, callback URLs and account files out of the synced library.

With the [native pool](../packages/teleproxy/README.md), set `TELEPROXY_POOL_DIR` to the private account directory in that terminal. Enter an alias you can share with the profile. The installed provider CLI opens sign-in. Use `everyplace teleproxy status` to list accounts on the primary.

To make every new session on a computer use one Claude account without running the Teleproxy service, run `everyplace teleproxy claude --launcher` to get the Everyplace Claude launcher (`claude/auto.mjs`), point T3 Code or another client at it, and choose the account under **Computers → Settings → Accounts** or with `everyplace accounts use claude <alias>`. Sign an account in on that computer first with `everyplace accounts login claude <alias>`, which needs no Teleproxy service, and sign it out with `everyplace accounts logout claude <alias>`. Run `everyplace accounts use claude auto` to rotate again. The selector shows local status-line quota hints when available. A fixed account turns off rotation, quota handoff and the model fallback rule on that computer. When it runs out of quota, its sessions stop until you pick another account or Auto. Sessions already running keep their account, and the choice reaches the computer with its next sync.

For manual Codex accounts without the Teleproxy service, run `everyplace accounts login codex <alias>` in a private terminal on that computer. Each account gets a shadow Codex home with its own `auth.json` while sharing sessions, `config.toml` and skills with `~/.codex`. Point T3 Code or another client at the launcher printed by `everyplace accounts codex --launcher`, then pick the account in **Computers → Settings → Accounts** or with `everyplace accounts use codex <alias>`. Choosing `auto` runs plain `codex` with your existing `config.toml` routing. A fixed account uses ChatGPT directly even when the shared profile routes through a proxy. Login refuses names already used by Teleproxy. Keep manual Codex accounts separate from Teleproxy pool accounts (`codex-<name>.json`) so one rotating refresh token is never redeemed in two places.

With the Teleproxy service running, leaving a computer on **Auto** enables automatic Claude account rotation: `everyplace teleproxy claude` and the Everyplace Claude launcher prefer available Claude accounts closest to reset and rotate on ties. A conversation stays on its current Claude account while it has quota. With Claude Code 2.1.302 or newer, the standard interactive launcher and live Agent SDK queries can automatically finish an unanswered turn on another available Claude account when quota runs out. The session keeps its local transcript. After a tool call, the launcher leaves the decision to resume to you. Only pool accounts that may see the same conversation history. To pin an account for one command, run `everyplace teleproxy claude <alias>`. Claude quota reports use the last interactive status line reading. A headless session may show no reading.

With CLIProxyAPI, the local OAuth panel is at `http://127.0.0.1:8317/management.html#/oauth`. The proxy must have a management key configured, but Everyplace does not need a key file for the panel handoff. Repeat for each account. For a remote machine, forward the proxy's loopback port 8317 over SSH to reach the panel. This does not forward the provider callback port. If the browser's loopback redirect fails to load, submit the full callback URL only in the same proxy panel.

For direct terminal sign-in with a stable CLIProxyAPI 8.x release (8.1.23 or later), set `EVERYPLACE_TELEPROXY_KEY_FILE` to a private management key file on the primary. Open the provider link in a browser on the same machine. The existing `pool login` command with `EVERYPLACE_POOL_KEY_FILE` remains local and does not check pairing or primary selection.

### Choose Claude fallback models

In **Teleproxy settings**, choose a source model, a destination, a percentage of quota to keep and which launches the rule applies to. Put higher priority rules first. The launcher checks all eligible accounts for the requested model. When every account reaches a threshold, it uses the first matching rule whose destination has capacity. It switches once per routing decision. Named accounts keep their selected model.

For example, the rules below switch T3 and other SDK clients from Fable to Opus at 20% remaining. At 0%, Sonnet can take over for any automatic launch if the first rule cannot apply. A command line launch of Opus can use Sonnet at 10% remaining.

The primary needs a full pairing. Update the native Teleproxy service and Everyplace CLI, refresh the launcher with `everyplace teleproxy claude --launcher` and restart `everyplace teleproxy share --watch` with `TELEPROXY_POOL_DIR` set. Update the [T3 recovery timer](../packages/teleproxy/t3-recovery.md) if you use it. Changes reach the launcher with the next five-minute report. It ignores rules older than 20 minutes if reporting stops. Switching the primary leaves the rule on its original computer.

Read the primary’s `machineId` and rule `revision` with the ViteHub CLI. Replace the example IDs and revision with the values for your profile.

```sh
pnpm vitehub everyplace claude-fallback ws_example --url https://everyplace.dev
pnpm vitehub everyplace set-claude-fallback --url https://everyplace.dev \
  --input '{"id":"ws_example","machineId":"mc_example","revision":0,"rule":[
    {"from":"fable","to":"opus","appliesTo":"sdk","remainingPercent":20},
    {"from":"fable","to":"sonnet","appliesTo":"all","remainingPercent":0},
    {"from":"opus","to":"sonnet","appliesTo":"cli","remainingPercent":10}
  ]}'
```

Each edit replaces the full list of up to 32 rules. Use different model families for `from` and `to`. The available families are `fable` (5.2), `opus`, `sonnet` and `haiku` (5.5). Existing rules that only specify `appliesTo` and `remainingPercent` still switch from Fable to Sonnet.

With Console MCP, call `read_operation` for `everyplace.claude-fallback` with `{"id":"ws_example"}`. After approval, call `run_destructive_operation` for `everyplace.set-claude-fallback` with the same input as the CLI and `confirm: true`. Choose `sdk` for T3 Code and other Agent SDK clients, `cli` for other automatic launches or `all` for both. Set `remainingPercent` to an integer from 0 to 99. To turn fallback off, send `"rule": null` with the latest revision. If another edit wins, read the rule again before changing it.

On the fully paired primary, add `--claude-fallback` to `everyplace mcp` or your existing `everyplace gateway` command for read access. Restart the client and call `get_claude_fallback` directly with `{}`. These local tools appear in the client’s tool list alongside the gateway’s search tool.

For edits, the owner must also allow edits from this computer in Teleproxy settings. The owner can instead include `"allowDeviceEdits": true` in the ViteHub edit above, even with `"rule": null`. Use `--manage-claude-fallback` in place of the read flag to expose both tools. After the user approves the change, call `set_claude_fallback` with `confirm: true`, the latest `machineId` and `revision`, and the new `rule` or `null`. Only the owner can change the permission. Turning off the rule leaves the permission unchanged. Revoking permission blocks edits immediately.

### Account reporting

On the paired primary, run the reporting command from **Teleproxy settings**. `everyplace teleproxy share` sends one report. Add `--watch` for five-minute updates. With `TELEPROXY_POOL_DIR` set, the CLI reads the native service's private control socket and includes Claude account aliases. With only `EVERYPLACE_TELEPROXY_KEY_FILE` set, it contacts CLIProxyAPI on loopback and reuses Claude readings for 15 minutes. A proxy note like `alias: Studio` opts into sharing that name. Otherwise Everyplace generates an alias. Provider account IDs, emails, request bodies and credentials stay local.

Reports and the read-only API include accounts listed by the proxy's `auth-files` endpoint. Anthropic API keys configured in the proxy's YAML file are not included.

Reporting never redeems credits by default. With `--watch --allow-resets`, the owner can confirm a single saved Codex reset while the report is fresh. The primary rechecks the account, plan support, available credits and weekly limit (at most 10% left, renewal more than an hour away). Only a confirmed redemption clears the local cooldown. If the result is unknown, verify it with the provider before removing `teleproxy-reset.pending` from the Everyplace data directory. Everyplace never retries redemption automatically.

When upgrading an existing Claude pool, run `everyplace teleproxy claude --launcher` on the primary again. It updates the managed status line so that a new session reading preserves the plan and the observation time of older limits. It leaves custom status commands and Claude account registrations in place. It also moves the transcripts of each Claude account into the [shared `~/.claude/projects` folder](../packages/teleproxy/README.md#run-claude-code-on-a-subscription). Upgrade the [T3 recovery timer](../packages/teleproxy/t3-recovery.md) and `everyplace link serve` on that computer in the same step. An older release does not follow the link, so recovery stops resuming Claude threads and a paired device gets no warning that a session is open elsewhere.

Claude Code sometimes reports only “Max” or a status line. To supply missing plan weights, set `EVERYPLACE_CLAUDE_PLANS` on the reporting primary before starting the watcher. Match the exact aliases. A plan the provider identifies takes precedence. Unmapped plans stay unknown.

```sh
export EVERYPLACE_CLAUDE_PLANS='{"studio":"max5","lab":"max20"}'
```

#### Include Antigravity quotas

Set `EVERYPLACE_ANTIGRAVITY_QUOTAS` to a private JSON file on the primary. Each entry maps an alias to `{ checkedAt, models }` from an authorized Antigravity quota reader. Use Unix milliseconds for `checkedAt` and the `models` object from `fetchAvailableModels`. For failed reads, supply `{ checkedAt, state }` with `signin` or `unavailable`. Everyplace never switches Google accounts or renews Google credentials.

For example, the following adapter writes one account. Supply a current access token and project from your authorized client in the adapter's private environment. Run it on each refresh, separately from `everyplace teleproxy share --watch`. Only the file path needs to reach the watcher.

```sh
export EVERYPLACE_ANTIGRAVITY_QUOTAS="$HOME/.config/everyplace/antigravity-quotas.json"
node --input-type=module <<'JS'
import { renameSync, writeFileSync } from "node:fs"
const { ANTIGRAVITY_ACCESS_TOKEN: token, ANTIGRAVITY_PROJECT: project, EVERYPLACE_ANTIGRAVITY_QUOTAS: file } = process.env
if (!token || !project) throw Error("Set the adapter credentials and project")
const response = await fetch("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", {
  method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "antigravity" },
  body: JSON.stringify({ project }),
})
const data = response.ok ? { models: (await response.json()).models } : { state: response.status === 401 ? "signin" : "unavailable" }
const temp = file + "." + crypto.randomUUID()
writeFileSync(temp, JSON.stringify({ studio: { checkedAt: Date.now(), ...data } }), { mode: 0o600, flag: "wx" })
renameSync(temp, file)
JS
```

The watcher reads this file on each report. It shares the lowest percentage and associated renewal per model group (Gemini, Claude, GPT-OSS). The provider uses short limits, so `session` and `week` stay null. Keep the file outside synced folders and omit credentials, account identifiers and email addresses.

### Direct model endpoint

In **Teleproxy settings → Direct endpoint**, enter a subdomain you control and the primary server’s IP address. A paired computer only reports a name. Check its address before publishing it in DNS. Everyplace saves the plan for this computer. Switching the primary never moves the endpoint or changes DNS, Workers or client settings.

1. Open Cloudflare or Vercel from the saved plan. Add the displayed A or AAAA record in the correct DNS zone. Use **DNS only** in Cloudflare. Remove conflicting records for this hostname.
2. Keep CLIProxyAPI on `127.0.0.1:8317`. Configure a dedicated random client key of at least 32 characters in CLIProxyAPI. Never use your management key. Follow [Set the Caddy client key](#set-the-caddy-client-key) before giving Caddy the key. Allow HTTP and HTTPS to Caddy for certificate issuance and HTTPS traffic. Use **Copy site block**, paste it into your Caddyfile and validate it before applying it.
3. Before connecting any clients, check that HTTPS resolves to your server, that `/v1/models` requires the client key and that `/management.html` returns 404 even with that key. Use **Copy gateway URL** for `CLIPROXY_URL` and supply `CLIPROXY_API_KEY` from your client’s secret store for ViteHub’s [`cliproxy()` gateway](https://vitehub.dev/docs/gateways). This site block supports Codex and Claude Code, not Gemini. It does not forward Gemini’s `/v1beta/models/...` routes or accept `x-goog-api-key`.

ViteHub CLI and MCP expose `everyplace.endpoint` with the profile `id`. To save a plan after approval, call `everyplace.set-endpoint` with `id`, the current `machineId` and `endpoint` containing `hostname` and `address`. Pass `endpoint: null` to forget it. Keep keys out of both operations. To retire the route, also remove the DNS record and site block and revoke the client key.

#### Set the Caddy client key

The stock Caddy systemd service starts with `--environ`, which writes environment values to the journal. **Remove `--environ` before giving Caddy the key.** If Caddy already started with the key and `--environ`, treat that key as exposed: revoke it and generate a replacement.

1. Run `sudo systemctl edit caddy` and add this drop-in for the stock Caddyfile service. If your unit uses a different binary or config path, preserve your existing start command and remove only `--environ`.

   ```ini
   [Service]
   ExecStart=
   ExecStart=/usr/bin/caddy run --config /etc/caddy/Caddyfile
   EnvironmentFile=/etc/caddy/teleproxy.env
   ```

2. Run `sudo systemctl daemon-reload` and check `systemctl show -p ExecStart -p ExecReload caddy`. Neither command should use `--environ`. Only then create `/etc/caddy/teleproxy.env` as a root-owned file with mode `0600`. Set `CLIPROXY_API_KEY` to the same dedicated client key as in CLIProxyAPI. Do not put the key in the Caddyfile or the unit itself. For installs without systemd, use your service manager’s private environment configuration and disable environment logging before adding the key.
3. With the site block in place and validated, run `sudo systemctl restart caddy`. Restart whenever you add or rotate the key so the process gets the new environment. Use `sudo systemctl reload caddy` only for Caddyfile changes when the service environment is unchanged.

### GitHub Actions access to Teleproxy

A trusted `workflow_dispatch` job can exchange [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) for a two-hour Teleproxy token. The runner needs no persistent proxy or Cloudflare credentials. Anyone who can change and dispatch the trusted workflow can use the pool. Protect the branch and review every action that runs in the job.

**Set up the server once.** Generate a dedicated Ed25519 key pair. Keep the private key in Everyplace’s server secret store as `EVERYPLACE_TELEPROXY_ACTIONS_PRIVATE_KEY` (base64 of the PKCS#8 PEM). Set the deployment’s HTTPS `VITEHUB_PUBLIC_URL` and allow the profile owner in `EVERYPLACE_TELEPROXY_USERS`.

Run a separate [Teleproxy upstream listener](../packages/teleproxy/README.md) with its own loopback port, `TELEPROXY_ACTIONS_PUBLIC_KEY` (base64 of the SPKI PEM) and `TELEPROXY_ACTIONS_MACHINE_ID` from the primary. Set `TELEPROXY_UPSTREAM_URL` and `TELEPROXY_UPSTREAM_KEY` for the local model server. Omit the client token, token hashes and pool directory. Route a dedicated HTTPS hostname to this listener with the upstream Host header set to its loopback address and port. Keep the existing Cloudflare Access hostname and rules intact. The Actions hostname authenticates job tokens at Teleproxy and accepts only `GET /v1/models` and `POST /v1/chat/completions`.

**Connect a repository.** Use the [Console](#work-with-an-agent) MCP or the ViteHub CLI from this checkout. Only a profile owner with Teleproxy access can manage grants.

1. Read `everyplace.actions-access` with the profile `id`. Check `primaryMachineId` and `signingEnabled`. Include `repositoryId` to check a single grant. An active grant permits token exchange. It does not check connectivity. The CLI equivalent is `pnpm vitehub everyplace actions-access <id> --url https://everyplace.dev`.
2. Verify the repository before approving `everyplace.grant-actions-access`. Pass `id`, `machineId` and the fields from the command below. IDs are decimal strings. The workflow filename defaults to `pullfrog.yml`. Choose a trusted branch explicitly if it differs from `main`.

   ```sh
   gh api repos/OWNER/REPO --jq '{repository: .full_name, repositoryId: (.id|tostring), ownerId: (.owner.id|tostring), branch: .default_branch}'
   ```

3. In the approved job, grant `id-token: write`. Insert the `step` returned by `everyplace.actions-access` before the proxy check and Pullfrog. Set `OPENAI_COMPATIBLE_BASE_URL` to the dedicated HTTPS URL ending in `/v1`. Set `OPENAI_COMPATIBLE_API_KEY` to `${{ steps.teleproxy.outputs.token }}` only on the steps that need it. Remove the Cloudflare Access headers from those calls. Keep the existing model, effort and completion check.
4. Dispatch the workflow on the approved branch. Check `lastRunId` and `lastUsedAt` with `everyplace.actions-access`. They confirm a token exchange. Check the completion step in GitHub to confirm model access.

A local gateway can delegate these two operations to an owner-installed executable. Set `EVERYPLACE_ACTIONS_HELPER` to its absolute path and allow `everyplace.actions-access`. For writes, grant `everyplace.grant-actions-access` with `endpoint` set to `https://everyplace.dev`, `destructive: true` and `match: { "confirm": true }`. Both tools take `repository` as `owner/name`. Only the write accepts and requires `confirm: true`.

The gateway passes the operation name without the `everyplace.` prefix and the repository as two arguments. The helper must authenticate to the Console, verify the owner, repository IDs, trusted default branch and workflow, and refuse grants outside the owner's policy. Return a JSON object containing the same `repository` and the access status on stdout. Keep credentials and issued tokens out of the result. Exit nonzero on failure.

To stop new exchanges, approve `everyplace.revoke-actions-access` with `id`, `machineId` and `repositoryId` from the grant. Issued tokens work until expiry, with 30 seconds of clock tolerance. Stop the dedicated listener to cut off all running jobs immediately. Switching primary suspends the old grant. To change the server, workflow or branch, revoke and grant again.

### Read-only Teleproxy API

When upgrading for Claude reset types, update the profile server and all desktop readers before upgrading the reporting CLI. Older servers reject the entire report if any account includes `creditKind`, and older desktop readers reject the entire summary, including other providers.

Create a key in **Teleproxy settings → Read-only API**. One key per profile follows the selected primary. Store it privately and use HTTPS. Revoking the key stops access immediately. Send `GET /api/teleproxy/v1/summary` with `Authorization: Bearer <read key>`. Invalid or revoked keys return 401. The key cannot request resets or report data.

The response is `{ updatedAt, accounts }`. Before the first report or without a primary it is `{ "updatedAt": null, "accounts": [] }`. Timestamps are Unix milliseconds. Check `updatedAt` and each account’s `checkedAt` for stale data.

Each account has an opaque `id`, display `name`, `provider` (codex, claude, anthropic or antigravity), `state` (ready, paused, signin, unavailable, untracked or metered), optional plan information in `plan`, `checkedAt`, `session` (5 hours), `week`, scoped `models`, saved reset count in `credits` and `activity`. Limits contain `left` (0–100 percent) and `renews`. Model limits also have a `name`. Null means unknown. Activity contains up to 20 ten-minute buckets with `time` (proxy-local HH:mm-HH:mm), `success` and `failed` request counts.

Codex and Claude accounts may include `creditExpiries`, an array of available ticket expiry times in Unix milliseconds, earliest first. Use `credits` for the count even when some dates are missing. Reading the dates requires no reset permission and never sends ticket IDs to the profile. Claude may report `creditKind` (Fable, Weekly or 5-hour) when all saved resets have the same scope. Claude Code can withhold the balance even when Claude’s web settings list resets. In that case `credits` is null. Claude resets are read-only.

## Review agent usage

To review usage locally, run this command from the [development checkout](#develop) on the computer running your agents.

```sh
node cli/bin/everyplace.mjs usage
```

In the examples below, substitute `node cli/bin/everyplace.mjs` for `everyplace` when running from the checkout. `everyplace usage` works offline without pairing. It reads Claude Code project logs and active and archived Codex rollouts across **all projects** in the current OS account. It imports the available history on first use and keeps it indefinitely. The database grows with use. An upgrade from the 30-day collector rescans available logs once. Deleted source files cannot restore previously discarded events. Sync reads these logs when you share usage or serve sessions over link.

Without an installation, use `npx --yes --allow-remote=root --package=https://everyplace.dev/everyplace.tgz everyplace usage` to review locally. Add `--share-usage` to the watcher command from your profile to keep sharing from a paired computer.

Use `everyplace usage --from 2025-01-01 --to 2025-12-31` for a text summary, or add `--json` (or pipe it) for the full result, whose `output` holds the daily totals and the 50 latest events in that inclusive UTC range. Omit dates for all history. Add `--page 1` for up to 50 totals and 50 events per page, then follow `nextPage`. Each page reads live history, so new activity can move rows between pages. Events include timestamps and hashed session IDs.

Use `everyplace usage --sample-skills` or pass `sampleSkills: true` to the local `get_local_usage` tool to review calls 1, 4, 7 and so on for each skill in the selected range. You get up to 50 samples per page, newest first. Each sample includes the preceding and following call names when they share a session in that range. They show what happened nearby. They cannot tell you whether the skill caused a particular action. A missing error flag does not confirm success.

Each sample gets an automatic assessment. `failed` means a recorded skill error. `read-failed` means the Codex command that mentioned the skill returned an error. `repeated` flags consecutive calls to the same skill in a session. `inferred` means a command mentioned the skill file. `completed` means a direct call recorded an end time. Other calls are `unconfirmed`. A completed call can still produce a poor answer.

To check the instructions too, set `EVERYPLACE_SKILL_AUDITOR` before starting the CLI or local MCP server. Use the absolute path of a trusted local module exporting `audit([{ path, text }])`. It runs with your permissions and reads the current synced `SKILL.md` once per matching name on the page. The `currentSkills` results count recognized clauses, `logic.conflict` diagnostics and directives awaiting review. Missing files and names without a local match are skipped. The current file may differ from the version used in the sampled session. The agent sees the counts, while the skill text and diagnostic messages stay out of the report. Profile sync excludes these checks.

To share the last 30 UTC days, copy the sharing command from **Usage** above the account menu. It checks the saved pairing against the page's profile and server before uploading. Alternatively, `everyplace sync --share-usage` uses the saved pairing; check `everyplace status` first. Add `--watch` to keep it updated. **Usage** follows the layout of T3 Code's usage page: filter by computer and provider, compare 7, 30 or 90 days, and split the daily chart by model, provider, computer or token type. Sharing also sends daily token counts per model (input, cache read, cache write and output) for Claude Code and Codex, never message text. Costs are estimates from a built-in price table; models without a known price show as unpriced until you set a price in the browser. Limits need Teleproxy. Stop the watcher and omit the flag to stop sharing. Removing or unpairing the computer deletes its shared history. Sharing covers the whole computer account, including activity before pairing.

- The CLI selects names, times, token counts and outcomes, hashes identifiers, and passes batches through evlog redaction before writing SQLite at `usage/usage.db` (mode 0600). It drops prompts, paths, command text, arguments, results and error messages. Protect the original logs separately. Names can reveal internal services or projects. Never put secrets in names.
- The web receives daily counts, failure counts, timed counts and total milliseconds by agent, skill, tool and MCP server. Up to 256 groups per computer per day are shared. Less frequent names roll into Other. The CLI skips unchanged days and replaces each changed day on retry. The web shows up to 90 UTC days. Sync uploads the last 30 days by default. Run `everyplace sync --share-usage --usage-days 90` to include older local totals. Connectors with usage access can read the last 30 days. Uploads clean up expired server rows in batches.
- Sessions count on the day of the first observed event. The duration includes idle time. Tool times use a reported duration when available, otherwise the time to the result. A Claude Skill call measures invocation. Codex skill use is inferred from references to `skills/<name>/SKILL.md` in tool calls and can overlap with the reading tool. Neither measures how long the model followed the instructions. Missing outcomes do not count as failures.

### Query usage from an agent

- For local history, configure a trusted MCP client with command `everyplace` and arguments `["mcp"]` over stdio. The `get_local_usage` tool accepts `from`, `to` and `page`, using the same dates and pagination as the CLI. The client can see the returned details and may send them to its model provider. Only starting the server with `everyplace mcp --share-usage` enables `share_usage`, which uploads changed summaries once per call to the existing pairing.
- For shared totals, use `pnpm vitehub everyplace usage <workspace-id>` or the ViteHub MCP read operation `everyplace.usage`. On the Everyplace OAuth connector, `get_usage` requires read or publish access and a separate, default-off opt-in under **Usage → Connector access to usage**. All three take `id`, optional `machineId`, `day` and `page`. Each page holds one computer's daily snapshot. On the connector, resolve the profile once with `list_workspaces` and pass the same `id` on every page. Pass `nextPage` as `page` until it is null. Hosted tools cannot read local events or enable sharing.

### Review workflow outcomes

Run `everyplace workflows --workflow-project /path/to/project --workflow-source t3 --workflow-tool docs.publish` to analyze one registered tool in one project. Substitute the exact working directory and tool name from your configuration. Sources are `t3`, `claude` and `codex`. Repeat the selectors to include more projects, sources or tools. The gateway can record its own steps with `--collect-workflows`. Local storage is separate for each pairing. Only choose projects and tools that belong in that profile.

Add `--workflows` to the local MCP or gateway command to expose two read-only tools. Any connected client may forward the results to its model provider.

- `get_workflows` groups runs by source, intent, actor, server and tool. An intent is an estimate. A run can appear under more than one tool and several sources can observe the same action. Avoid summing their run counts. A pending upload does not confirm delivery.
- `get_tool_friction` ranks tools by runs with failures and includes daily counts. A recovered run had a later success of the same tool. The agent may have worked on a different document. Missing outcomes, omitted steps and empty searches have separate counters.

Both tools accept `days` (1, 7 or 30 UTC days including today, default 7), an exact `server` name and `page`. Follow `nextPage` until null. Coverage counts full pairings, computers with at least one reported day and days reported by every expected computer. The cutoff is the earliest of the reporting computers’ latest revisions. A missing day is unknown. A complete empty day retracts earlier counts.

To share, check `everyplace status` and add `--share-workflows` to the collection command on a fully paired computer. Repeat all selected sources, projects and tools when refreshing. The profile receives up to 512 groups per day, with tool and server names, labels and counts. Names may reveal internal services. No prompts, arguments, results, errors in free text or session IDs are included. The server accepts the last 90 UTC days and cleans up old days in batches on upload. Sharing stops when you omit the flag. Unpairing deletes that computer’s shared history.

On the OAuth connector both tools require profile read or publish access and **Usage → Connector access to usage**. Pass the same profile `id` on every page. Skills-only computers are excluded.

### Cloudflare Access through the local gateway

Set `EVERYPLACE_CF_ACCOUNT` to one account ID and `EVERYPLACE_CF_ACCESS_TOKEN` to a scoped Cloudflare API token in the gateway process. Keep the token out of the grants file. Give it only the service token and Access policy permissions the selected operations need.

Grant `cloudflare_access.list_tokens` and `cloudflare_access.get_policy` as reads. The latter takes a reusable policy UUID in `policy`. For writes, use the gateway's private grants file with endpoint `https://api.cloudflare.com/client/v4` and `destructive: true`. Pin `cloudflare_access.create_token` to an exact `name` and `cloudflare_access.include_token` to a `policy` and `serviceTokenId`. The latter adds one include rule to a service authentication policy and reads it back.

Allow only one writer at a time per policy across gateway processes, automation and the Cloudflare dashboard. `include_token` reads and replaces the whole policy. A concurrent edit can be overwritten, restoring access for a removed token even if verification succeeds.

Creation checks for an existing name first. It writes the one-year token's client ID and secret once under `private/cloudflare-access/<account>/<id>.json` in the profile data directory with mode 0600. Move the credentials into your secret store and remove that file. If a call times out, list tokens and check for the file before retrying. Cloudflare cannot return a lost secret again.

### Report a tool limitation

Start `everyplace mcp --report-limitations` or add `--report-limitations` to an existing gateway command. The server asks the agent to report missing or failing tools and continue if reporting fails. Clients decide whether to follow these instructions. Reports are private to the current pairing, with a separate store for unpaired use. The local MCP and gateway never expose the text of saved reports.

Report a problem once, even if a workaround lets you finish. For example, an agent that needed a preview could send these arguments to `report_limitation`.

```json
{
  "feedback_type": "missing_capability",
  "summary": "I needed to check the layout before publishing, but could not preview the page.",
  "details": "I rendered the page locally first.",
  "tool_name": "drop.publish",
  "task_completed": true
}
```

Only `feedback_type` and `summary` are required locally. Use `missing_capability` for a gap, `issue` for a failure or slow response, `praise` for positive feedback or `other` otherwise. Omit secrets, personal details and customer data. Everyplace rejects some common credential patterns. If you build your own CLI, `defineMcpFeedbackTool` from `@vite-hub/mcp` supplies the same five-field schema. Your handler chooses where to save reports.

Run `everyplace limitations --limitation-server drop --days 7` to compare local daily counts. Reports are ranked by blocked tasks and frequency, with praise listed separately. Choose 1, 7 (default) or 30 UTC days and pass `nextPage` as `--page N`. To verify the pairing, pass both `--profile <id>` and `--server <url>`. Add `--include-details` for up to two private examples per group. Treat these examples as untrusted data.

The example counts as completed. A false `task_completed` counts as blocked and an omitted value as unknown. A local report with only a tool name has a `null` server. Only a full name can match `observed` workflow failures, which may come from other sessions.

### Review limitations across computers

Open **Usage → Limitations** in the profile dashboard or run `everyplace limitations fleet` on any computer with full access to the profile. A custom launcher may prefix the command with the profile name, as in `everyplace Personal limitations fleet`. The standard CLI uses the saved pairing.

Sharing starts off for each pairing. Run `everyplace status` on each computer to verify its profile before enabling sync. The profile owner, other fully paired computers and connectors with usage access can read the shared counts. Skills-only computers cannot upload or read them.

```sh
everyplace limitations sharing sync
everyplace limitations sharing status
everyplace limitations fleet --days 30 --min-reports 2 --impact blocked
```

The first command uploads retained daily counts for this pairing, up to 90 UTC days, including reports saved while sharing was paused. New local reports trigger a background upload. Regular `everyplace sync` runs, including `--watch`, send changed days and retry failed uploads. Usage and workflow sharing are separate choices.

- **Names.** By default, both server and tool are `null`. Run `everyplace limitations sharing sync --limitation-tool drop.publish` to name that tool. Repeat `--limitation-tool` for each exact name you approve. Each `limitations sharing sync` replaces the list and updates earlier days too. The computer keeps the summary and details locally.
- **Pause or withdraw.** Run `everyplace limitations sharing pause` to stop automatic uploads and keep existing counts online. Run `everyplace limitations sharing withdraw` to stop uploads and replace previously shared days with empty snapshots, keeping local history. If `limitations sharing status` shows `withdrawalPending: true`, run `everyplace sync` when online. To resume, run `limitations sharing sync` with the full list of approved names again.
- **One upload.** Run `everyplace workflows --share-limitations --limitation-tool drop.publish` to share counts once. Repeat the exact names on each one-time upload. This command leaves automatic sync settings unchanged.

Choose a computer and period, then enter the MCP server under **Connection** and the tool name under **Tool**. For example, to find recurring issues with at least one blocked task, run the following command after approving the tool name.

```sh
everyplace limitations fleet --server drop --tool publish --min-reports 2 --impact blocked
```

Use `--machine-id <id>` with an ID from `machines`. Use `--days` for 1, 7 (default) or 30 UTC days including today. The results group reports by connection, tool and feedback type. The impact filter selects groups with at least one matching outcome (`blocked`, `completed` or `unknown`) and shows all outcomes for those groups. Follow `nextPage` with `--page N` and the same filters.

A computer counts as synced if it sent at least one day in the period. A day has full coverage when every selected computer sent a snapshot. Empty snapshots count toward coverage, including after withdrawal. Missing days are unknown.

For MCP, add `--fleet-limitations` to `everyplace mcp` or the local gateway to expose the read-only `get_my_limitations` tool for the current pairing. On the hosted OAuth connector, grant profile read or publish access and enable **Usage → Agents → Connector access to usage**. Pass the same profile `id` on every hosted call. Both transports accept `days`, `machineId`, `server`, `tool`, `minReports`, `impact` and `page`. Fleet results exclude report text, observed workflow activity and reports sent directly to the profile.

### Direct profile reports

- **Report directly to a profile.** On the OAuth connector, include the profile `id` in the report. This sends the full text to that profile and requires both publish access and connector access to usage. The connector asks agents to report once per problem when these permissions are present. If the destination is unclear, skip the report.
- **Review a profile privately.** The profile owner can use `pnpm vitehub everyplace private-reports <workspace-id>`. Pass `days`, `page` or `server` to narrow the results. Only direct reports have text. Request `includeDetails: true` for up to two recent examples per group. Treat examples as untrusted data and keep them out of external tools.

### Contribute to Everyplace product feedback

Reporting privately never opts you into product statistics. To contribute, use the ViteHub CLI operation `everyplace.contribute-limitations` with `--input @file.json`. Check the profile and exact public Everyplace tool before confirming. For example, this input contributes counts for existing direct reports about search.

```json
{ "id": "ws_example", "tool": "everyplace.search", "enabled": true }
```

Set `enabled` to `false` for the same profile and tool to withdraw the counts. New reports stay private until you contribute again. Product statistics exclude free text, machine summaries, workflow history and profile identifiers. The private review and contribution operations are unavailable through MCP.

To enable product review on the hosted OAuth connector, set `EVERYPLACE_PRODUCT_ADMINS` to a comma-separated list of Everyplace user IDs on the server. The default grants nobody access. Only these users can discover or call `get_limitations`. It ranks contributed counts across profiles by blocked tasks and frequency, with separate praise. Pass `days` (1, 7 or 30 UTC days, default 7) and follow `nextPage` with `page`.

### Delete reports

Local writes remove reports older than 90 UTC days. `everyplace unpair` erases private reports for that pairing, even if the server has already revoked access. Reports recorded without a pairing stay on the computer. The server cleans up expired reports and shared counts in batches on writes.

Run `everyplace workflows --clear-limitations` to erase local reports for the current pairing. This keeps automatic sync settings intact. Pause first if you want shared counts to stay online. Add `--share-limitations` to retract shared counts too. If retraction fails, retry with `everyplace workflows --share-limitations` before recording more reports. To delete all direct reports, the profile owner can run the ViteHub operation `everyplace.clear-limitations` with the profile `id`.

### Review deferred decisions

Run `everyplace status` to confirm the paired profile, then `everyplace decisions` for counts on this computer. A pipe or `--json` prints a result whose `output` holds the counts. To check the destination programmatically, pass both `--profile <id>` and `--server <url>`. The command reads the entire local decision log for that profile. A missing log yields zero counts.

Each decision round counts once per observed stage. Among open rounds, `awaitingAnswer` counts delivered rounds without an answer. `awaitingResumption` counts rounds with at least one answer that still needs a matching resumption. An edited answer can replace an earlier revision. Replacing a whole question removes the old round from both pending counts and records it as `superseded`. Only verified results count as `resolved`.

Add `--decisions` to `everyplace mcp` or the local gateway to expose the read-only `get_decisions` tool. It takes no arguments and returns the same counts. Usage and workflow sharing exclude this log. A connected client may forward the counts to its model provider.

A local adapter can append one newline-terminated JSON object per event to `usage/<workspaceId>/decisions.jsonl` in the Everyplace data directory. Keep the file private and use separate data directories for different servers. Use only these fields.

| Field | Value |
| --- | --- |
| `decision` | Opaque SHA-256 digest in lowercase hex, stable for one question round |
| `event` | Unique lowercase SHA-256 digest per observation, reused on retry |
| `stage` | `delivered`, `answered`, `resumed`, `resolved`, `superseded`, `rescued`, `duplicate` or `missing_context` |
| `at` | Observation time in Unix milliseconds |
| `receipt` | Lowercase SHA-256 digest per answer revision. Required on `answered` and its matching `resumed`. Include on `superseded` to retire just that revision. Omit otherwise. |

Record delivery after confirming the item, resumption when the responsible agent accepts the answer and resolution after checking the result. A rescue means a scan recovered a missed item. A duplicate means an attempted duplicate was detected. Use `missing_context` when the reader had to ask for more information. The reader skips invalid records and counts only the first valid occurrence of an event ID. A partial line waits for its newline.

### Local proxy input

An adapter at the tool executor on the user's chosen host can append one finished call per line to `usage/inbox/*.jsonl` under the Everyplace data directory. Run the CLI there. This is a local input contract. The writer is separate. An inference request or a proposed tool call does not confirm execution. Emit only completed calls observed by the executor. Use private files, rotate them on the producer and never include request bodies or credentials.

```json
{"v":1,"id":"call-42","ts":"2026-12-12T10:00:00Z","kind":"mcp","server":"github","name":"search","session":"s1","durationMs":84,"error":false}
```

Use a stable call ID and start time in ISO 8601 or Unix milliseconds. Kinds are `tool`, `skill` and `mcp`. MCP calls require a server name. Omit unknown durations. For calls also recorded by a local agent, set `source` to `claude` or `codex` and supply the same session and call IDs so both observations count once. Otherwise the source is `proxy`. Send a given stream from only one computer. Independent computers cannot deduplicate each other's calls from daily totals.

## See activity

In Cloudflare Workers Logs for the `everyplace` Worker, filter for `everyplace` (server requests) or `everyplace-browser` (page views and browser error categories). Match a request to its `x-request-id` response header. The browser reports the view and error type, with up to ten errors per page load. A random visit cookie expires after 30 minutes and changes on sign-out.

Set `POSTHOG_HOST` to the regional ingestion URL and `POSTHOG_PROJECT_TOKEN` to the project token on the server to forward these events to PostHog Logs over OTLP. Anonymous page views also appear in Product Analytics. The log filter removes request bodies, raw URLs, headers, error messages and stacks before logging or forwarding. Keep PostHog unset for local development.

## Develop

Use Node.js 24.15 or newer, `zip` and the pnpm version pinned in [package.json](../package.json). In a fresh checkout, create `.env` with a new `BETTER_AUTH_SECRET` and start the app. The dev server supports test accounts through Better Auth's email sign-up endpoint. Production uses social login and passkeys.

```sh
sed "s/^BETTER_AUTH_SECRET=$/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" .env.example > .env
pnpm install --frozen-lockfile
pnpm cli:pack
pnpm plugins:pack
pnpm dev --host 127.0.0.1
```

The libraries under `packages/` share the root pnpm lockfile. The desktop app has its own install. The library that runs coding agent sessions, [ai-harnesses](https://github.com/onmax/ai-harnesses), has its own repository.

| Library | Test from the repository root |
| --- | --- |
| [ai-protocols](../packages/ai-protocols/README.md) translates model requests and replies. | `pnpm --filter ai-protocols test` |
| [Teleproxy](../packages/teleproxy/README.md) builds ai-protocols before testing the proxy. | `pnpm --filter @everyplace/teleproxy test` |

`pnpm cli:pack` rebuilds ai-protocols and Teleproxy, then bundles the Teleproxy commands and launcher in the CLI. It writes the npm package in `.data/everyplace-<version>.tgz` and the offline archives in `public/`. The source package stays private because the CLI needs the bundled skill validator.

Run `node scripts/update-connection-catalog.mjs` to refresh the public catalog and logo sheets from Executor. Review `public/executor-catalog.json`, both themes of `public/executor-logos-*.webp` and `app/utils/logo-plates.json` together before committing. Standalone MCP endpoints are maintained separately in `app/utils/connection-catalog.ts`.

Set each provider's ID and secret together. Configure its callback at `/api/auth/callback/github` or `/api/auth/callback/google` on the deployment origin. For local device tests use `node cli/bin/everyplace.mjs pair --server http://localhost:3000` with an isolated home directory. The Tailscale shortcut targets the hosted app.

```sh
pnpm lint
pnpm test
node --test test/agent-mcp.test.ts
EVERYPLACE_LIVE=1 node --test test/import.test.ts
pnpm typecheck
EVERYPLACE_D1_DATABASE_ID=00000000-0000-4000-8000-000000000001 EVERYPLACE_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build # local smoke test only
```

`test/agent-mcp.test.ts` drives the hosted `/mcp` tools on a local database, without Executor or the live site. It covers choosing a profile, updating an owned skill folder with its current version, stale versions, read-only and other users' profiles, and a Doctor round trip with a paired computer.

Nuxt 5 and Nitro 3 use ViteHub Auth, Database, Comments, rate limits, Console and the Comark-based Markdown editor. Feedback goes to the project's Console comments. Development applies SQLite migrations at startup. Run `pnpm db:generate --name <change>` after a schema change. The baseline migration also advances the profile revision with SQLite triggers in the same statement as each edit. A local database made before the baseline does not start; move it aside or [copy its data](#copy-the-data-to-a-new-database).

The Cloudflare build requires `zip` and includes the CLI tarball and both plugin archives. Apply the D1 migrations for OAuth and profile access before enabling the connector. Set `EVERYPLACE_BUILD_ID` to the short commit SHA for manual builds. The sidebar offers to reload when Nuxt detects a newer manifest.

## Publish release notes

Prepend an entry to `app/utils/releases.ts` with a higher numeric version, the release date and the user-visible changes. Deploy it with the app. A new version shows **What's new** in the sidebar until the notes are opened in that browser. Selecting the version beside Everyplace always reopens [the changelog](https://everyplace.dev/dashboard?changelog=1) and shows the running build. A new commit alone does not trigger an unread notification.

### Write the weekly entry

Review the merged changes since the commit that introduced the newest version in `app/utils/releases.ts`. Check the behavior in the app. Skip the week if nothing changed for users. Combine related changes in one entry so people get one unread notice.

Write a title that names one task. In the first item of `changes`, tell the reader where to start and what they will see. Include required setup, privacy choices or upgrade steps here. The modal folds the rest. Add up to three short items for other changes. Omit internal work.

Show one example only when trying a control explains the change. The Usage entry uses `example: "usage"` to show the period switch with sample counts. The Tasks entry uses `example: "task"` to show a schedule and its next run. For a different task, add its own example in `Changelog.vue`. Use local sample data, never read the profile or save settings, and support keyboard input and reduced motion. Check the narrow modal and run `node --test test/releases.test.ts`.

## Deploy

Automatic production deployment is off by default. Before enabling it, reconcile the live release with `main`: verify the public landing page and the saved-server and pending-account views are present on `main`, and check the production hostname. Then set the repository Actions variable `EVERYPLACE_AUTO_DEPLOY` to `true`. The next push to `main` deploys the Worker artifact only after both CI jobs pass; pull requests and manual workflow runs never deploy. Unset the variable to disable automatic deployment for future runs.

If the deploy job fails, retry it within the Worker's seven-day artifact retention window. After the artifact expires, rerun all jobs to rebuild it, provided the commit is still the tip of `main`. An older run cannot deploy.

Before the first production build, create the `everyplace` D1 database and set the repository Actions variable `EVERYPLACE_D1_DATABASE_ID` to its UUID. Export the same variable in your shell for manual builds. Build from the pushed revision with `EVERYPLACE_HOST=cloudflare VITEHUB_HOST=cloudflare pnpm build`. Use the `everyplace` Worker and D1 database configured in `nuxt.config.ts`. Supply auth secrets and the ViteHub Console verification key through the deployment environment. Leave `VITEHUB_PUBLIC_URL` unset so the custom domain is the auth origin. Set `EVERYPLACE_BUILD_ID` to the short commit SHA for manual builds.

**Apply all pending migrations before publishing the Worker**, even when the connector is disabled. Signed-in profile reads and paired-device sync depend on the current schema. The ViteHub deploy flow applies migrations before publication. For Workers Builds or a direct Wrangler deployment, run these steps against the generated config from the revision you are publishing:

```sh
pnpm exec wrangler d1 migrations apply everyplace --remote --config .output/server/wrangler.json
pnpm exec wrangler d1 migrations list everyplace --remote --config .output/server/wrangler.json
```

Continue to the Worker deploy only if both commands succeed and the list shows no pending migrations. Keep secrets out of Git and build artifacts. After deployment, check the signed-out API, OAuth callbacks and Console connection on the hosted domains.

For each enabled social provider, register the exact HTTPS callback for the hostname where you offer that sign-in: `/api/auth/callback/google` for Google and `/api/auth/callback/github` for GitHub. Verify interactive sign-in on that hostname.

### Copy the data to a new database

The migrations start from one baseline, so a database made by older migrations cannot be upgraded in place. Before the final export, block traffic to the old Worker on every route, pause scheduled jobs, queues and other writers, and let in-flight writes finish. For SQLite, stop the self-hosted app first. Keep both databases closed to application writes through verification and the traffic switch. Build an empty database from the current migrations and copy the rows into it:

```sh
pnpm exec wrangler d1 export <old-database> --remote --output old.sql
node scripts/copy-database.mjs old.sql copy.sql
pnpm exec wrangler d1 migrations apply everyplace --remote --config .output/server/wrangler.json
pnpm exec wrangler d1 execute everyplace --remote --file copy.sql --config .output/server/wrangler.json
```

The script also reads a SQLite file, such as a self-hosted `.data/everyplace.db`. It matches renamed tables, refuses a column the new schema lacks, and prints the rows per table after checking the copy in memory with foreign keys on. The copy turns the triggers off while it inserts, so it adds no revisions, releases or memberships. If the source predates the `apikey` table, the copy creates one key per computer with a legacy token hash. Verify that count on the target. For copied tables, compare its counts with `SELECT count(*)` on both databases before moving the domain. If verification fails, keep traffic on the old deployment and resume writes there. Otherwise switch traffic, verify that requests reach the new Worker and database, then resume writes and jobs only on the new deployment.

## Self-host

Check the [license](../LICENSE) before deploying for a team. Each person still signs in to their own account and profiles. Team members have separate libraries. The image is the one ViteHub writes to `.output/Dockerfile`, with SQLite in a Docker volume. Build on Linux for the architecture you plan to deploy: the Node build bundles a native SQLite library for the build platform. You need Docker Compose, `zip`, Node.js 24.15 and pnpm on the build machine, and a domain with HTTPS.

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

Compose builds `.output` into `everyplace:local`, binds port 3000 to localhost (`EVERYPLACE_PORT` changes it) and keeps the database in the `everyplace-data` volume at `/app/.data`. With the loopback-only Caddy setup below, set `VITEHUB_TRUST_PROXY=1` in `.env` so Everyplace uses the HTTPS scheme for MCP discovery and guide URLs. The proxy must preserve the public `Host` and set `X-Forwarded-Proto` itself. Only enable proxy trust when the backend is reachable solely through trusted paths; don't publish its port directly to the network.

```caddy
everyplace.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

`GET /_vitehub/health` answers `{ ok, checks }` without a sign-in and checks the database. The container's health check uses it. Run one instance because SQLite has one writer and rate limits count in memory.

To update, `git pull`, then `pnpm install --frozen-lockfile && pnpm build && docker compose up -d --build`. Everyplace copies the database to `/app/.data/backups` before it applies new migrations. To back up everything, stop it and copy the volume. `docker compose down -v` deletes the data.

Use the command in **Computers → Add computer** to pair with your server. The Tailscale pairing shortcut works only with the hosted app.

## Bring dead T3 threads back

On a computer with T3, `sync --watch` also supervises dead agent threads. It only records its decisions until you run `everyplace recovery send on`. See [Recovery supervisor](recovery.md).
