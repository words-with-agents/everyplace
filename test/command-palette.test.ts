import assert from "node:assert/strict"
import { test } from "node:test"
import { rankEntries, rankMatches } from "../shared/command-palette.ts"
import { searchCatalog } from "../app/utils/connection-catalog.ts"
import { connectionSearchText } from "../app/utils/connection-migration.ts"

const labels = (entries: { label: string }[]) => entries.map(entry => entry.label)

test("an empty query keeps the order and the limit", () => {
  const entries = [{ label: "Home" }, { label: "Skills" }, { label: "Connections" }]
  assert.deepEqual(labels(rankEntries(entries, "  ", 2)), ["Home", "Skills"])
})

test("exact, prefix and word matches come before other matches", () => {
  const entries = [
    { label: "Release notes", keywords: "notion" },
    { label: "Notion export" },
    { label: "Ask Notion" },
    { label: "Notion" },
    { label: "Unnotionable" },
  ]
  assert.deepEqual(labels(rankEntries(entries, "Notion")), ["Notion", "Notion export", "Ask Notion", "Unnotionable", "Release notes"])
})

test("every word of the query must match the label or the keywords", () => {
  const entries = [
    { label: "deploy-preview", keywords: "github skill" },
    { label: "deploy-preview", keywords: "local script" },
    { label: "Doctor" },
  ]
  assert.deepEqual(rankEntries(entries, "deploy  github"), [entries[0]])
  assert.deepEqual(rankEntries(entries, "missing"), [])
})

test("short queries match word starts in descriptions and substrings in names", () => {
  const entries = [
    { label: "release", description: "Build guides" },
    { label: "layout", description: "Build UI components" },
    { label: "builder" },
  ]
  assert.deepEqual(labels(rankEntries(entries, "UI")), ["builder", "layout"])
})

test("names containing every query term rank above description matches", () => {
  const entries = [
    { label: "audit", description: "Review changes" },
    { label: "review-changes" },
    { label: "Review changes" },
  ]
  assert.deepEqual(labels(rankEntries(entries, "review changes")), ["Review changes", "review-changes", "audit"])
})

test("the limit applies after ranking", () => {
  const entries = [{ label: "Linear issues" }, { label: "Linear" }, { label: "Linear docs" }]
  assert.deepEqual(labels(rankEntries(entries, "linear", 2)), ["Linear", "Linear issues"])
})

test("connection search includes saved names, hostnames and catalog aliases", () => {
  const keywords = connectionSearchText({
    app: { slug: "calendar-provider", name: "Calendar", accounts: [], status: "direct" },
    catalogName: "Google Calendar",
    items: [{ name: "Work account", body: "https://mcp.example.test/calendar" }],
  })
  const entry = { label: "Calendar", keywords }
  for (const query of ["work mcp.example.test", "calendar-provider", "Google Calendar"])
    assert.deepEqual(rankEntries([entry], query), [entry])
})

test("catalog ranking keeps matches by ID and category after label matches", () => {
  const calendar = { id: "scheduling-calendar", name: "Google Calendar", category: "Scheduling" }
  const app = { id: "scheduler", name: "Scheduling", category: "Scheduling" }
  const apps = [calendar, app]
  const preview = (query: string) => rankMatches(searchCatalog(apps, query, "All categories")
    .map(match => ({ label: match.name })), query, 5)
  assert.deepEqual(labels(preview("scheduling")), [app.name, calendar.name])
  assert.deepEqual(labels(preview(calendar.id)), [calendar.name])
})

test("rankEntries scores separator word starts, substring hits, multi-term labels and ties identically", () => {
  const entries = [
    { label: "alpha-beta/gamma", description: "First description match" },
    { label: "pre_gamma_post" },
    { label: "ungammaed" },
    { label: "gamma.tool" },
    { label: "gamma" },
    { label: "other", keywords: "gamma helper" },
    { label: "second", description: "Contains gamma word" },
  ]
  assert.deepEqual(labels(rankEntries(entries, "  GAMMA  ")), [
    "gamma",
    "gamma.tool",
    "alpha-beta/gamma",
    "pre_gamma_post",
    "ungammaed",
    "other",
    "second",
  ])
  // Multi-word query containing spaces still distinguishes contiguous label hits from split-term hits.
  const multi = [
    { label: "unrelated", description: "bar and foo" },
    { label: "bar-foo" },
    { label: "prefix bar foo suffix" },
    { label: "bar foo" },
  ]
  assert.deepEqual(labels(rankEntries(multi, "bar  foo")), ["bar foo", "prefix bar foo suffix", "bar-foo", "unrelated"])
})
