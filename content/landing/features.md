# Features: Everyplace

Based on: the app, CLI, guide and founder feedback. Pre-launch. No public pricing or customer claims. Live below means implemented in the app.

| Feature | What it does | Plan | Status | Source |
|---|---|---|---|---|
| MCP connections | Save an app’s address, copy its configuration into an agent and sign in to the app there. The Everyplace connector can list saved names. | all | live | app/components/everyplace/ConnectionsView.vue, server/utils/agent-mcp.ts |
| Skill library | Write a skill, edit its Markdown or import a SKILL.md from a file, npm, GitHub or a website. | all | live | app/components/everyplace/AddSkillForm.vue |
| Share skills with agents | Send selected instructions to a single Claude or ChatGPT conversation or authorize a compatible agent to read the current library. | all | live | shared/chat.ts, server/routes/mcp.ts |
| Share skills with other people | Share a reusable skill with someone else. The sharing method and permissions are still open. | TBD | planned | Founder, no person-to-person flow found in the app |
| Computer sync | Publish a skill once and let paired computers running the watcher fetch it and link it into local agent folders. | all | live | cli/src/main.mjs, cli/src/apply.mjs |
| Profiles | Keep personal and work skills, instructions, connections and computers separate. | all | live | server/utils/everyplace.ts |
| Project setup | Link instructions and MCP server addresses into a trusted project with the optional project flag. | all | live | cli/src/apply.mjs |
| Import existing setups | Review an Executor export or inventory local skills with the CLI before choosing which to bring into Everyplace. | all | live | app/components/everyplace/ExecutorImport.vue, cli/src/migrate.mjs |
| Computer status | Check the revision each machine has received and run checks for missing files, disk space and memory. | all | live | app/components/everyplace/DoctorView.vue |

## Integrations

- Claude and ChatGPT can use a selection pasted into a chat. Live access requires an authorized MCP client (docs/guide.md).
- Claude Code and Codex can use local skills and linked project instructions (cli/src/apply.mjs).
- Executor supplies app connections. Tailscale can help pair a second computer (README.md).

## Limits

- A pasted selection is a snapshot. Publishing to computers requires a running watcher. An offline computer catches up when it reconnects (docs/guide.md).
- An MCP address travels with the profile. Each agent still needs its own sign-in to the service (README.md).
- A profile belongs to one account. Avoid promises of team profiles, public skill links or support for every AI tool (server/utils/everyplace.ts).
