import { resolvePromptItemId } from "../app/utils/action-prompt.ts"
import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { transformSync } from "esbuild"
import * as v from "valibot"
import { useInlineEdit } from "vite-hub/ui/headless"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as designSheetUtils from "../app/utils/design-sheet.ts"
import { problemText } from "../app/utils/services.ts"
import * as skillReviewUtils from "../app/utils/skill-review.ts"
import * as skillSourceUtils from "../app/utils/skill-source.ts"
import { everyplaceItems, everyplaceWorkspaces } from "../server/databases/default/everyplace.ts"
import {
  createWorkspace,
  getItem,
  getWorkspaceLogoResponse,
  getWorkspaceWithInventory,
  saveItem,
  setTargetDefault,
  updateWorkspace,
  workspaceLogoUrl,
} from "../server/utils/everyplace.ts"
import { WorkspaceSettings } from "../server/utils/everyplace-schemas.ts"
import { workspaceIndex, workspaceIndexWithWorkspace } from "../server/utils/organizations.ts"
import { DESIGN_SHEET } from "../shared/design-sheet.ts"
import * as doctorShared from "../shared/doctor.ts"
import * as itemRules from "../shared/item-rules.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as skillFieldsWrite from "../shared/skill-fields-write.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import { applyWorkspacePoll, type Item, type Machine, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
import { pairComputer, testDb } from "./helpers.ts"
import { component, render } from "./vue-sfc.ts"

const PNG_1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
const PNG_1_DATA_URL = `data:image/png;base64,${PNG_1_BYTES.toString("base64")}`

const PNG_2_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_2_DATA_URL = `data:image/png;base64,${PNG_2_BYTES.toString("base64")}`

// Large valid PNG data URL (~32 KiB) for payload reduction checks.
const LARGE_PNG_BYTES = Buffer.concat([PNG_1_BYTES, Buffer.alloc(24_000, 0x41)])
const LARGE_PNG_DATA_URL = `data:image/png;base64,${LARGE_PNG_BYTES.toString("base64")}`

class TestNode {
  tag: string
  props: Record<string, unknown> = {}
  children: TestNode[] = []
  options: TestNode[] = []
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

function invokeProp(node: TestNode, name: string, ...args: unknown[]): unknown {
  const fn = node.props[name]
  assert.equal(typeof fn, "function", `expected function prop ${name}`)
  return Function.prototype.apply.call(fn, null, args)
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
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

function compileClientSfc(relPath: string, filename: string, prelude: string): string {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  return transformSync(`${prelude}${script.content}`, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  }).code
}

function makeMachine(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mc_1",
    name: "Studio",
    icon: "desktop",
    lastSeen: 1_760_000_000_000,
    revision: 10,
    skillsOnly: false,
    skillFiles: true,
    skillTargets: true,
    connectionTargets: true,
    overrides: [],
    exclusions: [],
    conflict: false,
    diskFree: null,
    memoryFree: null,
    load: null,
    setup: null,
    accountSelection: {},
    doctor: null,
    jobs: [],
    sharesJobs: false,
    modelReport: null,
    agentFiles: null,
    tailscale: null,
    ...overrides,
  }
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

test("files=paths omits item.files in SQL, returns exact filePaths, preserves managed flags, and keeps default backwards-compatible", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const sidecarBody = "x".repeat(25_000)

  const rich = await saveItem(db, "owner", id, { kind: "skill", name: "alpha-rich", body: "---\nname: alpha-rich\ndescription: Rich\n---\nBody" })
  const emptyManaged = await saveItem(db, "owner", id, { kind: "skill", name: "beta-empty", body: "---\nname: beta-empty\ndescription: Empty\n---\nBody" })
  const plain = await saveItem(db, "owner", id, { kind: "skill", name: "gamma-plain", body: "---\nname: gamma-plain\ndescription: Plain\n---\nBody" })
  const design = await saveItem(db, "owner", id, { kind: "skill", name: "delta-design", body: "---\nname: delta-design\ndescription: Design\n---\nBody" })

  await db.update(everyplaceItems).set({
    files: { "references/guide.md": sidecarBody, "scripts/run.sh": sidecarBody },
  }).where(eq(everyplaceItems.id, rich.id))
  await db.update(everyplaceItems).set({
    files: {},
  }).where(eq(everyplaceItems.id, emptyManaged.id))
  await db.update(everyplaceItems).set({
    files: { [DESIGN_SHEET]: `<html>${sidecarBody}</html>`, "DESIGN.md": "# Tokens" },
  }).where(eq(everyplaceItems.id, design.id))

  // Default (without files=paths) remains 100% backwards-compatible with full files.
  const full = await getWorkspaceWithInventory(db, "owner", id)
  assert.ok(Array.isArray(full.items))
  const fullRich = full.items.find(item => item.id === rich.id)!
  assert.equal(fullRich.managed, true)
  assert.equal(fullRich.files?.["references/guide.md"], sidecarBody)
  assert.equal(fullRich.filePaths, undefined)

  // Opt-in files=paths omits files, includes exact filePaths, preserves managed: true (even for empty {}).
  const deferred = await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths")
  assert.ok(Array.isArray(deferred.items))
  const defRich = deferred.items.find(item => item.id === rich.id)!
  const defEmpty = deferred.items.find(item => item.id === emptyManaged.id)!
  const defPlain = deferred.items.find(item => item.id === plain.id)!
  const defDesign = deferred.items.find(item => item.id === design.id)!

  assert.equal(defRich.files, undefined)
  assert.equal(defRich.managed, true)
  assert.deepEqual(defRich.filePaths, ["references/guide.md", "scripts/run.sh"])

  assert.equal(defEmpty.files, undefined)
  assert.equal(defEmpty.managed, true)
  assert.deepEqual(defEmpty.filePaths, [])

  assert.equal(defPlain.files, undefined)
  assert.equal(defPlain.filePaths, undefined)
  assert.equal(defPlain.managed, undefined)

  assert.equal(defDesign.files, undefined)
  assert.equal(defDesign.managed, true)
  assert.deepEqual(defDesign.filePaths, [DESIGN_SHEET, "DESIGN.md"])

  // Payload shrinks dramatically.
  const fullBytes = Buffer.byteLength(JSON.stringify(full))
  const deferredBytes = Buffer.byteLength(JSON.stringify(deferred))
  assert.ok(deferredBytes * 10 < fullBytes, `expected >10x reduction, got ${deferredBytes} vs ${fullBytes}`)

  // workspaceIndexWithWorkspace(..., "paths") matches getWorkspaceWithInventory(..., "paths").
  const bundled = await workspaceIndexWithWorkspace(db, "owner", null, id, "paths")
  assert.deepEqual(bundled.workspace, deferred)

  // Delta poll with files=paths also omits files and sends filePaths.
  const prevRev = deferred.revision
  await setTargetDefault(db, "owner", id, { itemIds: [rich.id], agent: "claude", enabled: false })
  const deltaPoll = await getWorkspaceWithInventory(db, "owner", id, null, String(prevRev), null, null, "paths")
  assert.equal(deltaPoll.items, null)
  const deltaRich = deltaPoll.delta?.items.find(item => item.id === rich.id)
  assert.ok(deltaRich)
  assert.equal(deltaRich.files, undefined)
  assert.deepEqual(deltaRich.filePaths, ["references/guide.md", "scripts/run.sh"])
  assert.equal(deltaRich.managed, true)

  // Stale future `have` fallback preserves files=paths.
  const fallback = await getWorkspaceWithInventory(db, "owner", id, null, String(deltaPoll.revision + 99), null, null, "paths")
  assert.ok(Array.isArray(fallback.items))
  assert.equal(fallback.items.find(item => item.id === rich.id)?.files, undefined)
  assert.deepEqual(fallback.items.find(item => item.id === rich.id)?.filePaths, ["references/guide.md", "scripts/run.sh"])

  // `since` poll with files=paths omits files when revision moved and returns items: null when unchanged.
  const sinceIdle = await getWorkspaceWithInventory(db, "owner", id, String(deltaPoll.revision), null, null, null, "paths")
  assert.equal(sinceIdle.items, null)
  const sinceMoved = await getWorkspaceWithInventory(db, "owner", id, String(prevRev), null, null, null, "paths")
  assert.ok(Array.isArray(sinceMoved.items))
  assert.equal(sinceMoved.items.find(item => item.id === rich.id)?.files, undefined)
  assert.deepEqual(sinceMoved.items.find(item => item.id === rich.id)?.filePaths, ["references/guide.md", "scripts/run.sh"])
})

test("getItem returns full files for owner and rejects stranger or returns null for missing item", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Hello" })
  const files = { "references/spec.md": "Full spec body", "scripts/check.sh": "echo ok" }
  await db.update(everyplaceItems).set({ files }).where(eq(everyplaceItems.id, skill.id))

  const fetched = await getItem(db, "owner", id, skill.id)
  assert.ok(fetched)
  assert.equal(fetched.id, skill.id)
  assert.equal(fetched.managed, true)
  assert.deepEqual(fetched.files, files)

  // Missing item in owned workspace returns null (route maps null -> 404).
  assert.equal(await getItem(db, "owner", id, "it_missing000000"), null)

  // Stranger gets 404 even with a real itemId.
  await assert.rejects(getItem(db, "stranger", id, skill.id), { status: 404 })
})

