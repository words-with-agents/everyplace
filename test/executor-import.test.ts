import { itemBatches } from "../shared/items-batch.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as v from "valibot"
import { ItemBody, saveItemsBatchInput } from "../server/utils/everyplace-schemas.ts"
import { addImportItem, executorImport, importSource, importStatus, indexImportItems, legacySkillUpdate, reviewImport, reviewInventory } from "../app/utils/executor-import.ts"
import { createWorkspace, getWorkspaceWithInventory, initializeWorkspaces, saveItem, getWorkspace, updateWorkspace } from "../server/utils/everyplace.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { saveItemsBatch } from "../server/utils/items-batch.ts"
import type { WorkspaceDetail } from "../shared/workspace.ts"
import { privateWorkspaces, testDb } from "./helpers.ts"

const app = { kind: "app", name: "GitHub", slug: "github" }
const skillText = (name: string, text: string) => `---\nname: ${name}\ndescription: ${name}\n---\n\n${text}`
const scope = { kind: "scope", name: "Inbox", id: "inbox-1", access: { gmail: "readOnly" }, recent: true }

test("only known direct servers and scoped Executor IDs produce addresses, recent first", () => {
  const rows = executorImport([app, scope, { ...app, slug: "local", name: "Local" }])
  assert.deepEqual(rows.map(row => row.body), ["https://mcp.executor.sh/mcp?connection=inbox-1", "https://api.githubcopilot.com/mcp/", ""])
  assert.match(rows[0]!.detail, /gmail.*readOnly/)
  assert.equal(importStatus(rows[2]!, []), "Needs setup")
})

test("official hosted apps stay separate from custom apps and self-hosted connections", () => {
  const [airtable, custom, drop] = executorImport([
    { kind: "app", name: "Airtable", slug: "airtable" },
    { kind: "app", name: "Private", slug: "private-airtable" },
    { kind: "app", name: "Drop", slug: "drop" },
  ])
  assert.equal(airtable!.body, "https://mcp.airtable.com/mcp")
  assert.equal(importStatus(airtable!, [{ ...airtable!, body: "https://team.example/mcp" }]), "Name in use")
  assert.equal(importStatus(custom!, []), "Needs setup")
  assert.equal(importStatus(drop!, []), "Needs setup")
})

test("custom apps with names from the hosted catalog still need a server choice", () => {
  const rows = executorImport([
    { kind: "app", name: "OpenSEO", slug: "openseo" },
    { kind: "app", name: "ViteHub Console", slug: "vitehub" },
    { kind: "app", name: "Wispr Flow", slug: "wispr-flow" },
  ])
  assert.deepEqual(rows.map(row => row.body), ["", "", ""])
  assert.deepEqual(rows.map(row => importStatus(row, [])), ["Needs setup", "Needs setup", "Needs setup"])
})

test("Google Workspace apps need setup rather than a URL-only import", () => {
  const rows = executorImport([
    { kind: "app", name: "Gmail", slug: "gmail" },
    { kind: "app", name: "Google Calendar", slug: "google-calendar" },
  ])
  assert.deepEqual(rows.map(row => importStatus(row, [])), ["Needs setup", "Needs setup"])
})

test("rejects extra credentials, arbitrary endpoints, conflicting names and invalid files", () => {
  for (const bad of [
    [], [{ ...scope, token: "secret" }], [{ ...scope, id: "id&key=secret" }], [{ ...scope, access: {} }],
    [{ ...app, url: "https://other.invalid" }], [app, { ...app, name: "github" }],
    [app, { ...app, name: "Second" }], [{ kind: "instruction", name: "../settings", body: "text" }],
    [{ kind: "script", name: "run", body: "text" }],
  ]) assert.throws(() => executorImport(bad))
})

