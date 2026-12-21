import assert from "node:assert/strict"
import { test } from "node:test"
import { skillSlug } from "../shared/skill-import.ts"
import { newDraft } from "../app/utils/guided-skill.ts"
import { recommended, savedWorkflow, workflowBody } from "../app/utils/workflows.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

function skill(draft: ReturnType<typeof newDraft>) {
  return { kind: "skill" as const, id: "it_test", version: 2, name: skillSlug(draft.title), body: workflowBody(draft), source: "" }
}

test("workflows reopen with the same apps, checks and paragraphs, without storing setup URLs", () => {
  const draft = structuredClone(recommended[0]!.draft)
  draft.title = 'Review "team" notes'
  draft.text = "Decisions\n\nCheck first: ask for owners.\nKeep deadlines."
  draft.outputs[0]!.url = "https://example.test"
  const item = skill(draft)
  assert.equal(item.name, "review-team-notes")
  assert.doesNotMatch(item.body, /https:/)
  assert.match(item.body, /ask for approval before each external change/)
  const restored = savedWorkflow(item)
  assert.deepEqual(restored?.item, { id: "it_test", version: 2 })
  delete draft.outputs[0]!.url
  assert.deepEqual(restored?.draft, { ...draft, row: 4 })
})

test("chat-only drafts and recommendations reopen with their original instructions", () => {
  const chat = { ...newDraft(), title: "Shorten", text: "Summarize in a sentence." }
  assert.match(skill(chat).body, /Return the result in chat/)
  for (const draft of [chat, ...recommended.map(entry => entry.draft)]) {
    assert.deepEqual(savedWorkflow(skill(draft))?.draft, { ...draft, row: 4 })
    for (const app of [...draft.inputs, ...draft.outputs]) {
      if (app.id !== ":paste") assert.equal(catalog.find(a => a.id === app.id)?.name, app.name)
    }
  }
})

test("shared, imported and manually restructured skills stay in the full editor", () => {
  const item = skill(recommended[0]!.draft)
  for (const change of [
    { kind: "instruction" as const }, { source: "repo" }, { managed: true }, { shared: true }, { name: "renamed" },
    { body: item.body.replace("workflow: {", "workflow: invalid") },
    { body: item.body.replace("Start with:", "Read:") },
    { body: item.body + "\nAnother rule\n" },
  ]) assert.equal(savedWorkflow({ ...item, ...change }), undefined)
})