test("applyWorkspacePoll preserves hydrated files when version is unchanged and drops them when version changes", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Work")
  await pairComputer(db, "owner", id, "laptop")
  const s1 = await saveItem(db, "owner", id, { kind: "skill", name: "one", body: "One" })
  const s2 = await saveItem(db, "owner", id, { kind: "skill", name: "two", body: "Two" })
  const files1 = { "references/a.md": "A content" }
  const files2 = { "references/b.md": "B content" }
  await db.update(everyplaceItems).set({ files: files1 }).where(eq(everyplaceItems.id, s1.id))
  await db.update(everyplaceItems).set({ files: files2 }).where(eq(everyplaceItems.id, s2.id))

  const boot = toDetail(await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths"))
  // Simulate SkillsView hydrating both skills in memory.
  const hydrated: WorkspaceDetail = {
    ...boot,
    items: boot.items.map(item =>
      item.id === s1.id ? { ...item, files: files1 }
        : item.id === s2.id ? { ...item, files: files2 }
          : item,
    ),
  }

  // 1. Idle poll preserves exact items reference and hydrated files.
  const idle: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(hydrated.revision), null, null, "paths")
  const afterIdle = applyWorkspacePoll(hydrated, idle)!
  assert.equal(afterIdle, hydrated)
  assert.deepEqual(afterIdle.items.find(i => i.id === s1.id)?.files, files1)

  // 2. Delta poll where s1 changes targetDefaults (version stays 1): preserves hydrated files on s1 and s2!
  await setTargetDefault(db, "owner", id, { itemIds: [s1.id], agent: "codex", enabled: false })
  const sameVersionDelta: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(hydrated.revision), null, null, "paths")
  const afterSameVersion = applyWorkspacePoll(hydrated, sameVersionDelta)!
  assert.deepEqual(afterSameVersion.items.find(i => i.id === s1.id)?.files, files1)
  assert.deepEqual(afterSameVersion.items.find(i => i.id === s2.id)?.files, files2)
  assert.equal(afterSameVersion.items.find(i => i.id === s1.id)?.targetDefaults?.codex, false)

  // 3. Delta poll where s1's version bumps (v1 -> v2): drops stale files on s1, keeps hydrated files on untouched s2!
  await db.update(everyplaceItems).set({
    body: "One v2",
    version: 2,
    files: { "references/a.md": "Updated A", "references/c.md": "New C" },
  }).where(eq(everyplaceItems.id, s1.id))
  const bumpedDelta: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, String(afterSameVersion.revision), null, null, "paths")
  const afterBump = applyWorkspacePoll(afterSameVersion, bumpedDelta)!
  const bumped1 = afterBump.items.find(i => i.id === s1.id)!
  const untouched2 = afterBump.items.find(i => i.id === s2.id)!
  assert.equal(bumped1.version, 2)
  assert.equal(bumped1.files, undefined, "stale hydrated files must be dropped on version bump")
  assert.deepEqual(bumped1.filePaths, ["references/a.md", "references/c.md"])
  assert.deepEqual(untouched2.files, files2)

  // 4. Full refresh poll (update.items non-null, files=paths) preserves hydrated files only for unchanged versions.
  const fullPaths: WorkspacePoll = await getWorkspaceWithInventory(db, "owner", id, null, null, null, null, "paths")
  const afterFull = applyWorkspacePoll(afterSameVersion, fullPaths)!
  assert.equal(afterFull.items.find(i => i.id === s1.id)?.files, undefined)
  assert.deepEqual(afterFull.items.find(i => i.id === s2.id)?.files, files2)
})

