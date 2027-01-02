import * as itemsBatch from "../shared/items-batch.ts"
import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { transformSync } from "esbuild"
import { useInlineEdit } from "vite-hub/ui/headless"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { recordDirectRead } from "../app/utils/connection-migration.ts"
import * as designSheetUtils from "../app/utils/design-sheet.ts"
import * as executorImportUtils from "../app/utils/executor-import.ts"
import * as skillReviewUtils from "../app/utils/skill-review.ts"
import * as skillSourceUtils from "../app/utils/skill-source.ts"
import { problemText } from "../app/utils/services.ts"
import { savedWorkflow, workflowBody } from "../app/utils/workflows.ts"
import { everyplaceItems } from "../server/databases/default/everyplace.ts"
import { readInventory, saveInventory } from "../server/utils/connection-inventory.ts"
import {
  createWorkspace,
  getWorkspaceWithInventory,
  saveItem,
  setTargetDefault,
} from "../server/utils/everyplace.ts"
import { workspaceIndexWithWorkspace } from "../server/utils/organizations.ts"
import * as chatShared from "../shared/chat.ts"
import { DESIGN_SHEET } from "../shared/design-sheet.ts"
import * as doctorShared from "../shared/doctor.ts"
import * as itemRules from "../shared/item-rules.ts"
import { readPreference, readPreferenceComputer, readPreferenceName } from "../shared/read-preference.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as skillFieldsWrite from "../shared/skill-fields-write.ts"
import { applyWorkspacePoll, type Item, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
import { pairComputer, testDb } from "./helpers.ts"

class TestNode {
  tag: string
  props: Record<string, unknown> = {}
  children: TestNode[] = []
  text = ""
  value = ""
  parent: TestNode | null = null
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  ownerDocument: { body: TestNode; createElement: () => TestNode }

  constructor(tag = "div") {
    this.tag = tag
    vue.markRaw(this)
    this.ownerDocument = { body: this, createElement: () => new TestNode() }
  }

  closest() {
    return null
  }

  append(child: TestNode) {
    this.children.push(child)
  }

  setAttribute(name: string, value: unknown) {
    this.props[name] = value
  }

  addEventListener() {}
  removeEventListener() {}
  querySelector() {
    return null
  }
  scrollIntoView() {}
}

function createTestRenderer() {
  return vue.createRenderer<TestNode, TestNode>({
    createElement: (tag: string) => new TestNode(tag),
    createText: (text: string) => {
      const node = new TestNode("#text")
      node.text = text
      return node
    },
    createComment: () => new TestNode("#comment"),
    setText: (node, text) => {
      node.text = text
    },
    setElementText: (node, text) => {
      node.text = text
      node.children = []
    },
    patchProp: (element, prop, _prev, next) => {
      element.setAttribute(prop, next)
    },
    insert(child, parent, anchor) {
      if (child.parent) child.parent.children = child.parent.children.filter(node => node !== child)
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, child)
      child.parent = parent
    },
    remove(child) {
      if (child.parent) child.parent.children = child.parent.children.filter(node => node !== child)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling: node => {
      if (!node.parent) return null
      const index = node.parent.children.indexOf(node)
      return node.parent.children[index + 1] ?? null
    },
  })
}

function nodeText(node: TestNode): string {
  return [node.text, ...node.children.map(nodeText)].join("")
}

function findNode(root: TestNode, predicate: (node: TestNode) => boolean): TestNode | undefined {
  if (predicate(root)) return root
  for (const child of root.children) {
    const match = findNode(child, predicate)
    if (match) return match
  }
  return undefined
}

function invokeProp(node: TestNode, name: string, ...args: unknown[]): unknown {
  const fn = node.props[name]
  assert.equal(typeof fn, "function", `expected function prop ${name}`)
  return Function.prototype.apply.call(fn, null, args)
}

function compileClientSfc(relPath: string, filename: string, prelude: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  return transformSync(`${prelude}${script.content}`, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  }).code
}

function toDetail(res: Awaited<ReturnType<typeof getWorkspaceWithInventory>>): WorkspaceDetail {
  assert.ok(Array.isArray(res.items))
  return {
    ...res,
    items: res.items,
    machines: res.machines.map((m) => {
      assert.ok(
        m.exclusions !== undefined
        && m.overrides !== undefined
        && m.icon !== undefined
        && m.setup !== undefined
        && m.doctor !== undefined
        && m.modelReport !== undefined
        && m.agentFiles !== undefined
        && m.tailscale !== undefined,
      )
      return {
        ...m,
        exclusions: m.exclusions,
        overrides: m.overrides,
        icon: m.icon,
        setup: m.setup,
        doctor: m.doctor,
        modelReport: m.modelReport,
        agentFiles: m.agentFiles,
        tailscale: m.tailscale,
      }
    }),
  }
}

function makeWorkspace(items: Item[], overrides: Partial<WorkspaceDetail> = {}): WorkspaceDetail {
  return {
    id: "ws_test",
    name: "Work",
    importProfile: "Work",
    revision: 1,
    agentAccess: "off",
    agentUsageAccess: false,
    shareSessions: true,
    primaryMachineId: null,
    modelRules: null,
    items,
    machines: [],
    ...overrides,
  }
}