test("the skill example can be saved once and resumed across workspace refreshes", async () => {
  const skill = readFileSync("skills/migrate-from-executor/SKILL.md", "utf8")
  const rows = executorImport(JSON.parse(skill.split("```json")[1]!.split("```")[0]!))
  assert.deepEqual(rows.map(row => row.kind).sort(), ["connection", "connection", "instruction", "skill"])
  const db = testDb()
  const [workspace] = await initializeWorkspaces(db, "user")
  for (const row of rows) {
    assert.equal(importStatus(row, []), "Available")
    await saveItem(db, "user", workspace!.id, row)
  }
  const { items } = await getWorkspace(db, "user", workspace!.id)
  for (const row of rows) assert.equal(importStatus(row, items), "Saved")
  const [github] = executorImport([app])
  assert.equal(importStatus(github!, [{ ...github!, name: "Code" }]), "Saved")
  assert.equal(importStatus(github!, [{ ...github!, body: "https://other.invalid" }]), "Name in use")
})

test("resume recognizes equivalent server URLs but keeps different scopes and edited skills separate", () => {
  const [stripe, inbox] = executorImport([{ ...app, name: "Stripe", slug: "stripe" }, { ...scope, recent: false }])
  assert.equal(importStatus(stripe!, [{ ...stripe!, name: "Payments", body: "https://mcp.stripe.com/" }]), "Saved")
  assert.equal(importStatus(inbox!, [{ ...inbox!, name: "Other", body: "https://mcp.executor.sh/mcp?connection=other" }]), "Available")
  const skill = { kind: "skill", name: "notes", body: "Original" }
  assert.equal(importStatus(skill, [{ ...skill, body: "Edited" }]), "Name in use")
})

test("the same skill text with a different local file requirement is a name conflict", () => {
  const skill = { kind: "skill", name: "notes", body: "Original" }
  const [row] = executorImport([{ ...skill, localFiles: "a".repeat(64) }])
  assert.ok(row?.kind === "skill")
  assert.equal(importStatus(row, [skill]), "Name in use")
  assert.equal(importStatus(row, [{ ...skill, source: "file:skillrc-local" }]), "Name in use")
  assert.equal(importStatus(row, [{ ...skill, source: `file:skillrc-local:${"b".repeat(64)}` }]), "Name in use")
  assert.equal(importStatus(row, [{ ...skill, source: importSource(row) }]), "Saved")
})

test("self-hosted scopes require a separately chosen HTTPS origin, independent of hosted scopes", () => {
  const team = { ...scope, name: "Team", selfHosted: true }
  for (const origin of ["", "http://intranet", "https://a:b@team.example", "https://team.example/mcp", "https://team.example?key=value", "https://team.example/#x"]) {
    const [row] = executorImport([team], origin)
    assert.equal(importStatus(row!, []), "Needs setup")
    assert.equal(row!.body, "")
  }
  assert.throws(() => executorImport([{ ...team, origin: "https://file.example" }]))
  const [work, hosted] = executorImport([team, scope], "https://TEAM.example:8443/")
  assert.equal(work!.body, "https://team.example:8443/mcp?connection=inbox-1")
  assert.equal(hosted!.body, "https://mcp.executor.sh/mcp?connection=inbox-1")
  assert.equal(importStatus(work!, [hosted!]), "Available")
  assert.equal(importStatus(work!, [work!]), "Saved")
})

test("review isolates malformed rows by number and never exposes their contents", () => {
  const report = reviewImport([app, { kind: "skill", name: "Bad name", body: "private" }, { ...scope, token: "secret" }, scope])
  assert.deepEqual(report.skipped, [2, 3])
  assert.deepEqual(report.rows, executorImport([app, scope]))
  assert.doesNotMatch(JSON.stringify(report), /private|secret/)
  assert.throws(() => reviewImport(Array(201).fill(app)))
  assert.throws(() => reviewImport([app, null, app]))
})