test("useAgentTargets and ComputerSync read filePaths when item.files is deferred", async () => {
  // ComputerSync with deferred filePaths on legacy CLI (skillFiles: false).
  const deferredWithFiles: Item = {
    id: "it_files",
    kind: "skill",
    name: "01-has-files",
    body: "",
    source: "",
    version: 1,
    updatedAt: 0,
    managed: true,
    filePaths: ["references/guide.md"],
  }
  const deferredEmpty: Item = {
    id: "it_empty",
    kind: "skill",
    name: "02-empty-files",
    body: "",
    source: "",
    version: 1,
    updatedAt: 0,
    managed: true,
    filePaths: [],
  }
  const legacyMachine = makeMachine({ skillFiles: false, skillTargets: true })
  const modernMachine = makeMachine({ skillFiles: true, skillTargets: true })
  const now = vue.ref(new Date(1_760_000_000_000))
  const Comp = component(
    "ComputerSync.vue",
    { useClock: () => now },
    { "../../../shared/workspace-routes": workspaceRoutes, "../../utils/computer": computer },
  )
  assert.ok(isObjectRecord(Comp))
  const NuxtLink = { props: ["to"], render(this: { $slots: { default?: () => unknown } }) { return vue.h("a", this.$slots.default?.()) } }
  const UiIcon = { render() { return vue.h("span") } }

  const legacyHtml = await render(
    { render: () => vue.h(Comp, { workspace: { id: "ws_1", name: "Main", revision: 10, items: [deferredWithFiles, deferredEmpty], machines: [legacyMachine] }, machine: legacyMachine }) },
    { NuxtLink, UiIcon },
  )
  const legacyLabels = [...legacyHtml.matchAll(/<dd>([^<]+)<\/dd>/g)].map(m => m[1])
  assert.deepEqual(legacyLabels, ["Update CLI", "Codex and Claude Code"])

  // useAgentTargets supported() with deferred filePaths.
  const composableSrc = readFileSync(new URL("../app/composables/useAgentTargets.ts", import.meta.url), "utf8")
  const { code } = transformSync(
    `import { computed, reactive, watch, watchEffect } from "vue";\n${composableSrc}`,
    { loader: "ts", format: "cjs" },
  )
  const mod: { exports: { useAgentTargets?: (ws: () => WorkspaceDetail, refresh: () => void) => { supported: (m: Machine, items: Item[]) => boolean } } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") return { useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }) }
    if (name === "../utils/computer") return computer
    return {}
  }
  new Function("require", "module", "useToast", "useClock", "$fetch", code)(
    load,
    mod,
    () => ({ add() {} }),
    () => vue.ref(new Date()),
    async () => ({ revision: 1 }),
  )
  const ws: WorkspaceDetail = {
    id: "ws_1",
    name: "Main",
    importProfile: "Personal",
    revision: 1,
    agentAccess: "off",
    agentUsageAccess: false,
    shareSessions: true,
    primaryMachineId: null,
    modelRules: null,
    items: [deferredWithFiles, deferredEmpty],
    machines: [legacyMachine, modernMachine],
  }
  const scope = vue.effectScope()
  const targets = scope.run(() => mod.exports.useAgentTargets!(() => ws, () => {}))!
  assert.equal(targets.supported(legacyMachine, [deferredWithFiles]), false)
  assert.equal(targets.supported(legacyMachine, [deferredEmpty]), true)
  assert.equal(targets.supported(modernMachine, [deferredWithFiles]), true)
  scope.stop()
})

