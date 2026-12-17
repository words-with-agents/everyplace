import assert from "node:assert/strict"
import test from "node:test"
import { summarize } from "whatfrees"
import { diskCategories } from "../cli/src/disk-categories.mjs"

const entry = (source, path, frees, verdict = "safe", precision = "exact") => ({
  id: `${source}:${path}`, source, what: source, path, verdict, evidence: ["private evidence"], lastUsed: null,
  bytes: { frees, apparent: frees, shared: 0, precision }, command: `rm -rf -- ${path}`,
})
const summary = entries => summarize({
  schema: "whatfrees/report@1", disk: [], unexplained: [], totals: { safe: 0, orphan: 0, ask: 0, unsaved: 0 },
  skipped: [], partial: false, budget: { ms: 5000, spent: 10 }, next: [], entries,
})

test("groups what is safe to free by source, largest first, with no path", () => {
  const categories = diskCategories(summary([
    entry("pnpm-store", "/home/private/.pnpm-store", 100),
    entry("build-output", "/home/private/app/.nuxt", 300),
    entry("build-output", "/home/private/app/.nuxt/cache", 50),
    entry("build-output", "/home/private/web/.output", 200),
    entry("docker", "/home/private/docker", 900, "ask"),
    entry("playwright", "/home/private/browsers", 70, "safe", "lower-bound"),
    entry("worktrees", "/home/private/tree", 400),
    entry("build-output", "/home/private/tree/node_modules", 250),
  ]))
  assert.deepEqual(categories, [
    { source: "build-output", atLeast: 500, atMost: 500, entries: 2 },
    { source: "worktrees", atLeast: 400, atMost: 400, entries: 1 },
    { source: "pnpm-store", atLeast: 100, atMost: 100, entries: 1 },
    { source: "playwright", atLeast: 70, atMost: null, entries: 1 },
  ])
  assert.doesNotMatch(JSON.stringify(categories), /private/)
})

test("leaves out sources whose id the server would reject", () => {
  assert.deepEqual(diskCategories(summary([entry("/private/source", "/home/private/a", 10), entry("Custom Source", "/home/private/b", 10)])), [])
})