test("body=summary keeps connections, readPreferenceName, and guided workflows inline, defers other bodies, and keeps default backwards-compatible", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const laptop = await pairComputer(db, "owner", id, "laptop")

  const connBody = "https://mcp.linear.app/mcp"
  const conn = await saveItem(db, "owner", id, { kind: "connection", name: "Linear", body: connBody })

  await saveInventory(db, "owner", id, { profile: "Work", version: 0, apps: [{ slug: "linear", accounts: ["saved"] }] })
  const inv = await readInventory(db, "owner", id)
  const verifiedReport = recordDirectRead(inv, "linear", conn, [conn])!
  await saveInventory(db, "owner", id, { profile: "Work", ...verifiedReport })
  const prefBody = readPreference([{ status: "direct", name: "Linear" }], "Work", laptop.machineId)!
  const pref = await saveItem(db, "owner", id, {
    kind: "instruction",
    name: readPreferenceName,
    body: prefBody,
    profile: "Work",
    machineId: laptop.machineId,
  })

  const instrBody = "# Working agreement\n\n" + "Always check tests before pushing.\n".repeat(200)
  const instr = await saveItem(db, "owner", id, { kind: "instruction", name: "AGENTS.md", body: instrBody })

  const scriptBody = "#!/usr/bin/env bash\nset -euo pipefail\n" + "echo ok\n".repeat(200)
  const script = await saveItem(db, "owner", id, { kind: "script", name: "deploy.sh", body: scriptBody })

  const wfBody = workflowBody({
    title: "Weekly digest",
    inputs: [{ id: "linear", name: "Linear", category: "Connections" }],
    outputs: [{ id: "slack", name: "Slack", category: "Connections" }],
    check: "No secrets",
    text: "Summarize the week's completed tickets.",
    row: 4,
  })
  const workflowSkill = await saveItem(db, "owner", id, { kind: "skill", name: "weekly-digest", body: wfBody })

  const proseSkillFront = "---\nname: code-review\ndescription: Review pull requests cleanly\n---\n"
  const proseSkillBody = `${proseSkillFront}\n# Code Review\n\n${"Detailed checklist line.\n".repeat(250)}`
  const proseSkill = await saveItem(db, "owner", id, { kind: "skill", name: "code-review", body: proseSkillBody })

  // A skill that mentions the workflow marker ONLY in prose (not frontmatter) must still be deferred.
  const fakeWfFront = "---\nname: mention-workflow\ndescription: Mentions workflow marker in prose\n---\n"
  const fakeWfBody = `${fakeWfFront}\n# Example\n\n# everyplace-workflow: {"inputs":[],"outputs":[],"check":""}\n${"More prose.\n".repeat(150)}`
  const fakeWf = await saveItem(db, "owner", id, { kind: "skill", name: "mention-workflow", body: fakeWfBody })

  // A skill with sidecar files and workflow marker is managed (files NOT NULL), so it is not a guided workflow and is deferred.
  const managedSkill = await saveItem(db, "owner", id, { kind: "skill", name: "managed-wf", body: wfBody })
  await db.update(everyplaceItems).set({
    files: { "references/notes.md": "ref ".repeat(1000) },
  }).where(eq(everyplaceItems.id, managedSkill.id))

  // Default without body=summary stays 100% backwards-compatible.
  const full = await getWorkspaceWithInventory(db, "owner", id)
  assert.ok(Array.isArray(full.items))
  for (const item of full.items) {
    assert.equal(item.bodyDeferred, undefined)
    assert.equal(item.bodyLength, undefined)
  }
  assert.equal(full.items.find(i => i.id === proseSkill.id)?.body, proseSkillBody)
  assert.equal(full.items.find(i => i.id === instr.id)?.body, instrBody)
  assert.equal(full.items.find(i => i.id === script.id)?.body, scriptBody)

  // Opt-in files=paths&body=summary.
  const summary = await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths", "summary")
  assert.ok(Array.isArray(summary.items))

  const sConn = summary.items.find(i => i.id === conn.id)!
  assert.equal(sConn.body, connBody)
  assert.equal(sConn.bodyDeferred, undefined)
  assert.equal(sConn.bodyLength, undefined)

  const sPref = summary.items.find(i => i.id === pref.id)!
  assert.equal(sPref.body, prefBody)
  assert.equal(sPref.bodyDeferred, undefined)
  assert.equal(sPref.bodyLength, undefined)
  assert.equal(readPreferenceComputer(sPref.body), laptop.machineId)

  const sWorkflow = summary.items.find(i => i.id === workflowSkill.id)!
  assert.equal(sWorkflow.body, wfBody)
  assert.equal(sWorkflow.bodyDeferred, undefined)
  assert.equal(sWorkflow.bodyLength, undefined)
  assert.ok(savedWorkflow(sWorkflow))

  const sProse = summary.items.find(i => i.id === proseSkill.id)!
  assert.equal(sProse.body, proseSkillFront)
  assert.equal(sProse.bodyDeferred, true)
  assert.equal(sProse.bodyLength, proseSkillBody.length)

  const sFakeWf = summary.items.find(i => i.id === fakeWf.id)!
  assert.equal(sFakeWf.body, fakeWfFront)
  assert.equal(sFakeWf.bodyDeferred, true)
  assert.equal(sFakeWf.bodyLength, fakeWfBody.length)

  const sManaged = summary.items.find(i => i.id === managedSkill.id)!
  assert.equal(sManaged.bodyDeferred, true)
  assert.equal(sManaged.bodyLength, wfBody.length)
  assert.equal(sManaged.files, undefined)
  assert.deepEqual(sManaged.filePaths, ["references/notes.md"])
  assert.equal(sManaged.managed, true)

  const sInstr = summary.items.find(i => i.id === instr.id)!
  assert.equal(sInstr.body, "")
  assert.equal(sInstr.bodyDeferred, true)
  assert.equal(sInstr.bodyLength, instrBody.length)

  const sScript = summary.items.find(i => i.id === script.id)!
  assert.equal(sScript.body, "")
  assert.equal(sScript.bodyDeferred, true)
  assert.equal(sScript.bodyLength, scriptBody.length)

  // workspaceIndexWithWorkspace(..., "paths", "summary") matches getWorkspaceWithInventory(..., "paths", "summary").
  const bundled = await workspaceIndexWithWorkspace(db, "owner", null, id, "paths", "summary")
  assert.deepEqual(bundled.workspace, summary)

  // body=summary alone (without files=paths) preserves inline files while deferring bodies.
  const summaryWithFiles = await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, undefined, "summary")
  assert.ok(Array.isArray(summaryWithFiles.items))
  const smManaged = summaryWithFiles.items.find(i => i.id === managedSkill.id)!
  assert.equal(smManaged.bodyDeferred, true)
  assert.equal(smManaged.bodyLength, wfBody.length)
  assert.equal(smManaged.files?.["references/notes.md"], "ref ".repeat(1000))

  // Delta poll with have=<rev> + files=paths + body=summary returns summary for changed items.
  const revBefore = summary.revision
  await setTargetDefault(db, "owner", id, { itemIds: [proseSkill.id], agent: "claude", enabled: false })
  const deltaPoll = await getWorkspaceWithInventory(db, "owner", id, null, String(revBefore), null, null, "paths", "summary")
  assert.equal(deltaPoll.items, null)
  const deltaProse = deltaPoll.delta?.items.find(i => i.id === proseSkill.id)
  assert.ok(deltaProse)
  assert.equal(deltaProse.body, proseSkillFront)
  assert.equal(deltaProse.bodyDeferred, true)
  assert.equal(deltaProse.bodyLength, proseSkillBody.length)

  // Future have fallback preserves files=paths & body=summary.
  const futureFallback = await getWorkspaceWithInventory(db, "owner", id, null, String(deltaPoll.revision + 50), null, null, "paths", "summary")
  assert.ok(Array.isArray(futureFallback.items))
  assert.equal(futureFallback.items.find(i => i.id === proseSkill.id)?.bodyDeferred, true)
  assert.equal(futureFallback.items.find(i => i.id === instr.id)?.body, "")

  // since poll with files=paths & body=summary.
  const sinceIdle = await getWorkspaceWithInventory(db, "owner", id, String(deltaPoll.revision), null, null, null, "paths", "summary")
  assert.equal(sinceIdle.items, null)
  const sinceMoved = await getWorkspaceWithInventory(db, "owner", id, String(revBefore), null, null, null, "paths", "summary")
  assert.ok(Array.isArray(sinceMoved.items))
  assert.equal(sinceMoved.items.find(i => i.id === proseSkill.id)?.body, proseSkillFront)
  assert.equal(sinceMoved.items.find(i => i.id === proseSkill.id)?.bodyDeferred, true)
  assert.equal(sinceMoved.items.find(i => i.id === instr.id)?.body, "")
})