test("ItemEditor managed-skill save guard fetches missing files, publishes on version match, and fails closed on mismatch or error", async (t) => {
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
    if (name === "../../../shared/item-rules") return itemRules
    if (name === "../../../shared/skill-fields") return skillFields
    if (name === "../../../shared/skill-fields-write") return skillFieldsWrite
    if (name === "../../utils/skill-import") return {}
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

  function mountManaged(item: Item, onFetch: (url: string, init?: { method?: string; body?: unknown }) => Promise<unknown>) {
    const toasts: unknown[] = []
    const mod: { exports: { default?: vue.Component } } = { exports: {} }
    new Function("require", "module", "useToast", "useRouter", "$fetch", editorCode)(
      load,
      mod,
      () => ({ add: (entry: unknown) => toasts.push(entry) }),
      () => ({ beforeEach: () => () => {} }),
      onFetch,
    )
    const renderer = createTestRenderer()
    const workspace: WorkspaceDetail = {
      id: "ws_managed",
      name: "Work",
      importProfile: "Work",
      revision: 3,
      agentAccess: "off",
      agentUsageAccess: false,
      shareSessions: true,
      primaryMachineId: null,
      modelRules: null,
      items: [item],
      machines: [],
    }
    const itemRef = vue.shallowRef(item)
    const button = { props: ["label", "disabled"], render(this: { label: string; disabled: boolean }) { return vue.h("button", { label: this.label, disabled: this.disabled }) } }
    const textarea = {
      props: ["id", "modelValue", "disabled"],
      emits: ["update:modelValue", "focus"],
      render(this: { id: string; modelValue: string; disabled: boolean; $emit: (ev: string, val?: unknown) => void }) {
        return vue.h("textarea", {
          id: this.id,
          value: this.modelValue,
          disabled: this.disabled,
          onUpdateModelValue: (val: string) => this.$emit("update:modelValue", val),
        })
      },
    }
    const app = renderer.createApp({
      setup() {
        return () => vue.h(mod.exports.default!, { item: itemRef.value, workspace })
      },
    })
    for (const name of ["UiIcon", "UiBadge", "UiModal"]) app.component(name, stub)
    app.component("UiTextarea", textarea)
    app.component("UiButton", button)
    const root = new TestNode("root")
    app.mount(root)
    t.after(() => app.unmount())
    return {
      root,
      itemRef,
      toasts,
      async editDescription(nextDesc: string) {
        const editTab = findNode(root, n => n.tag === "button" && nodeText(n) === "Edit")
        assert.ok(editTab)
        invokeProp(editTab, "onClick")
        await vue.nextTick()
        const desc = findNode(root, n => n.props.id === `desc-${item.id}`)
        assert.ok(desc)
        invokeProp(desc, "onUpdateModelValue", nextDesc)
        await vue.nextTick()
      },
      async clickPublish() {
        const publishBtn = findNode(root, n => n.props.label === "Publish changes")
        assert.ok(publishBtn)
        await invokeProp(publishBtn, "onClick")
        await vue.nextTick()
      },
    }
  }

  const baseBody = "---\nname: managed-skill\ndescription: Old\n---\n\nBody\n"
  const deferredItem: Item = {
    id: "it_managed1",
    kind: "skill",
    name: "managed-skill",
    body: baseBody,
    source: "",
    version: 4,
    updatedAt: 1,
    managed: true,
    filePaths: ["references/rules.md"],
  }

  // Case 1: Fetches full item and publishes with exact supporting files when version matches.
  {
    const calls: { url: string; method: string; body?: unknown }[] = []
    const editor = mountManaged(deferredItem, async (url, init) => {
      const method = init?.method ?? "GET"
      calls.push({ url, method, body: init?.body })
      if (method === "GET") return { ...deferredItem, files: { "references/rules.md": "Keep me!" } }
      return { ok: true }
    })
    await editor.editDescription("Updated description")
    await editor.clickPublish()
    assert.equal(calls.length, 2)
    assert.equal(calls[0]!.url, "/api/workspaces/ws_managed/items/it_managed1")
    assert.equal(calls[0]!.method, "GET")
    assert.equal(calls[1]!.url, "/api/workspaces/ws_managed/skills")
    assert.equal(calls[1]!.method, "POST")
    assert.ok(isObjectRecord(calls[1]!.body))
    assert.deepEqual(calls[1]!.body.files, { "references/rules.md": "Keep me!" })
  }

  // Case 2: Fails closed when fetched version mismatches (NEVER publishes files: {}).
  {
    const calls: { url: string; method: string }[] = []
    const editor = mountManaged(deferredItem, async (url, init) => {
      const method = init?.method ?? "GET"
      calls.push({ url, method })
      if (method === "GET") return { ...deferredItem, version: 5, files: { "references/rules.md": "Newer" } }
      throw new Error("must not publish on version mismatch")
    })
    await editor.editDescription("Stale edit")
    await editor.clickPublish()
    assert.deepEqual(calls, [{ url: "/api/workspaces/ws_managed/items/it_managed1", method: "GET" }])
    assert.ok(editor.toasts.some(entry => isObjectRecord(entry) && String(entry.title).includes("newer version")))
  }

  // Case 3: Fails closed when fetch rejects (NEVER publishes files: {}).
  {
    const calls: { url: string; method: string }[] = []
    const editor = mountManaged(deferredItem, async (url, init) => {
      const method = init?.method ?? "GET"
      calls.push({ url, method })
      if (method === "GET") throw new Error("network down")
      throw new Error("must not publish on fetch error")
    })
    await editor.editDescription("Offline edit")
    await editor.clickPublish()
    assert.deepEqual(calls, [{ url: "/api/workspaces/ws_managed/items/it_managed1", method: "GET" }])
    assert.ok(editor.toasts.some(entry => isObjectRecord(entry) && String(entry.description).includes("supporting files")))
  }

  // Case 4: Fails closed if fetched item unexpectedly omits files when filePaths was non-empty.
  {
    const calls: { url: string; method: string }[] = []
    const editor = mountManaged(deferredItem, async (url, init) => {
      const method = init?.method ?? "GET"
      calls.push({ url, method })
      if (method === "GET") return { ...deferredItem }
      throw new Error("must not publish without verified files")
    })
    await editor.editDescription("Missing files response")
    await editor.clickPublish()
    assert.deepEqual(calls, [{ url: "/api/workspaces/ws_managed/items/it_managed1", method: "GET" }])
  }

  // Case 5: Managed skill with empty filePaths: [] publishes files: {} without extra fetch.
  {
    const calls: { url: string; method: string; body?: unknown }[] = []
    const emptyManaged: Item = { ...deferredItem, id: "it_managed_empty", filePaths: [] }
    const editor = mountManaged(emptyManaged, async (url, init) => {
      const method = init?.method ?? "GET"
      calls.push({ url, method, body: init?.body })
      return { ok: true }
    })
    await editor.editDescription("Empty sidecar edit")
    await editor.clickPublish()
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.method, "POST")
    assert.ok(isObjectRecord(calls[0]!.body))
    assert.deepEqual(calls[0]!.body.files, {})
  }
})