test("the entire file must target the current workspace before selecting any rows", () => {
  const skill = { kind: "skill", name: "notes", body: "Read.", profile: "Work" }
  const second = { ...skill, name: "review", localFiles: "a".repeat(64) }
  assert.throws(() => executorImport([skill], "", "Personal"), /Work/)
  assert.throws(() => executorImport([skill], "", "work"), /Work/)
  assert.throws(() => executorImport([skill]), /Work/)
  for (const other of [{ ...second, profile: "Personal" }, { ...second, profile: undefined }, app]) {
    assert.throws(() => executorImport([skill, other], "", "Work"), /mix/)
    assert.throws(() => executorImport([other, skill], "", "Work"), /mix/)
  }
  assert.throws(() => reviewImport([skill, { profile: "Personal" }], "", "Work"), /mix/)
  const { rows, profile } = reviewImport([skill, second], "", "Work")
  assert.equal(profile, "Work")
  assert.equal(rows.length, 2)
  assert.ok(rows[1]?.kind === "skill")
  assert.equal(importSource(rows[1]), "file:skillrc-local:" + second.localFiles)
})

test("renaming and reusing a workspace name cannot retarget Executor files", async () => {
  const db = testDb()
  const [personal, work] = await privateWorkspaces(db, "user")
  assert.ok(personal && work)
  const skill = { kind: "skill" as const, name: "notes", body: "Read.", profile: "Work" }
  const report = { profile: "Work", apps: [{ slug: "github", accounts: [] }] }
  await updateWorkspace(db, "user", work.id, { name: "Studio", logo: null })
  await updateWorkspace(db, "user", personal.id, { name: "Work", logo: null })
  const studio = await getWorkspace(db, "user", work.id)
  assert.equal(reviewImport([skill], "", studio.importProfile).profile, "Work")
  reviewInventory(report, studio.importProfile, [])
  await saveItem(db, "user", studio.id, skill)
  await saveInventory(db, "user", studio.id, { ...report, version: 0 })

  async function rejectReuse(id: string) {
    const other = await getWorkspace(db, "user", id)
    assert.throws(() => reviewImport([skill], "", other.importProfile), /Work/)
    assert.throws(() => reviewInventory(report, other.importProfile, []), /profile/)
    await assert.rejects(saveItem(db, "user", id, skill), { status: 409 })
    await assert.rejects(saveInventory(db, "user", id, { ...report, version: 0 }), { status: 409 })
  }
  await rejectReuse(personal.id)
  await updateWorkspace(db, "user", personal.id, { name: "Personal", logo: null })
  await rejectReuse((await createWorkspace(db, "user", "Work")).id)
})

test("every selected skill checks its profile against the owned workspace before saving", async () => {
  const db = testDb()
  const [personal, work] = await privateWorkspaces(db, "user")
  assert.ok(personal && work)
  const rows = executorImport(["notes", "review"].map(name => ({ kind: "skill", name, body: "Read.", profile: "Work" })), "", work.name)
  const item = v.parse(ItemBody, { ...rows[1], profile: work.name })
  await assert.rejects(saveItem(db, "user", personal.id, item), { status: 409 })
  await assert.rejects(saveItem(db, "other", personal.id, item), { status: 404 })
  assert.deepEqual((await getWorkspace(db, "user", personal.id)).items, [])
  const saved = await saveItem(db, "user", work.id, item)
  assert.equal(saved.name, "review")
  assert.equal(Object.hasOwn(saved, "profile"), false)
})

test("a profile export can upgrade an unchanged legacy file marker exactly once", async () => {
  const db = testDb()
  const [workspace] = await initializeWorkspaces(db, "user")
  assert.ok(workspace)
  const skill = { kind: "skill" as const, name: "notes", body: "Read.\n" }
  const old = await saveItem(db, "user", workspace.id, { ...skill, source: "file:skillrc-local" })
  const bundle = [{ ...skill, profile: workspace.name, localFiles: "a".repeat(64) }]
  const { rows, profile } = reviewImport(bundle, "", workspace.name)
  const [row] = rows
  assert.ok(row?.kind === "skill")
  const update = legacySkillUpdate(row, [old], profile)
  assert.deepEqual(update, { id: old.id, version: old.version })
  assert.equal(legacySkillUpdate(row, [old], undefined), undefined)
  assert.equal(legacySkillUpdate({ ...row, localFiles: true }, [old], profile), undefined)
  for (const mismatch of [{ name: "other" }, { body: "Read." }, { source: "" }, { source: "file:skillrc-local:" + "b".repeat(64) }]) {
    assert.equal(legacySkillUpdate(row, [{ ...old, ...mismatch }], profile), undefined)
  }
  const input = v.parse(ItemBody, { ...skill, ...update, source: importSource(row), profile })
  const saved = await saveItem(db, "user", workspace.id, input)
  assert.equal(saved.body, old.body)
  assert.equal(saved.id, old.id)
  assert.equal(importStatus(row, [saved]), "Saved")
  assert.equal(legacySkillUpdate(row, [saved], profile), undefined)
  await assert.rejects(saveItem(db, "user", workspace.id, input), { status: 409 })
  assert.equal((await getWorkspace(db, "user", workspace.id)).items.length, 1)
})