test("SQL frontmatter extraction matches skillFields(), diagnoseItems(), and startupCost() across all 9 edge cases", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "EdgeCases")

  const cases: { name: string; body: string }[] = [
    // 1. LF frontmatter
    { name: "01-lf", body: "---\nname: 01-lf\ndescription: Standard LF frontmatter\n---\n\n# Heading\n\nBody text.\n" },
    // 2. CRLF frontmatter
    { name: "02-crlf", body: "---\r\nname: 02-crlf\r\ndescription: Standard CRLF frontmatter\r\n---\r\n\r\n# Heading\r\n\r\nBody text.\r\n" },
    // 3. BOM + LF and BOM + CRLF
    { name: "03-bom-lf", body: "\uFEFF---\nname: 03-bom-lf\ndescription: UTF-8 BOM with LF\n---\n\nBody\n" },
    { name: "03-bom-crlf", body: "\uFEFF---\r\nname: 03-bom-crlf\r\ndescription: UTF-8 BOM with CRLF\r\n---\r\n\r\nBody\r\n" },
    // 4. EOF closing fence (LF, CRLF, empty)
    { name: "04-eof-lf", body: "---\nname: 04-eof-lf\ndescription: Closing fence at EOF\n---" },
    { name: "04-eof-crlf", body: "---\r\nname: 04-eof-crlf\r\ndescription: CRLF closing at EOF\r\n---" },
    { name: "04-empty-front", body: "---\n---\n\n# No fields\n" },
    // 5. No frontmatter (plain markdown + HR, and non-fence ---foo)
    { name: "05-no-front", body: "# Plain markdown\n\nIntro\n\n---\n\nAfter horizontal rule.\n" },
    { name: "05-not-fence", body: "---not-a-fence\nname: nope\ndescription: nope\n---\nBody\n" },
    // 6. Unclosed frontmatter (editable must stay false/false!)
    { name: "06-unclosed", body: "---\nname: 06-unclosed\ndescription: Missing closing fence\n# Body started without closing" },
    // 7. Horizontal rule inside body (pure LF and mixed CRLF frontmatter + LF HR!)
    { name: "07-hr-lf", body: "---\nname: 07-hr-lf\ndescription: Has HR in body\n---\n\nPart 1\n\n---\n\nPart 2\n" },
    { name: "07-hr-mixed-crlf", body: "---\r\nname: 07-hr-mixed-crlf\r\ndescription: CRLF frontmatter with LF HR\r\n---\r\n\r\nPart 1\n---\nPart 2\n" },
    // 8. Multi-byte UTF-8 (accents, CJK, emoji)
    { name: "08-utf8", body: "---\nname: 08-utf8\ndescription: \"Español café 日本語\"\n---\n\n😀 Contenido en español 日本語 y más texto.\n" },
    { name: "08-limit", body: "x".repeat(39_999) + "😀" },
    // 9. Empty body
    { name: "09-empty", body: "" },
    // 10. Very long skill (>40,000 chars) to verify diagnoseItems() length warning parity!
    { name: "10-long", body: `---\nname: 10-long\ndescription: Very long skill\n---\n\n${"x".repeat(42_000)}` },
  ]

  for (const entry of cases) {
    await saveItem(db, "owner", id, { kind: "skill", name: entry.name, body: entry.body })
  }
  await saveItem(db, "owner", id, {
    kind: "instruction",
    name: "AGENTS.md",
    body: "# Global instructions\n\n" + "Rule line.\n".repeat(400),
  })

  const full = toDetail(await getWorkspaceWithInventory(db, "owner", id))
  const summary = toDetail(await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths", "summary"))

  for (const entry of cases) {
    const fullItem = full.items.find(i => i.name === entry.name)!
    const sumItem = summary.items.find(i => i.name === entry.name)!
    assert.equal(sumItem.bodyDeferred, true, `${entry.name}: expected bodyDeferred`)
    assert.deepEqual(
      skillFields.skillFields(sumItem.body),
      skillFields.skillFields(fullItem.body),
      `${entry.name}: skillFields parity`,
    )
    assert.equal(
      skillFields.skillDescription(sumItem.body),
      skillFields.skillDescription(fullItem.body),
      `${entry.name}: skillDescription parity`,
    )
  }

  // Exact parity for diagnoseItems() and startupCost()!
  assert.deepEqual(doctorShared.diagnoseItems(summary.items), doctorShared.diagnoseItems(full.items))
  assert.deepEqual(doctorShared.startupCost(summary), doctorShared.startupCost(full))
})

test("applyWorkspacePoll preserves hydrated body when version is unchanged and drops stale body when version bumps", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  await pairComputer(db, "owner", id, "laptop")
  const s1BodyV1 = "---\nname: one\ndescription: First\n---\n\nFull body v1\n"
  const s2BodyV1 = "---\nname: two\ndescription: Second\n---\n\nFull body two\n"
  const s1 = await saveItem(db, "owner", id, { kind: "skill", name: "one", body: s1BodyV1 })
  const s2 = await saveItem(db, "owner", id, { kind: "skill", name: "two", body: s2BodyV1 })
  const files1 = { "references/a.md": "A content" }
  await db.update(everyplaceItems).set({ files: files1 }).where(eq(everyplaceItems.id, s1.id))

  const boot = toDetail(await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths", "summary"))
  assert.equal(boot.items.find(i => i.id === s1.id)?.bodyDeferred, true)
  assert.equal(boot.items.find(i => i.id === s2.id)?.bodyDeferred, true)

  // Hydrate both items in memory (clearing bodyDeferred & bodyLength, setting full body + files).
  const hydrated: WorkspaceDetail = {
    ...boot,
    items: boot.items.map(item => {
      if (item.id === s1.id) {
        const { bodyDeferred: _d, bodyLength: _l, ...rest } = item
        return { ...rest, body: s1BodyV1, files: files1 }
      }
      if (item.id === s2.id) {
        const { bodyDeferred: _d, bodyLength: _l, ...rest } = item
        return { ...rest, body: s2BodyV1 }
      }
      return item
    }),
  }

  // 1. Idle poll preserves exact workspace reference and hydrated bodies.
  const idle: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(hydrated.revision), null, null, "paths", "summary")
  assert.equal(applyWorkspacePoll(hydrated, idle), hydrated)

  // 2. Delta poll with unchanged version (targetDefaults updated) preserves hydrated body & files and clears bodyDeferred!
  await setTargetDefault(db, "owner", id, { itemIds: [s1.id], agent: "codex", enabled: false })
  const sameVersionDelta: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(hydrated.revision), null, null, "paths", "summary")
  const afterSameVersion = applyWorkspacePoll(hydrated, sameVersionDelta)!
  const kept1 = afterSameVersion.items.find(i => i.id === s1.id)!
  const kept2 = afterSameVersion.items.find(i => i.id === s2.id)!
  assert.equal(kept1.body, s1BodyV1)
  assert.equal(kept1.bodyDeferred, undefined)
  assert.deepEqual(kept1.files, files1)
  assert.equal(kept1.targetDefaults?.codex, false)
  assert.equal(kept2.body, s2BodyV1)
  assert.equal(kept2.bodyDeferred, undefined)

  // 3. Delta poll where s1's version bumps (v1 -> v2) drops stale body & files and restores bodyDeferred: true!
  const s1BodyV2 = "---\nname: one\ndescription: Updated\n---\n\nBrand new v2 prose\n"
  await db.update(everyplaceItems).set({
    body: s1BodyV2,
    version: 2,
    files: { "references/a.md": "Updated A" },
  }).where(eq(everyplaceItems.id, s1.id))
  const bumpedDelta: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(afterSameVersion.revision), null, null, "paths", "summary")
  const afterBump = applyWorkspacePoll(afterSameVersion, bumpedDelta)!
  const bumped1 = afterBump.items.find(i => i.id === s1.id)!
  const untouched2 = afterBump.items.find(i => i.id === s2.id)!
  assert.equal(bumped1.version, 2)
  assert.equal(bumped1.bodyDeferred, true)
  assert.equal(bumped1.bodyLength, s1BodyV2.length)
  assert.equal(bumped1.body, "---\nname: one\ndescription: Updated\n---\n")
  assert.equal(bumped1.files, undefined)
  assert.equal(untouched2.body, s2BodyV1)
  assert.equal(untouched2.bodyDeferred, undefined)

  // 4. Full refresh poll preserves hydrated body only for unchanged version (s2), not bumped version (s1).
  const fullRefresh: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths", "summary")
  const afterFull = applyWorkspacePoll(afterSameVersion, fullRefresh)!
  assert.equal(afterFull.items.find(i => i.id === s1.id)?.bodyDeferred, true)
  assert.equal(afterFull.items.find(i => i.id === s2.id)?.body, s2BodyV1)
  assert.equal(afterFull.items.find(i => i.id === s2.id)?.bodyDeferred, undefined)
})

