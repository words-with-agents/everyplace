# @everyplace/ai-usage

Dependency-free ES module used by the local Everyplace CLI and Usage page. Works in Node 22.12 or newer and in browser bundles.

```js
import { aggregateUsage, codexTokens } from "@everyplace/ai-usage"

const rows = aggregateUsage([{
  id: "request-1", source: "codex", model: "gpt-5.5", actor: "automation",
  tokens: codexTokens({ input_tokens: 100, cached_input_tokens: 80, output_tokens: 10 }),
}], { groupBy: "actor" })
// rows[0].totalTokens === 110 and rows[0].cacheHitRate === 0.8
```

Normalize provider counters with `claudeTokens` or `codexTokens`. Pass per-request values, never cumulative session totals. The report merges repeats of each source, session and request ID by their largest counters. Omit IDs for events already deduplicated by a store. Group by actor, source, model, session, project, run or PR. Supply opaque labels for any identifiers you need to keep private.

Use `costUsd` for measured costs, including zero. Other calls use `priceFor` and the optional `prices` override map of USD per million tokens. Estimates use standard rates and the five-minute Claude cache write rate. Higher context tiers and fast or batch rates are excluded. A missing cost stays null, and unpriced tokens count separately. Cache hit rate is null with no prompt tokens.

Run `pnpm --filter @everyplace/ai-usage test`. The workspace package is private. The repository license applies.