test("indexed importStatus matches array scan across connections, skills, instructions, and incremental saves", () => {
  const hashA = "a".repeat(64)
  const hashB = "b".repeat(64)
  const baseItems = [
    { kind: "connection", name: "Payments", body: "https://mcp.stripe.com/" },
    { kind: "connection", name: "Broken", body: "not a url" },
    { kind: "connection", name: "GitHub", body: "https://other.invalid/mcp" },
    { kind: "skill", name: "notes", body: "Original", source: "file:skillrc-local" },
    { kind: "skill", name: "review", body: "Check diffs", source: `file:skillrc-local:${hashA}` },
    { kind: "skill", name: "plain", body: "Plain body", source: "file:everyplace-executor.json" },
    { kind: "instruction", name: "rules.md", body: "Rule 1", source: "" },
  ]
  const cases = [
    { kind: "connection", name: "Empty", body: "" },
    { kind: "connection", name: "Stripe", body: "https://mcp.stripe.com" },
    { kind: "connection", name: "github", body: "https://api.githubcopilot.com/mcp/" },
    { kind: "connection", name: "Linear", body: "https://mcp.linear.app/mcp" },
    { kind: "skill", name: "notes", body: "Original", localFiles: true as const },
    { kind: "skill", name: "notes", body: "Original", localFiles: hashA },
    { kind: "skill", name: "notes", body: "Original" },
    { kind: "skill", name: "review", body: "Check diffs", localFiles: hashA },
    { kind: "skill", name: "review", body: "Check diffs", localFiles: hashB },
    { kind: "skill", name: "plain", body: "Plain body" },
    { kind: "skill", name: "PLAIN", body: "Different" },
    { kind: "skill", name: "fresh", body: "New skill" },
    { kind: "instruction", name: "rules.md", body: "Rule 1" },
    { kind: "instruction", name: "RULES.MD", body: "Rule 2" },
    { kind: "instruction", name: "new.md", body: "Rule 3" },
  ]

  // Valid URL items only for array baseline (array scan throws on invalid URL when checking connections).
  const validBase = baseItems.filter(item => item.name !== "Broken")
  const index = indexImportItems(baseItems)
  for (const row of cases) {
    assert.equal(importStatus(row, index), importStatus(row, validBase), `${row.kind}:${row.name}`)
  }

  // Incremental extra index upgrades "Name in use" to "Saved" when the upgraded skill is added.
  const upgraded = { kind: "skill", name: "notes", body: "Original", localFiles: hashA }
  const extra = indexImportItems([])
  assert.equal(importStatus(upgraded, index, extra), "Name in use")
  addImportItem(extra, { kind: "skill", name: "notes", body: "Original", source: `file:skillrc-local:${hashA}` })
  assert.equal(importStatus(upgraded, index, extra), "Saved")

  // Incremental connection save transitions Available -> Saved and conflicting same-name row -> Name in use.
  const linear = { kind: "connection", name: "Linear", body: "https://mcp.linear.app/mcp" }
  const linearConflict = { kind: "connection", name: "linear", body: "https://other.linear.app/mcp" }
  assert.equal(importStatus(linear, index, extra), "Available")
  addImportItem(extra, linear)
  assert.equal(importStatus(linear, index, extra), "Saved")
  assert.equal(importStatus(linearConflict, index, extra), "Name in use")
})