test("ItemEditor fails closed while bodyDeferred is true, hydrates draft cleanly without marking dirty, and saves once hydrated", async (t) => {
  const inlineEditCode = compileClientSfc("../app/components/ui/InlineEdit.vue", "InlineEdit.vue", "")
  const inlineEditMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", inlineEditCode)(
    (name: string) => ({ vue, "vite-hub/ui/headless": { useInlineEdit } })[name] ?? {},
    inlineEditMod,
  )
  const editorCode = compileClientSfc(
    "../app/components/everyplace/ItemEditor.vue",
    "ItemEditor.vue",
    `import { ref, shallowRef, useTemplateRef, computed, watch, onMounted, onBeforeUnmount } from "vue";\n`,
  )
  const stub = { render: () => null }
  const loadErrorStub = {
    props: ["title", "label", "description"],
    emits: ["retry"],
    render(this: { title: string; description?: string; label?: string; $emit: (ev: string) => void }) {
      return vue.h("div", { role: "alert" }, [this.title, this.description, vue.h("button", { onClick: () => this.$emit("retry") }, this.label ?? "Retry")])
    },
  }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "vite-hub/ui") {
      const layout = vue.defineComponent({ inheritAttrs: false, setup(_, { slots }) {
        return () => Object.values(slots).map(slot => slot?.({}))
      } })
      return { DocumentEditor: layout, DocumentHeaderRow: layout }
    }
    if (name === "@vueuse/core") return { useEventListener() {}, formatTimeAgo: () => "" }
    if (name === "../ui/InlineEdit.vue") return inlineEditMod.exports.default
    if (name === "./LoadError.vue") return loadErrorStub
    if (name === "../../../shared/item-rules") return itemRules
    if (name === "../../../shared/skill-fields") return skillFields
    if (name === "../../../shared/skill-fields-write") return skillFieldsWrite
    if (name === "../../utils/skill-import") return { importSkills: async () => { throw new Error("must not call importSkills while deferred") } }
    return name.endsWith(".vue") ? stub : undefined
  }

  const globals = {
    HTMLInputElement: TestNode,
    HTMLElement: TestNode,
    window: {},
    requestAnimationFrame: () => 0,
  }
  for (const [k, val] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: val, configurable: true })
  }
  t.after(() => {
    for (const k of Object.keys(globals)) Reflect.deleteProperty(globalThis, k)
  })

  const requests: { url: string; method?: string; body?: unknown }[] = []
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useToast", "useRouter", "$fetch", editorCode)(
    load,
    mod,
    () => ({ add() {} }),
    () => ({ beforeEach: () => () => {} }),
    async (url: string, init?: { method?: string; body?: unknown }) => {
      requests.push({ url, method: init?.method, body: init?.body })
      const body = init?.body && typeof init.body === "object" ? init.body : {}
      return { id: "it_inst1", kind: "instruction", name: "AGENTS.md", body: "", source: "", version: 2, updatedAt: 2, ...body }
    },
  )

  const deferredInstruction: Item = {
    id: "it_inst1",
    kind: "instruction",
    name: "AGENTS.md",
    body: "",
    bodyDeferred: true,
    bodyLength: 1200,
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const itemRef = vue.shallowRef<Item>(deferredInstruction)
  const loadingRef = vue.ref(true)
  const errorRef = vue.ref<string | null>(null)
  let retried = 0
  const workspace = makeWorkspace([deferredInstruction])
  let exposed: { finishEditing: () => Promise<boolean> } | null = null

  const renderer = createTestRenderer()
  const button = { props: ["label", "disabled"], render(this: { label: string; disabled: boolean }) { return vue.h("button", { label: this.label, disabled: this.disabled }) } }
  const blockEditorStub = {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    render(this: { modelValue: string; $emit: (ev: string, val: string) => void }) {
      return vue.h("div", { "data-block-editor": "true", value: this.modelValue, onUpdateModelValue: (v: string) => this.$emit("update:modelValue", v) }, this.modelValue)
    },
  }
  const modWithBlock: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useToast", "useRouter", "$fetch", editorCode)(
    (name: string) => name === "./BlockEditor.vue" ? blockEditorStub : load(name),
    modWithBlock,
    () => ({ add() {} }),
    () => ({ beforeEach: () => () => {} }),
    async (url: string, init?: { method?: string; body?: unknown }) => {
      requests.push({ url, method: init?.method, body: init?.body })
      const body = init?.body && typeof init.body === "object" ? init.body : {}
      return { id: "it_inst1", kind: "instruction", name: "AGENTS.md", body: "", source: "", version: 2, updatedAt: 2, ...body }
    },
  )
  const app = renderer.createApp({
    setup() {
      return () => vue.h(modWithBlock.exports.default!, {
        item: itemRef.value,
        workspace,
        loading: loadingRef.value,
        error: errorRef.value,
        onRetry: () => { retried++ },
        ref: (inst: { finishEditing: () => Promise<boolean> } | null) => {
          exposed = inst
        },
      })
    },
  })
  for (const name of ["UiIcon", "UiBadge", "UiModal", "UiTextarea"]) app.component(name, stub)
  app.component("UiButton", button)
  const root = new TestNode("root")
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  // 1. Shows loading state while deferred, no editor mounted, Publish disabled, finishEditing returns true with 0 requests!
  assert.match(nodeText(root), /Loading instructions/)
  assert.equal(findNode(root, n => n.props["data-block-editor"] === "true"), undefined)
  const publishBtn = findNode(root, n => n.props.label === "Publish changes")
  assert.ok(publishBtn)
  assert.equal(publishBtn.props.disabled, true)
  // Even invoking publishFromFooter directly fails closed with 0 requests.
  await invokeProp(publishBtn, "onClick")
  assert.equal(await exposed!.finishEditing(), true)
  assert.deepEqual(requests, [])

  // 2. When error is set, renders LoadError with Retry action and still refuses saves.
  loadingRef.value = false
  errorRef.value = "Couldn't load instructions. Try again."
  await vue.nextTick()
  assert.match(nodeText(root), /Couldn't load instructions. Try again/)
  const retryBtn = findNode(root, n => n.tag === "button" && nodeText(n) === "Retry")
  assert.ok(retryBtn)
  invokeProp(retryBtn, "onClick")
  assert.equal(retried, 1)
  await invokeProp(findNode(root, n => n.props.label === "Publish changes")!, "onClick")
  assert.deepEqual(requests, [])

  // 3. Hydration completes at the SAME version -> editor populates cleanly with full body and dirty remains false!
  const fullBody = "# Real instructions\n\nKeep tests green.\n"
  errorRef.value = null
  itemRef.value = {
    id: "it_inst1",
    kind: "instruction",
    name: "AGENTS.md",
    body: fullBody,
    bodyDeferred: false,
    source: "",
    version: 1,
    updatedAt: 1,
  }
  await vue.nextTick()
  const blockEditor = findNode(root, n => n.props["data-block-editor"] === "true")
  assert.ok(blockEditor)
  assert.equal(blockEditor.props.value, fullBody)
  assert.equal(findNode(root, n => n.props.label === "Publish changes")?.props.disabled, true, "dirty must stay false after hydration")

  // 4. Editing after hydration enables Publish changes and publishes the full edited body cleanly.
  invokeProp(blockEditor, "onUpdateModelValue", `${fullBody}\nAdded rule.\n`)
  await vue.nextTick()
  const enabledPublish = findNode(root, n => n.props.label === "Publish changes")
  assert.equal(enabledPublish?.props.disabled, false)
  await invokeProp(enabledPublish!, "onClick")
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 1)
  assert.equal(requests[0]!.url, "/api/workspaces/ws_test/items")
  assert.deepEqual(requests[0]!.body, {
    id: "it_inst1",
    version: 1,
    kind: "instruction",
    name: "AGENTS.md",
    body: `${fullBody}\nAdded rule.\n`,
    source: "",
  })
})