test("SkillsView and DesignSheet hydrate deferred files on select, show loading state, cache by id:version, and invalidate on version bump", async (t) => {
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
  const DesignSheetComp = designSheetMod.exports.default!

  const fetchedUrls: string[] = []
  let resolver = Promise.withResolvers<Item>()
  const hydratedEvents: [string, number, Record<string, string>][] = []
  const pendingFile = vue.ref(false)
  const routeKey = vue.ref(0)
  const skillsViewMod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", "useComputerScope", "useLazyFetch", "$fetch", "problemText", skillsViewCode)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "./SkillFile.vue") return {
        props: ["skill", "path"],
        setup(props: { skill: Item; path: string }, { expose }: vue.SetupContext) {
          expose({ pending: pendingFile, finishEditing: () => !pendingFile.value })
          return () => vue.h("div", props.skill.files?.[props.path])
        },
      }
      if (name === "./DesignSheet.vue") return DesignSheetComp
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

  const designSkill: Item = {
    id: "it_design1",
    kind: "skill",
    name: "brand-design",
    body: "---\nname: brand-design\ndescription: Brand\n---\nBody",
    source: "",
    version: 1,
    updatedAt: 1,
    managed: true,
    filePaths: [DESIGN_SHEET, "references/palette.md"],
  }
  const plainSkill: Item = {
    id: "it_plain1",
    kind: "skill",
    name: "plain-skill",
    body: "---\nname: plain-skill\ndescription: Plain\n---\nBody",
    source: "",
    version: 1,
    updatedAt: 1,
  }
  const wsRef = vue.shallowRef<WorkspaceDetail>({
    id: "ws_skills",
    name: "Work",
    importProfile: "Work",
    revision: 1,
    agentAccess: "off",
    agentUsageAccess: false,
    shareSessions: true,
    primaryMachineId: null,
    modelRules: null,
    items: [designSkill, plainSkill],
    machines: [],
  })

  const renderer = createTestRenderer()
  const app = renderer.createApp({
    setup() {
      return () => vue.h(skillsViewMod.exports.default!, {
        workspace: wsRef.value,
        adding: false,
        key: routeKey.value,
        itemId: resolvePromptItemId(wsRef.value, wsRef.value.id, designSkill.id, "skills"),
        onHydrated: (itemId: string, version: number, files: Record<string, string>) => {
          hydratedEvents.push([itemId, version, files])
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
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Immediately opens DesignSheet in loading state while item fetch is in flight.
  assert.deepEqual(fetchedUrls, ["/api/workspaces/ws_skills/items/it_design1"])
  assert.match(nodeText(root), /Loading design sheet/)

  // Resolving hydration renders the design sheet iframe and emits hydrated.
  const filesV1 = { [DESIGN_SHEET]: "<main>Sheet v1</main>", "references/palette.md": "# Palette v1" }
  resolver.resolve({ ...designSkill, files: filesV1 })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  const iframe = findNode(root, n => n.tag === "iframe")
  assert.ok(iframe)
  assert.match(String(iframe.props.srcdoc), /Sheet v1/)
  assert.deepEqual(hydratedEvents, [["it_design1", 1, filesV1]])

  // Clicking the attachment shows its hydrated text with zero extra fetches.
  const attachmentBtn = findNode(root, n => n.tag === "button" && nodeText(n) === "palette.md")
  assert.ok(attachmentBtn)
  invokeProp(attachmentBtn, "onClick")
  await new Promise(resolve => setImmediate(resolve))
  assert.match(nodeText(root), /# Palette v1/)
  assert.equal(fetchedUrls.length, 1)

  // Switching away to plainSkill (zero fetch!) and back to designSkill (same version) hits cache (zero fetch!).
  const plainBtn = findNode(root, n => n.tag === "button" && nodeText(n).includes("plain-skill"))
  assert.ok(plainBtn)
  await invokeProp(plainBtn, "onClick")
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 1)

  const designBtn = findNode(root, n => n.tag === "button" && nodeText(n).includes("brand-design"))
  assert.ok(designBtn)
  await invokeProp(designBtn, "onClick")
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 1)

  // Version bump (v1 -> v2) invalidates cache and triggers a fresh fetch!
  resolver = Promise.withResolvers<Item>()
  wsRef.value = {
    ...wsRef.value,
    revision: 2,
    items: [{ ...designSkill, version: 2 }, plainSkill],
  }
  await vue.nextTick()
  assert.equal(fetchedUrls.length, 2)
  assert.match(nodeText(root), /Loading design sheet/)

  resolver.resolve({ ...designSkill, version: 2 })
  await new Promise(resolve => setImmediate(resolve))
  assert.match(nodeText(root), /Design sheet unavailable/)
  assert.equal(hydratedEvents.length, 1)
  const retry = findNode(root, n => n.tag === "button" && nodeText(n) === "Retry")
  assert.ok(retry)
  resolver = Promise.withResolvers<Item>()
  invokeProp(retry, "onClick")
  assert.equal(fetchedUrls.length, 3)

  resolver.resolve({ ...designSkill, version: 2, files: { [DESIGN_SHEET]: "<main>Sheet v2</main>", "references/palette.md": "# Palette v2" } })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  const iframeV2 = findNode(root, n => n.tag === "iframe")
  assert.ok(iframeV2)
  assert.match(String(iframeV2.props.srcdoc), /Sheet v2/)

  // Reopen via a deep link, then delete the last skill remotely without changing the route.
  routeKey.value++
  wsRef.value = { ...wsRef.value, items: [{ ...designSkill, files: filesV1 }] }
  await new Promise(resolve => setImmediate(resolve))
  const linkedFile = findNode(root, n => n.tag === "button" && nodeText(n) === "palette.md")
  assert.ok(linkedFile)
  invokeProp(linkedFile, "onClick")
  await new Promise(resolve => setImmediate(resolve))
  pendingFile.value = true
  wsRef.value = { ...wsRef.value, items: [] }
  await vue.nextTick()
  assert.match(nodeText(root), /# Palette v1/)
  pendingFile.value = false
  await vue.nextTick()
  assert.doesNotMatch(nodeText(root), /# Palette v1/)
})

test("GET /api/workspaces/:id/logo serves binary PNG with ETag/304/immutable/nosniff, shrinks workspaceIndex, and WorkspaceSettings omits unchanged logo URL on rename", async (t) => {
  const db = testDb()
  const ws1 = await createWorkspace(db, "owner", "Personal")
  const ws2 = await createWorkspace(db, "owner", "Work")
  const wsNoLogo = await createWorkspace(db, "owner", "Plain")

  await updateWorkspace(db, "owner", ws1.id, { name: "Personal", logo: LARGE_PNG_DATA_URL })
  await updateWorkspace(db, "owner", ws2.id, { name: "Work", logo: PNG_1_DATA_URL })

  // 1. workspaceIndex and workspaceIndexWithWorkspace replace base64 PNGs with short /api/workspaces/:id/logo?v=<tag> URLs.
  const index = await workspaceIndex(db, "owner", null)
  const w1 = index.workspaces.find(w => w.id === ws1.id)!
  const w2 = index.workspaces.find(w => w.id === ws2.id)!
  const wPlain = index.workspaces.find(w => w.id === wsNoLogo.id)!

  assert.ok(w1.logo?.startsWith(`/api/workspaces/${ws1.id}/logo?v=`))
  assert.ok(w2.logo?.startsWith(`/api/workspaces/${ws2.id}/logo?v=`))
  assert.equal(wPlain.logo, null)
  const indexBytes = Buffer.byteLength(JSON.stringify(index))
  assert.ok(indexBytes < 1000, `expected tiny workspaceIndex JSON (<1 KB), got ${indexBytes} bytes`)

  const bundled = await workspaceIndexWithWorkspace(db, "owner", null, ws1.id, "paths")
  assert.deepEqual(bundled.workspaces, index.workspaces)

  // 2. Binary logo endpoint headers, bytes, 304, cache-control, and 404 boundaries.
  const tag1 = new URL(`https://everyplace.test${w1.logo!}`).searchParams.get("v")!
  assert.equal(w1.logo, workspaceLogoUrl(ws1.id, tag1))

  const resImmutable = await getWorkspaceLogoResponse(db, "owner", ws1.id, { version: tag1 })
  assert.equal(resImmutable.status, 200)
  assert.equal(resImmutable.headers.get("content-type"), "image/png")
  assert.equal(resImmutable.headers.get("x-content-type-options"), "nosniff")
  assert.equal(resImmutable.headers.get("cache-control"), "private, max-age=31536000, immutable")
  const etag = resImmutable.headers.get("etag")
  assert.equal(etag, `"${tag1}"`)
  assert.deepEqual(Buffer.from(await resImmutable.arrayBuffer()), LARGE_PNG_BYTES)

  // Matching If-None-Match (strong, weak, and wildcard) returns 304 with empty body.
  for (const inm of [etag!, `W/${etag!}`, "*"]) {
    const res304 = await getWorkspaceLogoResponse(db, "owner", ws1.id, { version: tag1, ifNoneMatch: inm })
    assert.equal(res304.status, 304)
    assert.equal(res304.headers.get("etag"), etag)
    assert.equal(res304.headers.get("x-content-type-options"), "nosniff")
    assert.equal(res304.headers.get("cache-control"), "private, max-age=31536000, immutable")
    assert.equal((await res304.arrayBuffer()).byteLength, 0)
  }

  // Mismatched If-None-Match returns 200.
  const resMissEtag = await getWorkspaceLogoResponse(db, "owner", ws1.id, { version: tag1, ifNoneMatch: `"stale"` })
  assert.equal(resMissEtag.status, 200)

  // Omitted or mismatched ?v= returns private, no-cache (never immutable!).
  for (const version of [null, "wrongtag1234"]) {
    const resNoCache = await getWorkspaceLogoResponse(db, "owner", ws1.id, { version })
    assert.equal(resNoCache.status, 200)
    assert.equal(resNoCache.headers.get("cache-control"), "private, no-cache")
  }

  // Stranger, unknown workspace, and workspace without logo all return 404.
  await assert.rejects(getWorkspaceLogoResponse(db, "stranger", ws1.id, { version: tag1 }), { status: 404 })
  await assert.rejects(getWorkspaceLogoResponse(db, "owner", "ws_missing00000", { version: tag1 }), { status: 404 })
  await assert.rejects(getWorkspaceLogoResponse(db, "owner", wsNoLogo.id), { status: 404 })

  // 3. Updating logo changes tag & ETag immediately; old ?v= downgrades to no-cache.
  await updateWorkspace(db, "owner", ws2.id, { name: "Work", logo: PNG_2_DATA_URL })
  const updatedIndex = await workspaceIndex(db, "owner", null)
  const w2After = updatedIndex.workspaces.find(w => w.id === ws2.id)!
  assert.notEqual(w2After.logo, w2.logo)
  const oldTag2 = new URL(`https://everyplace.test${w2.logo!}`).searchParams.get("v")!
  const resOldV = await getWorkspaceLogoResponse(db, "owner", ws2.id, { version: oldTag2 })
  assert.equal(resOldV.headers.get("cache-control"), "private, no-cache")
  assert.deepEqual(Buffer.from(await resOldV.arrayBuffer()), PNG_2_BYTES)

  // 4. updateWorkspace with omitted logo preserves stored PNG, and PATCH validation schema accepts omitted logo.
  const WorkspaceSettingsPatch = v.object({
    name: WorkspaceSettings.entries.name,
    logo: v.optional(WorkspaceSettings.entries.logo),
  })
  assert.equal(v.is(WorkspaceSettingsPatch, { name: "Studio Renamed" }), true)
  assert.equal(v.is(WorkspaceSettingsPatch, { name: "Studio Renamed", logo: null }), true)
  assert.equal(v.is(WorkspaceSettingsPatch, { name: "Studio Renamed", logo: PNG_1_DATA_URL }), true)
  assert.equal(v.is(WorkspaceSettingsPatch, { name: "Studio Renamed", logo: w1.logo }), false)

  await updateWorkspace(db, "owner", ws1.id, { name: "Studio Renamed" })
  const [stored] = await db.select({ name: everyplaceWorkspaces.name, logo: everyplaceWorkspaces.logo })
    .from(everyplaceWorkspaces)
    .where(eq(everyplaceWorkspaces.id, ws1.id))
  assert.equal(stored!.name, "Studio Renamed")
  assert.equal(stored!.logo, LARGE_PNG_DATA_URL)

  // 5. Mounted WorkspaceSettings.vue omits unchanged logo URL in PATCH on rename, sends logo: null on remove, and sends data URL on upload.
  const settingsCode = compileClientSfc(
    "../app/components/everyplace/WorkspaceSettings.vue",
    "WorkspaceSettings.vue",
    `import { ref } from "vue";\n`,
  )
  const stub = { render: () => null }
  function mountSettings(initialLogo: string | null) {
    const patches: { url: string; body: Record<string, unknown> }[] = []
    let onUploaded: ((img: string) => void) | undefined
    const mod: { exports: { default?: vue.Component } } = { exports: {} }
    new Function("require", "module", "useImageUpload", "useToast", "$fetch", settingsCode)(
      (name: string) => name === "vue" ? vue : stub,
      mod,
      (cb: (img: string) => void) => {
        onUploaded = cb
        return { choose: () => {}, busy: vue.ref(false), error: vue.ref("") }
      },
      () => ({ add() {} }),
      async (url: string, init: { method: string; body: Record<string, unknown> }) => {
        patches.push({ url, body: init.body })
        return { id: ws1.id }
      },
    )
    const renderer = createTestRenderer()
    const UiModal = {
      render(this: { $slots: { body?: () => unknown; footer?: () => unknown } }) {
        return vue.h("div", [this.$slots.body?.(), this.$slots.footer?.()])
      },
    }
    const UiInput = {
      props: ["id", "modelValue"],
      emits: ["update:modelValue"],
      render(this: { id: string; modelValue: string; $emit: (ev: string, val: string) => void }) {
        return vue.h("input", {
          id: this.id,
          value: this.modelValue,
          onUpdateModelValue: (val: string) => this.$emit("update:modelValue", val),
        })
      },
    }
    const UiButton = {
      props: ["label", "type", "form"],
      render(this: { label: string; type?: string; form?: string }) {
        return vue.h("button", { label: this.label, type: this.type, form: this.form })
      },
    }
    const app = renderer.createApp(mod.exports.default!, {
      workspace: { id: ws1.id, name: "Personal", logo: initialLogo },
    })
    app.component("UiModal", UiModal)
    app.component("UiAvatar", stub)
    app.component("UiInput", UiInput)
    app.component("UiButton", UiButton)
    const root = new TestNode("root")
    app.mount(root)
    t.after(() => app.unmount())
    return {
      root,
      patches,
      upload(dataUrl: string) {
        onUploaded?.(dataUrl)
      },
      async setName(next: string) {
        const input = findNode(root, n => n.props.id === "workspace-name")
        assert.ok(input)
        invokeProp(input, "onUpdateModelValue", next)
        await vue.nextTick()
      },
      async submit() {
        const form = findNode(root, n => n.tag === "form")
        assert.ok(form)
        await invokeProp(form, "onSubmit", { preventDefault() {} })
      },
    }
  }

  // Rename with unchanged binary URL -> PATCH omits logo!
  const sRename = mountSettings(w1.logo)
  await sRename.setName("Renamed Studio")
  await sRename.submit()
  assert.deepEqual(sRename.patches, [{ url: `/api/workspaces/${ws1.id}`, body: { name: "Renamed Studio" } }])

  // Remove logo -> PATCH sends logo: null!
  const sRemove = mountSettings(w1.logo)
  const removeBtn = findNode(sRemove.root, n => n.props.label === "Remove logo")
  assert.ok(removeBtn)
  invokeProp(removeBtn, "onClick")
  await vue.nextTick()
  await sRemove.submit()
  assert.deepEqual(sRemove.patches, [{ url: `/api/workspaces/${ws1.id}`, body: { name: "Personal", logo: null } }])

  // Upload new PNG -> PATCH sends new data URL!
  const sUpload = mountSettings(w1.logo)
  sUpload.upload(PNG_2_DATA_URL)
  await vue.nextTick()
  await sUpload.submit()
  assert.deepEqual(sUpload.patches, [{ url: `/api/workspaces/${ws1.id}`, body: { name: "Personal", logo: PNG_2_DATA_URL } }])
})
