# Everyplace

Everyplace keeps your skills, instructions and MCP connections together. Try a skill in ChatGPT or Claude, then sync it to Codex or Claude Code on your computers.

[Open Everyplace](https://everyplace.dev/dashboard) · [Read the guide](https://everyplace.dev/docs) · [Import existing skills](docs/skill-migration.md) · [Move from CLIProxyAPI and fleetrc](cli/MIGRATION.md)

## Try a skill in chat

1. Open **Skills → Add skill**. Call it `Meeting notes` and set the trigger to `When I paste a meeting transcript`.
2. Under **Steps**, enter the following lines and choose **Create skill**.

   ```text
   List the decisions first.
   List each action with its owner and deadline.
   Mark missing details as unknown.
   ```

3. Choose **Use in Claude** or **Use in ChatGPT**. Review the prompt, choose **Copy & open**, then paste it into the chat with a sample transcript.

The chat gets a copy. To let an agent fetch later edits, [connect it to your profile](https://everyplace.dev/docs#connect-an-agent).

## Sync with Codex or Claude Code

Install Node.js 22.20 or newer. Open **Computers → Add computer** and choose **Manual** to pair this computer. The hosted app defaults to [Tailscale](docs/reference.md#pair-a-computer) for pairing another computer over SSH.

For a personal laptop, choose **Skills only** to exclude profile MCP connections, instructions, scripts and model settings. Choose **Create pairing code** and copy both commands before the dialog closes. Run the first command and enter the one-time code when prompted.

To replace skill links another manager made, run `everyplace sync --adopt-links-from <folder>`. `everyplace unpair` puts them back. See [Pair a computer](docs/reference.md#pair-a-computer).

Choose one watcher per pairing:

- **Foreground:** Leave the second command (`sync --watch`) running on the paired computer.
- **Background (Linux or macOS):** Instead of running the second command, run `everyplace service install --name <name>` from a stable installation of the CLI. If the foreground watcher is already running, stop it with Ctrl+C first. Repeat any `--adopt-links-from <folder>` options from the foreground command when installing. Check the service with `everyplace service status --name <name>`.

When **Computers** shows **Up to date**, start a new agent session and ask it to use `meeting-notes`.

## More guides

- [Run coding agents with ai-harnesses](packages/ai-harnesses/README.md)
- [Run Teleproxy on its own](packages/teleproxy/README.md) or [translate model requests with ai-protocols](packages/ai-protocols/README.md)
- [Check quotas in the macOS menu bar or Windows notification area](desktop/README.md)
- [Bring a ChatGPT review to Claude Code](docs/reference.md#from-chatgpt-to-claude-code)
- Choose **Personal → New organization** and [invite teammates](docs/organization-skills.md). Preview a team library with `everyplace skills import ./skills --org quiver`. Review the preview before adding `--yes` to publish.
- [Share a skill with your team](docs/skill-releases.md)
- [Set up project instructions and MCP connections](https://everyplace.dev/docs#computers)
- [Set up a connection on a computer with no browser](docs/connection-setup.md)
- [Manage a profile](docs/reference.md) and [review agent usage](docs/reference.md#review-agent-usage)
- [Run locally](docs/reference.md#develop) or [self-host with Docker](docs/reference.md#self-host)

## License

The [Business Source License 1.1](LICENSE) allows production use by up to two people across all your installations. Offering Everyplace as a hosted or managed service requires a separate license. Each version becomes Apache 2.0 four years after publication. For other terms, write to hello@onmax.me.