test("SkillsView uses bodyLength for token badges and hydrates deferred body + files in a single GET", async (t) => {
  const designSheetCode = compileClientSfc(
    "../app/components/everyplace/DesignSheet.vue",
    "DesignSheet.vue",
    `import { computed } from "vue";\n`,
  )
  const skillsViewCode = compileClientSfc(
    "../app/components/everyplace/SkillsView.vue",
    "SkillsView.vue",
    `import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";\n`,
  )
  const stub = { render: () => null }
  const loadErrorStub = {
    props: ["title", "label"],
    emits: ["retry"],
    render(this: { title: string; label?: string; $emit: (ev: string) => void }) {
      return vue.h("div", { role: "alert" }, [this.title, vue.h("button", { onClick: () => this.$emit("retry") }, this.label ?? "Retry")])
    },
  }
  const agentMatrixStub = {
    props: ["rows"],
    render(this: { rows: { skill: Item; tokens: number }[]; $slots: { lead?: (p: { row: { skill: Item; tokens: number } }) => unknown; "row-head"?: (p: { row: { skill: Item; tokens: number } }) => unknown } }) {
      return vue.h("div", { "data-matrix": "true" }, this.rows.map(row =>
        vue.h("div", { "data-row": row.skill.id, "data-tokens": String(row.tokens) }, [
          this.$slots["row-head"]?.({ row }),
          this.$slots.lead?.({ row }),
        ]),
      ))
    },
  }
  const itemEditorStub = {
    props: ["item", "loading", "error"],
    render(this: { item: Item; loading?: boolean; error?: string | null }) {
      return vue.h("div", { "data-editor": "true", "data-deferred": String(Boolean(this.item.bodyDeferred)), "data-loading": String(Boolean(this.loading)) }, this.item.body)
    },
  }
  const designSheetMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", designSheetCode)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "../../../shared/design-sheet") return { DESIGN_SHEET }
      if (name === "../../utils/design-sheet") return designSheetUtils
      if (name === "../../utils/skill-review") return skillReviewUtils
      if (name === "./LoadError.vue") return loadErrorStub
      return name.endsWith(".vue") ? stub : {}
    },
    designSheetMod,
  )

  const fetchedUrls: string[] = []
  let resolver = Promise.withResolvers<Item>()
  const hydratedEvents: [string, number, Record<string, string> | undefined, string][] = []
  const skillsViewMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useComputerScope", "useLazyFetch", "$fetch", "problemText", skillsViewCode)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "./DesignSheet.vue") return designSheetMod.exports.default
      if (name === "./AgentMatrix.vue") return agentMatrixStub
      if (name === "./ItemEditor.vue") return itemEditorStub
      if (name === "./LoadError.vue") return loadErrorStub
      if (name === "../../utils/skill-source") return skillSourceUtils
      if (name === "../../utils/skill-review") return skillReviewUtils
      if (name === "../../utils/design-sheet") return designSheetUtils
      if (name === "../../../shared/design-sheet") return { DESIGN_SHEET }
      if (name === "../../../shared/doctor") return doctorShared
      if (name === "../../../shared/skill-fields") return skillFields
      return name.endsWith(".vue") ? stub : {}
    },
    skillsViewMod,
    () => vue.ref(null),
    () => ({ data: vue.ref(null), error: vue.ref(null), refresh: () => {}, status: vue.ref("success") }),
    (url: string) => {
      fetchedUrls.push(url)
      return resolver.promise
    },
    problemText,
  )

  const front = "---\nname: deferred-skill\ndescription: Deferred\n---\n"
  const fullBody = `${front}\n${"Full prose ".repeat(400)}`
  const deferredSkill: Item = {
    id: "it_def1",
    kind: "skill",
    name: "deferred-skill",
    body: front,
    bodyDeferred: true,
    bodyLength: fullBody.length,
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const ws = makeWorkspace([deferredSkill])

  const renderer = createTestRenderer()
  const app = renderer.createApp({
    setup() {
      return () => vue.h(skillsViewMod.exports.default!, {
        workspace: ws,
        adding: false,
        onHydrated: (itemId: string, version: number, files: Record<string, string> | undefined, body: string) => {
          hydratedEvents.push([itemId, version, files, body])
        },
      })
    },
  })
  for (const name of ["NuxtLink", "UiIcon", "UiButton", "UiTooltip", "UiEmpty"]) {
    app.component(name, { render() { return vue.h("div") } })
  }
  const root = new TestNode("root")
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  // Token estimate uses bodyLength (full length), NOT truncated frontmatter length!
  const rowNode = findNode(root, n => n.props["data-row"] === deferredSkill.id)
  assert.ok(rowNode)
  assert.equal(rowNode.props["data-tokens"], String(doctorShared.estimateTokens(fullBody.length)))
  assert.equal(fetchedUrls.length, 0)

  // Selecting the deferred skill triggers ONE GET and hydrates body + clears bodyDeferred.
  const selectBtn = findNode(root, n => n.tag === "button" && nodeText(n).includes("deferred-skill"))
  assert.ok(selectBtn)
  await invokeProp(selectBtn, "onClick")
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.deepEqual(fetchedUrls, ["/api/workspaces/ws_test/items/it_def1"])
  const loadingEditor = findNode(root, n => n.props["data-editor"] === "true")
  assert.equal(loadingEditor?.props["data-deferred"], "true")

  resolver.resolve({ ...deferredSkill, body: fullBody, bodyDeferred: false })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  const hydratedEditor = findNode(root, n => n.props["data-editor"] === "true")
  assert.equal(hydratedEditor?.props["data-deferred"], "false")
  assert.equal(nodeText(hydratedEditor!), fullBody)
  assert.deepEqual(hydratedEvents, [["it_def1", 1, undefined, fullBody]])
})