type ImportState = {
  review: (value: unknown) => void
  save: () => Promise<void>
  reset: () => void
  rows: { index: number; status: string; selectable: boolean }[]
  selected: boolean[]
  saved: number
  reviewStale: boolean
  failure: string
}

/** Runs the real component without a DOM. `state` is its setup state. */
function mountImport<Workspace extends { id: string }>(t: TestContext, workspace: vue.ShallowRef<Workspace>, $fetch: (url: string, opts: { body: { items?: Record<string, unknown>[] } }) => Promise<unknown>, { index = indexImportItems, onRefresh = () => {} } = {}) {
  const source = readFileSync(new URL("../app/components/everyplace/ExecutorImport.vue", import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: "ExecutorImport.vue" }).descriptor, { id: "ExecutorImport.vue" })
  const { code } = transformSync(
    `import { computed, ref, shallowRef } from "vue";\n${content}`,
    { loader: "ts", format: "cjs" },
  )
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const globals = { useToast: () => ({ add() {} }), $fetch }
  const modules: Record<string, unknown> = {
    vue,
    "../../utils/action-prompt": { migrationGuidePath: "/guide" },
    "@vueuse/core": { useFileDialog: () => ({ open() {}, onChange() {} }) },
    "./CopyPrompt.vue": { render: () => null },
    "~/utils/connection-migration": { currentConnection: () => undefined },
    "../../../shared/items-batch": { itemBatches },
    "~/utils/executor-import": {
      addImportItem,
      executorOrigin: () => "",
      ImportProfileError: class extends Error {},
      importSource,
      importStatus,
      indexImportItems: index,
      legacySkillUpdate,
      reviewImport,
      reviewInventory,
    },
  }
  new Function("require", "module", ...Object.keys(globals), code)(
    (name: string) => modules[name] ?? {},
    mod,
    ...Object.values(globals),
  )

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
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  let state: ImportState | undefined
  const Host = vue.defineComponent({
    setup() {
      return () => vue.h(comp, {
        workspace: workspace.value,
        onRefresh,
        ref: (inst: { $?: { setupState?: ImportState } } | null) => {
          state = inst?.$?.setupState
        },
      })
    },
  })
  const app = renderer.createApp(Host)
  app.mount({})
  t.after(() => app.unmount())
  return state!
}

test("ExecutorImport indexes workspace items once per items change and avoids re-indexing across save() loops", async t => {
  let indexCalls = 0
  let indexedWorkspaceItems = 0
  const savedRequests: { url: string; body: { items?: Record<string, unknown>[] } }[] = []
  const existingItems = Array.from({ length: 200 }, (_, i) => ({
    id: `it_e_${i}`,
    kind: "connection",
    name: `Existing ${i}`,
    body: `https://mcp.existing${i}.example/mcp`,
    version: 1,
    source: "",
    updatedAt: 1,
  }))
  const workspace = vue.shallowRef({
    id: "ws_1",
    name: "Main",
    importProfile: "default",
    items: existingItems,
    machines: [{ id: "m1", lastSeen: 1 }],
  })
  const state = mountImport(t, workspace, async (url, opts) => {
    savedRequests.push({ url, body: opts.body })
    const items = opts.body.items ?? []
    return {
      revision: items.length,
      results: items.map((item, idx) => ({
        ok: true,
        item: { id: `it_saved_${idx + 1}`, version: 1, ...item },
      })),
    }
  }, {
    index(items) {
      if (items.length > 0) {
        indexCalls++
        indexedWorkspaceItems += items.length
      }
      return indexImportItems(items)
    },
  })

  // Closed modal with no entries must not index workspace items.
  assert.equal(indexCalls, 0)

  // Review 20 new scoped connections and select all of them.
  const payload = Array.from({ length: 20 }, (_, i) => ({
    kind: "scope",
    name: `Scope ${i}`,
    id: `scope-${i}`,
    access: { gmail: "readOnly" },
  }))
  state.review(payload)
  assert.equal(state.rows.length, 20)
  assert.equal(state.saved, 0)
  assert.equal(indexCalls, 1)
  assert.equal(indexedWorkspaceItems, 200)

  // Workspace heartbeat poll with unchanged items does not re-index.
  workspace.value = { ...workspace.value, machines: [{ id: "m1", lastSeen: 20_001 }] }
  await vue.nextTick()
  void state.rows
  assert.equal(indexCalls, 1)

  // Saving all 20 items in one batch POST updates saved count without re-indexing workspace items!
  state.selected = Array(20).fill(true)
  await state.save()
  assert.equal(savedRequests.length, 1)
  assert.equal(savedRequests[0]!.url, "/api/workspaces/ws_1/items/batch")
  assert.equal(savedRequests[0]!.body.items?.length, 20)
  assert.equal(state.saved, 20)
  assert.equal(indexCalls, 1)
  assert.equal(indexedWorkspaceItems, 200)

  // Reset clears added state cleanly.
  state.reset()
  assert.equal(state.rows.length, 0)
  assert.equal(state.saved, 0)
})

