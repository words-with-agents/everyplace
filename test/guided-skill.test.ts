import assert from "node:assert/strict"
import { test } from "node:test"
import { skillSlug } from "../shared/skill-import.ts"
import { availableConnectionApps } from "../app/utils/connection-migration.ts"
import { groupApps } from "../app/utils/app-groups.ts"
import { examples, instructions, newDraft } from "../app/utils/guided-skill.ts"
import { connectionCatalog } from "../app/utils/connection-catalog.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

test("all apps appear once outside All, including uncategorized apps", () => {
  const apps = connectionCatalog(catalog)
  const groups = groupApps(apps)
  assert.equal(groups.get("All"), apps)
  assert.ok(groups.get("Meetings")?.some(app => app.id === "granola"))
  groups.delete("All")
  assert.equal([...groups.values()].flat().length, apps.length)
  assert.deepEqual(new Set([...groups.values()].flat()), new Set(apps))
})

test("examples only suggest instructions, and custom starts blank", () => {
  for (const example of examples) {
    const draft = newDraft(example)
    assert.deepEqual(draft.inputs, [])
    assert.deepEqual(draft.outputs, [])
    assert.equal(draft.check, "")
    assert.match(instructions(draft), /Return the result in chat/)
  }
  assert.equal(newDraft(examples.at(-1)!).text, "")
})

test("preview includes the check and requested destinations but no connection addresses", () => {
  const draft = newDraft(examples[0]!)
  draft.inputs.push({ id: ":file", name: "File", category: "Documents" })
  draft.outputs.push(...connectionCatalog(catalog).filter(a => ["notion", "linear"].includes(a.id)))
  draft.check = "Verify dates"
  const text = instructions(draft)
  for (const part of ["File", "Verify dates", "Notion", "Linear", "ask for approval"]) assert.ok(text.includes(part))
  assert.doesNotMatch(text, /https:|in chat/)
})

test("a task name truncated at a word boundary ends with a letter", () => {
  const word = "a".repeat(63)
  assert.equal(skillSlug(word + " task"), word)
  assert.equal(skillSlug(word + "b task"), word + "b")
})

test("a renamed direct connection needs no second setup", () => {
  const apps = connectionCatalog(catalog).filter(a => a.id === "linear")
  assert.equal(apps.length, 1)
  const saved = [{ name: "Team issues", body: "https://mcp.linear.app/mcp" }]
  assert.deepEqual(availableConnectionApps(apps, saved, []), [])
})
