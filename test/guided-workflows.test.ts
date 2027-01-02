import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { skillSlug } from "../shared/skill-slug.ts"
import { newDraft } from "../app/utils/guided-skill.ts"
import { recommended, savedWorkflow, workflowBody } from "../app/utils/workflows.ts"
import { decodeCatalogSnapshot } from "../app/utils/connection-catalog.ts"
import rawCatalog from "../public/executor-catalog.v2.json" with { type: "json" }

const catalog = decodeCatalogSnapshot(rawCatalog)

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
  const replaceJson = (raw: string) => item.body.replace(/^# everyplace-workflow: .+$/m, `# everyplace-workflow: ${raw}`)
  for (const change of [
    { kind: "instruction" as const }, { source: "repo" }, { managed: true }, { shared: true }, { name: "renamed" },
    { body: item.body.replace("workflow: {", "workflow: invalid") },
    { body: item.body.replace("Start with:", "Read:") },
    { body: item.body + "\nAnother rule\n" },
    { body: replaceJson("null") },
    { body: replaceJson("[]") },
    { body: replaceJson('"text"') },
    { body: replaceJson("{}") },
    { body: replaceJson('{"inputs":[],"outputs":[]}') },
    { body: replaceJson('{"inputs":[],"outputs":[],"check":123}') },
    { body: replaceJson('{"inputs":"nope","outputs":[],"check":""}') },
    { body: replaceJson('{"inputs":[],"outputs":null,"check":""}') },
    { body: replaceJson('{"inputs":[null],"outputs":[],"check":""}') },
    { body: replaceJson('{"inputs":[[]],"outputs":[],"check":""}') },
    { body: replaceJson('{"inputs":[{"id":"a"}],"outputs":[],"check":""}') },
    { body: replaceJson('{"inputs":[{"id":1,"name":"A"}],"outputs":[],"check":""}') },
    { body: replaceJson('{"inputs":[],"outputs":[{"id":"a","name":2}],"check":""}') },
  ]) assert.equal(savedWorkflow({ ...item, ...change }), undefined)
})

test("WorkflowsView skips recomputing workflow groups when workspace heartbeats keep the same items", async t => {
  let savedWorkflowCalls = 0
  const source = readFileSync(new URL("../app/components/everyplace/WorkflowsView.vue", import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: "WorkflowsView.vue" }).descriptor, { id: "WorkflowsView.vue" })
  const { code } = transformSync(`import { computed } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "../../../shared/skill-slug": { skillSlug },
    "~/utils/guided-skill": { newDraft },
    "~/utils/workflows": {
      recommended,
      savedWorkflow(item: Parameters<typeof savedWorkflow>[0]) {
        savedWorkflowCalls++
        return savedWorkflow(item)
      },
    },
    "./PageHeader.vue": { render: () => null },
  }
  new Function("require", "module", code)((name: string) => modules[name] ?? {}, mod)

  const items = [
    skill(recommended[0]!.draft),
    ...Array.from({ length: 20 }, (_, i) => ({ kind: "skill" as const, id: `s_${i}`, version: 1, name: `skill-${i}`, body: "Body", source: "" })),
  ]
  const workspace = vue.shallowRef({ id: "ws_1", items, machines: [{ id: "m1", lastSeen: 1 }] })
  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const viewComp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  let state: { groups?: { title: string; entries: unknown[] }[] } | undefined
  const Host = vue.defineComponent({
    setup() {
      return () => vue.h(viewComp, {
        workspace: workspace.value,
        ref: (inst: { $?: { setupState?: typeof state } } | null) => {
          state = inst?.$?.setupState
        },
      })
    },
  })
  const app = renderer.createApp(Host)
  app.mount({})
  t.after(() => app.unmount())

  assert.equal(state!.groups![0]!.entries.length, 1)
  assert.equal(savedWorkflowCalls, items.length)

  // Machine heartbeat poll replaces workspace object while keeping the same items reference.
  for (let tick = 1; tick <= 5; tick++) {
    workspace.value = { id: "ws_1", items, machines: [{ id: "m1", lastSeen: 1 + tick * 20_000 }] }
    await vue.nextTick()
    assert.equal(state!.groups![0]!.entries.length, 1)
  }
  assert.equal(savedWorkflowCalls, items.length)

  // Updating items recomputes workflow groups.
  const nextItems = [...items, { ...skill(recommended[1]!.draft), id: "it_test_2" }]
  workspace.value = { id: "ws_1", items: nextItems, machines: [{ id: "m1", lastSeen: 999_999 }] }
  await vue.nextTick()
  assert.equal(state!.groups![0]!.entries.length, 2)
  assert.equal(savedWorkflowCalls, items.length + nextItems.length)
})