test("ChatSetup hydrates checked deferred items before enabling Copy and fails closed on fetch error", async (t) => {
  const chatSetupCode = compileClientSfc(
    "../app/components/everyplace/ChatSetup.vue",
    "ChatSetup.vue",
    `import { computed, ref, shallowRef, watch } from "vue";\n`,
  )
  const stub = { render: () => null }
  const copiedTexts: string[] = []
  const fetchedUrls: string[] = []
  let resolver = Promise.withResolvers<Item>()
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useRequestURL", "useToast", "useCopy", "$fetch", "problemText", chatSetupCode)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "~~/shared/chat") return chatShared
      return name.endsWith(".vue") ? stub : {}
    },
    mod,
    () => ({ origin: "https://everyplace.test" }),
    () => ({ add() {} }),
    () => ({ copy: async (text: string) => { copiedTexts.push(text); return true } }),
    (url: string) => {
      fetchedUrls.push(url)
      return resolver.promise
    },
    problemText,
  )

  const conn: Item = { id: "it_c1", kind: "connection", name: "Linear", body: "https://mcp.linear.app/mcp", source: "", version: 1, updatedAt: 1 }
  const deferredSkill: Item = {
    id: "it_s1",
    kind: "skill",
    name: "review-pr",
    body: "---\nname: review-pr\ndescription: Review\n---\n",
    bodyDeferred: true,
    bodyLength: 4000,
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const fullSkillBody = "---\nname: review-pr\ndescription: Review\n---\n\nFull skill prompt body."
  const ws = makeWorkspace([conn, deferredSkill])

  let exposed: { open: (chat: "Claude" | "ChatGPT") => void } | null = null
  const renderer = createTestRenderer()
  const UiModal = {
    props: ["open"],
    render(this: { open: boolean; $slots: { body?: () => unknown } }) {
      return this.open ? vue.h("div", [this.$slots.body?.()]) : null
    },
  }
  const UiButton = {
    props: ["label", "disabled", "loading"],
    render(this: { label: string; disabled?: boolean; loading?: boolean }) {
      return vue.h("button", { label: this.label, disabled: this.disabled, loading: this.loading })
    },
  }
  const app = renderer.createApp({
    setup() {
      return () => vue.h(mod.exports.default!, {
        workspace: ws,
        item: deferredSkill,
        ref: (inst: { open: (chat: "Claude" | "ChatGPT") => void } | null) => {
          exposed = inst
        },
      })
    },
  })
  app.component("UiModal", UiModal)
  app.component("LazyUiModal", UiModal)
  app.component("UiButton", UiButton)
  const root = new TestNode("root")
  app.mount(root)
  t.after(() => app.unmount())

  // Opening on a deferred skill starts hydration immediately, disables Copy buttons, and blocks Copy!
  exposed!.open("Claude")
  await vue.nextTick()
  assert.deepEqual(fetchedUrls, ["/api/workspaces/ws_test/items/it_s1"])
  const promptArea = findNode(root, n => n.props.id === "everyplace-prompt")
  assert.equal(promptArea?.props.value, "Loading selected items…")
  const copyBtn = findNode(root, n => n.props.label === "Copy Claude setup prompt")
  assert.ok(copyBtn)
  assert.equal(copyBtn.props.disabled, true)
  assert.equal(copyBtn.props.loading, true)
  await invokeProp(copyBtn, "onClick")
  assert.deepEqual(copiedTexts, [])

  // Fetch error shows Retry button and keeps Copy disabled.
  resolver.reject(new Error("offline"))
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.match(nodeText(root), /Couldn't load the selected items/)
  assert.equal(findNode(root, n => n.props.label === "Copy Claude setup prompt")?.props.disabled, true)

  // Clicking Retry succeeds, enables Copy, and copies the FULL hydrated prompt!
  resolver = Promise.withResolvers<Item>()
  const retryBtn = findNode(root, n => n.props.label === "Retry")
  assert.ok(retryBtn)
  invokeProp(retryBtn, "onClick")
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 2)

  resolver.resolve({ ...deferredSkill, body: fullSkillBody, bodyDeferred: false })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  const enabledBtn = findNode(root, n => n.props.label === "Copy Claude setup prompt")
  assert.equal(enabledBtn?.props.disabled, false)
  await invokeProp(enabledBtn!, "onClick")
  assert.equal(copiedTexts.length, 1)
  assert.match(copiedTexts[0]!, /Full skill prompt body\./)
})

