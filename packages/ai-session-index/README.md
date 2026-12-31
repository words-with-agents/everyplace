# @everyplace/ai-session-index

Find human requests in local Claude Code, Codex and T3 Code sessions. Node 22.20 or newer with SQLite FTS5 is required. Install the workspace with pnpm, then run

```sh
node packages/ai-session-index/src/cli.mjs --project "$PWD" "webhook retries"
```

```js
import { sessionSearch } from "@everyplace/ai-session-index"

const search = sessionSearch({ project: process.cwd() })
const { matches } = search({ query: "webhook retries", limit: 5 })
```

Each hit includes a session link, turn, event, timestamp, a short prompt excerpt and up to 20 observed tool names and outcomes. Results are ordered by FTS5 relevance and then recency. A query is a literal sequence of words. The default limit is 10, with a maximum of 50.

The project is an exact absolute working directory match. Other worktrees need a separate search. Each call checks for changed and removed transcripts. The first call can take time because transcript folders can contain many projects. Readers use `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `T3CODE_HOME`, or their standard locations under your home folder. A final unterminated transcript line waits for the next scan. The result’s `skipped` count reports folders and JSONL files that cannot be opened, malformed JSONL files and files with lines over 16 MiB, which are excluded and retried on subsequent searches.

Each project's local SQLite cache contains private prompt text. It excludes tool arguments, tool results and assistant replies. The default directory is `~/.cache/ai-session-index`. Remove the directory to clear it. A caller can set `cache`, `home` and `env` when binding a project. Search has no network client.

Run `pnpm --filter @everyplace/ai-session-index test` from the workspace. This private package uses Everyplace’s Business Source License.
