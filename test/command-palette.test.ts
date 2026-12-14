import assert from "node:assert/strict"
import { test } from "node:test"
import { rankEntries } from "../app/utils/command-palette.ts"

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

test("the limit applies after ranking", () => {
  const entries = [{ label: "Linear issues" }, { label: "Linear" }, { label: "Linear docs" }]
  assert.deepEqual(labels(rankEntries(entries, "linear", 2)), ["Linear", "Linear issues"])
})