test("ExecutorImport hydrates colliding deferred items before importStatus and legacySkillUpdate, and fails closed on fetch error", async (t) => {
  const source = readFileSync(new URL("../app/components/everyplace/ExecutorImport.vue", import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: "ExecutorImport.vue" }).descriptor, { id: "ExecutorImport.vue" })
  const { code } = transformSync(
    `import { computed, ref, shallowRef } from "vue";\n${content}`,
    { loader: "ts", format: "cjs" },
  )

  function mountImporter(
    items: Item[],
    onFetch: (url: string, opts: { method: string; body: { ids: string[] } }) => Promise<unknown>,
  ) {
    let changeHandler: ((files: { size: number; text: () => Promise<string> }[] | null) => Promise<void>) | undefined
    const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
    new Function("require", "module", "useToast", "$fetch", code)(
      (name: string) => {
        if (name === "vue") return vue
        if (name === "../../utils/action-prompt") return { migrationGuidePath: "/guide" }
        if (name === "@vueuse/core") {
          return {
            useFileDialog: () => ({
              open() {},
              onChange(fn: typeof changeHandler) { changeHandler = fn },
            }),
          }
        }
        if (name === "./CopyPrompt.vue") return { render: () => null }
        if (name === "~/utils/connection-migration") return { currentConnection: () => undefined }
        if (name === "../../../shared/items-batch") return itemsBatch
        if (name === "~/utils/executor-import") return executorImportUtils
        return {}
      },
      mod,
      () => ({ add() {} }),
      onFetch,
    )
    const renderer = createTestRenderer()
    const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
    let state: {
      rows: { name: string; status: string }[]
      failure: string
    } | undefined
    const ws = vue.shallowReactive(makeWorkspace(items))
    const app = renderer.createApp({
      setup() {
        return () => vue.h(comp, {
          workspace: ws,
          ref: (inst: { $?: { setupState?: typeof state } } | null) => {
            state = inst?.$?.setupState
          },
        })
      },
    })
    app.mount(new TestNode("root"))
    t.after(() => app.unmount())
    return {
      get state() { return state! },
      ws,
      upload(payload: unknown) {
        const text = JSON.stringify(payload)
        return changeHandler!([{ size: Buffer.byteLength(text), text: async () => text }])
      },
    }
  }

  const sameSkillBody = "---\nname: same-skill\ndescription: Same\n---\n\nExact same skill body.\n"
  const diffSkillBody = "---\nname: diff-skill\ndescription: Diff\n---\n\nExisting version in Everyplace.\n"
  const sameInstrBody = "# Global instructions\n\nExact same instruction body.\n"
  const hashA = "a".repeat(64)
  const legacyBody = "---\nname: legacy-skill\ndescription: Legacy\n---\n\nLegacy skill body.\n"

  const fullById = new Map<string, Item>([
    ["it_same_skill", { id: "it_same_skill", kind: "skill", name: "same-skill", body: sameSkillBody, source: "", version: 1, updatedAt: 1 }],
    ["it_diff_skill", { id: "it_diff_skill", kind: "skill", name: "diff-skill", body: diffSkillBody, source: "", version: 1, updatedAt: 1 }],
    ["it_same_instr", { id: "it_same_instr", kind: "instruction", name: "AGENTS.md", body: sameInstrBody, source: "", version: 1, updatedAt: 1 }],
    ["it_legacy", { id: "it_legacy", kind: "skill", name: "legacy-skill", body: legacyBody, source: "file:skillrc-local", version: 1, updatedAt: 1 }],
  ])

  const deferredWorkspaceItems: Item[] = [
    { id: "it_same_skill", kind: "skill", name: "same-skill", body: "---\nname: same-skill\ndescription: Same\n---\n", bodyDeferred: true, bodyLength: sameSkillBody.length, source: "", version: 1, updatedAt: 1 },
    { id: "it_diff_skill", kind: "skill", name: "diff-skill", body: "---\nname: diff-skill\ndescription: Diff\n---\n", bodyDeferred: true, bodyLength: diffSkillBody.length, source: "", version: 1, updatedAt: 1 },
    { id: "it_same_instr", kind: "instruction", name: "AGENTS.md", body: "", bodyDeferred: true, bodyLength: sameInstrBody.length, source: "", version: 1, updatedAt: 1 },
    { id: "it_legacy", kind: "skill", name: "legacy-skill", body: "---\nname: legacy-skill\ndescription: Legacy\n---\n", bodyDeferred: true, bodyLength: legacyBody.length, source: "file:skillrc-local", version: 1, updatedAt: 1 },
    // Unrelated deferred skill must NOT be fetched!
    { id: "it_unrelated", kind: "skill", name: "unrelated-skill", body: "---\nname: unrelated-skill\ndescription: Other\n---\n", bodyDeferred: true, bodyLength: 5000, source: "", version: 1, updatedAt: 1 },
  ]

  function mountWithBodies() {
    const fetched: string[][] = []
    const importer = mountImporter(deferredWorkspaceItems, async (url, opts) => {
      assert.equal(url, "/api/workspaces/ws_test/items/bodies")
      assert.equal(opts.method, "POST")
      fetched.push(opts.body.ids)
      return opts.body.ids.map(id => {
        const { version, body } = fullById.get(id)!
        return { id, version, body }
      }).reverse()
    })
    return { importer, fetched }
  }

  // Match responses by ID even if the database returns them in a different order.
  {
    const { importer, fetched } = mountWithBodies()
    await importer.upload([
      { kind: "skill", name: "same-skill", body: sameSkillBody },
      { kind: "skill", name: "diff-skill", body: "---\nname: diff-skill\ndescription: Diff\n---\n\nDifferent imported body.\n" },
      { kind: "instruction", name: "AGENTS.md", body: sameInstrBody },
      { kind: "skill", name: "brand-new", body: "---\nname: brand-new\ndescription: New\n---\n\nNew skill.\n" },
    ])
    assert.deepEqual(fetched, [["it_same_skill", "it_diff_skill", "it_same_instr"]])
    const statusByName = Object.fromEntries(importer.state.rows.map(r => [r.name, r.status]))
    assert.deepEqual(statusByName, {
      "same-skill": "Saved",
      "diff-skill": "Name in use",
      "AGENTS.md": "Saved",
      "brand-new": "Available",
    })
    importer.ws.items = deferredWorkspaceItems.map(item => item.id === "it_same_skill" ? { ...item, version: 2 } : item)
    assert.deepEqual(importer.state.rows, [])
  }

  // Legacy skill updates still need the source from the summary.
  {
    const { importer, fetched } = mountWithBodies()
    await importer.upload([
      { kind: "skill", name: "legacy-skill", body: legacyBody, profile: "Work", localFiles: hashA },
    ])
    assert.deepEqual(fetched, [["it_legacy"]])
    assert.deepEqual(importer.state.rows.map(r => [r.name, r.status]), [["legacy-skill", "Update file list"]])
  }

  // No request for an unrelated import. Large imports only fetch matching IDs, in bounded batches.
  {
    const many = Array.from({ length: 500 }, (_, i): Item => ({
      id: `it_${i}`, kind: "skill", name: `skill-${i}`, body: "", bodyDeferred: true, source: "", version: 1, updatedAt: 1,
    }))
    const calls: string[][] = []
    const importer = mountImporter(many, async (url, opts) => {
      assert.equal(url, "/api/workspaces/ws_test/items/bodies")
      calls.push(opts.body.ids)
      return opts.body.ids.map(id => ({ id, version: 1, body: `Body of ${id}` }))
    })
    await importer.upload([{ kind: "skill", name: "new", body: "New" }])
    assert.deepEqual(calls, [])
    assert.deepEqual(importer.state.rows.map(r => r.status), ["Available"])
    for (const count of [13, itemsBatch.MAX_ITEM_BODIES + 1]) {
      calls.length = 0
      const matches = many.slice(0, count)
      await importer.upload(matches.map(({ kind, name, id }) => ({ kind, name, body: `Body of ${id}` })))
      assert.equal(calls.length, Math.ceil(count / itemsBatch.MAX_ITEM_BODIES))
      assert.ok(calls.every(ids => ids.length <= itemsBatch.MAX_ITEM_BODIES))
      assert.deepEqual(calls.flat(), matches.map(item => item.id))
      assert.equal(importer.state.rows.length, count)
      assert.ok(importer.state.rows.every(r => r.status === "Saved"))
    }
  }

  for (const response of [[], [{ id: "it_same_skill", version: 2, body: sameSkillBody }], [{ id: "it_same_skill", version: 1 }]]) {
    const importer = mountImporter(deferredWorkspaceItems, async () => response)
    await importer.upload([{ kind: "skill", name: "same-skill", body: sameSkillBody }])
    assert.deepEqual(importer.state.rows, [])
    assert.match(importer.state.failure, /Couldn't load existing library items/)
  }

  // A failed read must never become a false "Name in use" result.
  {
    const importer = mountImporter(deferredWorkspaceItems, async () => {
      throw new Error("network down")
    })
    await importer.upload([{ kind: "skill", name: "same-skill", body: sameSkillBody }])
    assert.equal(importer.state.rows.length, 0)
    assert.match(importer.state.failure, /Couldn't load existing library items/)
  }
})

test("ItemsView hydrates deferred instructions/scripts on select, caches by id:version, and skips inline readPreferenceName", async (t) => {
  const itemsViewCode = compileClientSfc(
    "../app/components/everyplace/ItemsView.vue",
    "ItemsView.vue",
    `import { computed, ref, shallowRef, useTemplateRef, watch } from "vue";\n`,
  )
  const stub = { render: () => null }
  const editorStub = {
    props: ["item", "loading", "error"],
    emits: ["retry"],
    expose: ["finishEditing"],
    methods: {
      finishEditing() { return Promise.resolve(true) },
    },
    render(this: { item: Item; loading?: boolean; error?: string | null; $emit: (ev: string) => void }) {
      return vue.h("div", { "data-editor": "true", "data-deferred": String(Boolean(this.item.bodyDeferred)), "data-loading": String(Boolean(this.loading)) }, [
        this.error ? vue.h("button", { onClick: () => this.$emit("retry") }, "Retry") : this.item.body,
      ])
    },
  }
  const fetchedUrls: string[] = []
  let resolver = Promise.withResolvers<Item>()
  const hydratedEvents: [string, number, Record<string, string> | undefined, string][] = []
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useComputerScope", "$fetch", "problemText", itemsViewCode)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "@vueuse/core") return { formatTimeAgo: () => "just now" }
      if (name === "./ItemEditor.vue") return editorStub
      return name.endsWith(".vue") ? stub : {}
    },
    mod,
    () => vue.ref(""),
    (url: string) => {
      fetchedUrls.push(url)
      return resolver.promise
    },
    problemText,
  )

  const deferredInstr: Item = {
    id: "it_i1",
    kind: "instruction",
    name: "AGENTS.md",
    body: "",
    bodyDeferred: true,
    bodyLength: 500,
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const inlinePref: Item = {
    id: "it_pref",
    kind: "instruction",
    name: readPreferenceName,
    body: "# Prefer verified reads\nComputer: `mc_1`\n",
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const ws = makeWorkspace([deferredInstr, inlinePref])
  const renderer = createTestRenderer()
  const app = renderer.createApp({
    setup() {
      return () => vue.h(mod.exports.default!, {
        kind: "instruction",
        workspace: ws,
        itemId: deferredInstr.id,
        onHydrated: (itemId: string, version: number, files: Record<string, string> | undefined, body: string) => {
          hydratedEvents.push([itemId, version, files, body])
        },
      })
    },
  })
  for (const name of ["NuxtLink", "UiIcon", "UiButton"]) {
    app.component(name, { render() { return vue.h("div") } })
  }
  const root = new TestNode("root")
  app.mount(root)
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Selecting deferred instruction triggers ONE GET.
  assert.deepEqual(fetchedUrls, ["/api/workspaces/ws_test/items/it_i1"])
  const fullInstr = "# Full instructions body\n"
  resolver.resolve({ ...deferredInstr, body: fullInstr, bodyDeferred: false })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  const editorNode = findNode(root, n => n.props["data-editor"] === "true")
  assert.equal(editorNode?.props["data-deferred"], "false")
  assert.equal(nodeText(editorNode!), fullInstr)
  assert.deepEqual(hydratedEvents, [["it_i1", 1, undefined, fullInstr]])

  // Switching to inline readPreferenceName triggers 0 fetches; switching back to cached AGENTS.md triggers 0 fetches.
  const prefBtn = findNode(root, n => n.tag === "button" && nodeText(n).includes(readPreferenceName))
  assert.ok(prefBtn)
  await invokeProp(prefBtn, "onClick")
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 1)

  const agentsBtn = findNode(root, n => n.tag === "button" && nodeText(n).includes("AGENTS.md"))
  assert.ok(agentsBtn)
  await invokeProp(agentsBtn, "onClick")
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 1)
  assert.equal(nodeText(findNode(root, n => n.props["data-editor"] === "true")!), fullInstr)
})

