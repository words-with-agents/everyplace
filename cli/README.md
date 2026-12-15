# Everyplace

Manage skills from the [Everyplace](https://everyplace.dev) CLI. Requires Node.js 22.20 or later.

```sh
npm install everyplace@^0.1.1
npx everyplace org --help
npx everyplace skills --help
```

Use 0.1.1 or later for organization imports. Before the npm release, install the archive produced by `pnpm cli:pack` instead: `npm install /path/to/everyplace/.data/everyplace-0.1.1.tgz`.

In the organization, choose **CLI** to create a token. Preview a directory of skill folders locally, then repeat with `--yes` and an organization management token in `EVERYPLACE_ORG_TOKEN` to publish.

```sh
npx everyplace skills import ./skills --org design
```

## Read a release on the server

Set `EVERYPLACE_SKILL_TOKEN` to a read-only agent token for the selected skills. Pin the exact version returned by the CLI.

```js
import { readSkill } from 'everyplace'

const { files } = await readSkill('design/review@2')
console.log(files['SKILL.md'])
```

The result includes the revision and every file in the release. You can pass `{ token, signal }` as a second argument.

## ViteHub adapter status

The `everyplace/vitehub` export is pending a compatible ViteHub release with [`skillSource` support](https://github.com/vite-hub/vitehub/pull/6991). The CLI and `readSkill` do not require ViteHub.

## Find repeated tool failures

Run this from a project you want to measure. It reads T3 Code's local projection for that exact project root and prints seven UTC days of workflow totals as JSON. No account is needed.

```sh
everyplace workflows --workflow-project "$PWD" --workflow-source t3 \
  --workflow-tool drop.publish --workflow-tool drop.read_drop
everyplace workflows --page 2
```

Repeat the source, project and tool flags to include more history. Each source uses all listed projects and tools. Claude Code (`claude`) and Codex (`codex`) match the working directory recorded in their sessions. Codex includes archived sessions. T3 includes structured Executor evidence, with older invoke calls in a separate series. The same action can appear in more than one source. Compare sources separately.

The CLI stores local evidence for the last 90 UTC days. It uses hashed keys, tool and server names, inferred intent, actor, timing and outcome categories. A user request without an observed action can appear with zero attempts. Text, arguments, URLs, outputs and raw ids stay out of the workflow store. A later successful call in a run can involve a different document. A pending upload has no confirmed delivery.

- Add `--collect-workflows` to an existing gateway command to record reads made by that profile. A gateway request identifies an operation, so retries across requests remain unattributed.
- Add `--workflows` to the gateway or `everyplace mcp` to let that client read saved totals with `get_workflows` and `get_tool_friction`. The client cannot choose projects or start a scan. The separate `get_local_usage` tool in `everyplace mcp` still covers all projects.
- To keep the history current, pass the same selectors to `everyplace sync --watch`. Add `--share-workflows` to `sync` or `workflows` only to send daily names and counts to the current full pairing. Bind the destination with `--workspace <id> --server <url>`. Unpaired data and other pairings have separate stores. Ordinary usage sharing does not include these counts.
- Repeat all prior selectors for a complete upload. Missing sources stop the upload. A completed scan can retract a deleted thread's last row. Stop collecting before changing scope. Run `everyplace workflows --clear-workflows` to clear the current local evidence and selectors. Add `--share-workflows` to retract shared days too. If the upload fails, retry with `everyplace workflows --share-workflows` before collecting again.