/** The dialog over a real library, refreshed the way the page does it: without the text of skills and instructions. */
async function libraryImport(t: TestContext) {
  const db = testDb()
  const [created] = await initializeWorkspaces(db, "user")
  const id = created!.id
  const read = () => getWorkspaceWithInventory(db, "user", id, undefined, undefined, undefined, undefined, "paths", "summary") as Promise<WorkspaceDetail>
  const workspace = vue.shallowRef(await read())
  let asked = 0
  const state = mountImport(t, workspace, async (_url, { body }) => saveItemsBatch(db, "user", id, v.parse(saveItemsBatchInput, body)), { onRefresh: () => { asked++ } })
  const refresh = async () => {
    workspace.value = await read()
    await vue.nextTick()
  }
  const elsewhere = (item: Omit<Parameters<typeof saveItem>[3], "kind">) => saveItem(db, "user", id, { source: "", ...item, kind: "skill" })
  return { state, workspace, refresh, elsewhere, refreshes: () => asked }
}

test("ExecutorImport keeps its review after saving skills and instructions, until somebody else edits one", async t => {
  const { state, workspace, refresh, elsewhere, refreshes } = await libraryImport(t)
  state.review([
    { kind: "skill", name: "draft", body: skillText("draft", "Write the draft.") },
    { kind: "instruction", name: "tone", body: "Be brief." },
    { kind: "app", name: "GitHub", slug: "github" },
    { kind: "skill", name: "later", body: skillText("later", "Not selected.") },
  ])
  state.selected = [true, true, true, false]
  await state.save()
  assert.equal(state.failure, "")
  assert.equal(refreshes(), 1)
  await refresh()

  assert.deepEqual(workspace.value.items.filter(item => item.bodyDeferred).map(item => item.name).sort(), ["draft", "tone"])
  assert.equal(state.reviewStale, false)
  assert.deepEqual(state.rows.map(row => row.status), ["Saved", "Saved", "Saved", "Available"])
  assert.equal(state.saved, 3, "a saved row turns Cancel into Done")

  const { id, version } = workspace.value.items.find(item => item.name === "draft")!
  await elsewhere({ id, version, name: "draft", body: skillText("draft", "Edited elsewhere.") })
  await refresh()
  assert.equal(state.reviewStale, true)
  assert.equal(state.rows.length, 0)
})

test("ExecutorImport reports a skill that somebody else adds under a name still in the review", async t => {
  const { state, refresh, elsewhere } = await libraryImport(t)
  state.review(["draft", "later"].map(name => ({ kind: "skill", name, body: skillText(name, "From the file.") })))
  state.selected = [true, false]
  await state.save()
  await elsewhere({ name: "later", body: skillText("later", "Added elsewhere.") })
  await refresh()
  assert.equal(state.reviewStale, true)
  assert.equal(state.rows.length, 0)
})