test("SkillGitHub refuses sync() while item.bodyDeferred is true", async (t) => {
  const ghCode = compileClientSfc(
    "../app/components/everyplace/SkillGitHub.vue",
    "SkillGitHub.vue",
    `import { computed, ref, shallowRef } from "vue";\n`,
  )
  const calls: string[] = []
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useAuthClient", "useNuxtData", "$fetch", ghCode)(
    (name: string) => {
      if (name === "vue") return vue
      return {}
    },
    mod,
    () => ({ linkSocial: async () => ({}) }),
    () => ({ data: vue.ref({ providers: { github: true } }) }),
    async (url: string) => {
      calls.push(url)
      return { state: "review", repo: "a/b", branch: "main", path: "SKILL.md", sha: "abc", body: "gh", access: "write", private: false }
    },
  )

  const deferredSkill: Item = {
    id: "it_gh1",
    kind: "skill",
    name: "gh-skill",
    body: "---\nname: gh-skill\ndescription: GH\n---\n",
    bodyDeferred: true,
    bodyLength: 1000,
    source: "github:a/b/SKILL.md",
    version: 1,
    updatedAt: 1,
  }
  const renderer = createTestRenderer()
  const app = renderer.createApp({
    setup() {
      return () => vue.h(mod.exports.default!, {
        item: deferredSkill,
        workspaceId: "ws_test",
        disabled: false,
      })
    },
  })
  for (const name of ["UiButton", "UiModal", "LazyUiModal"]) {
    app.component(name, { props: ["disabled", "label"], render(this: { disabled?: boolean; label?: string }) { return vue.h("button", { disabled: this.disabled, label: this.label }) } })
  }
  const root = new TestNode("root")
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  const syncBtn = findNode(root, n => n.props.label === "Sync with GitHub")
  assert.ok(syncBtn)
  assert.equal(syncBtn.props.disabled, true)
  // Even clicking directly fails closed with 0 POST calls.
  await invokeProp(syncBtn, "onClick")
  assert.deepEqual(calls, [])
})
