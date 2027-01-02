# @everyplace/t3-threads

Read the local T3 Code v2 projections without writing to them. This package needs Node 22.20 or newer. It has no package dependencies.

```js
import { t3Home, t3Projects, t3Threads, threadLink } from "@everyplace/t3-threads"
import { homedir } from "node:os"

const dir = t3Home(process.env, homedir())
console.log(t3Projects(dir, "owner/repo"))
const thread = t3Threads(dir, ["my-native-session-id"]).get("my-native-session-id")
if (thread?.current) console.log(threadLink(thread))
```

Use `@everyplace/t3-threads/links` in a browser. `parseThread` and `threadLink` preserve both ids in a v2 link. The short form `t3:<thread>` is local and literal. Check the environment before resolving a scoped link on a machine.

`showThread({ t3, dir, thread })` runs the installed T3 CLI. It returns a view on success, null for a confirmed absent thread and undefined when the CLI fails. Database access errors propagate. `readLatestRuns(dir, since, tracked)` returns latest runs including failed and interrupted turns. When `tracked` is empty, it returns only failed, interrupted and cancelled ones. Callers decide whether to retry and how to send a message.

Use `pnpm --filter @everyplace/t3-threads test` from the workspace. The package is private and ships under Everyplace’s Business Source License.
