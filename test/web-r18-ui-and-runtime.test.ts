import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as doctorShared from "../shared/doctor.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as usageCost from "../shared/usage-cost.ts"
import * as usageView from "../shared/usage-view.ts"
import { applyWorkspacePoll, type Item, type WorkspaceDetail } from "../shared/workspace.ts"
import * as computerUtils from "../app/utils/computer.ts"
import * as designSheetUtils from "../app/utils/design-sheet.ts"
import * as linkStatus from "../app/utils/link-status.ts"
import * as linkTranscript from "../app/utils/link-transcript.ts"
import * as skillReviewUtils from "../app/utils/skill-review.ts"
import * as skillSourceUtils from "../app/utils/skill-source.ts"
import type { StreamMessage } from "fleetlink/stream"

const readRepo = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

interface FakeNode {
  tag: string
  text: string
  props: Record<string, unknown>
  children: FakeNode[]
  parent: FakeNode | null
  style: Record<string, string>
  value: string
  options: FakeNode[]
  scrollHeight: number
  scrollTop: number
  clientHeight: number
  focused: boolean
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  listeners: Map<string, Set<(event: unknown) => void>>
  focus: () => void
  scrollTo: (opts?: unknown) => void
  querySelector: () => null
  getRootNode: () => { activeElement: null }
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
  addEventListener: (type: string, fn: (event: unknown) => void) => void
  removeEventListener: (type: string, fn: (event: unknown) => void) => void
  dispatchEvent: (type: string, event: unknown) => void
}

function makeFakeNode(tag: string, text = ""): FakeNode {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const node: FakeNode = {
    tag,
    text,
    props: {},
    children: [],
    parent: null,
    style: {},
    value: "",
    options: [],
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
    focused: false,
    rect: { left: 100, top: 100, right: 180, bottom: 130, width: 80, height: 30 },
    listeners,
    focus() { node.focused = true },
    scrollTo() {},
    querySelector() { return null },
    getRootNode() { return { activeElement: null } },
    getBoundingClientRect() { return node.rect },
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(type, event) {
      for (const fn of listeners.get(type) ?? []) fn(event)
    },
  }
  return vue.markRaw(node)
}

function makeRenderer() {
  const renderer = vue.createRenderer<FakeNode, FakeNode>({
    createElement: tag => makeFakeNode(tag),
    createText: text => makeFakeNode("#text", text),
    createComment: text => makeFakeNode("#comment", text),
    setText(node, text) { node.text = text },
    setElementText(el, text) {
      el.text = text
      el.children.length = 0
    },
    patchProp(el, key, _prev, next) {
      if (key === "value") el.value = next == null ? "" : String(next)
      if (key === "style" && next && typeof next === "object") {
        Object.assign(el.style, next)
      }
      el.props[key] = next
    },
    insert(child, parent, anchor) {
      if (child.parent) {
        const idx = child.parent.children.indexOf(child)
        if (idx >= 0) child.parent.children.splice(idx, 1)
      }
      child.parent = parent
      if (anchor) {
        const idx = parent.children.indexOf(anchor)
        if (idx >= 0) parent.children.splice(idx, 0, child)
        else parent.children.push(child)
      } else {
        parent.children.push(child)
      }
    },
    remove(child) {
      if (!child.parent) return
      const idx = child.parent.children.indexOf(child)
      if (idx >= 0) child.parent.children.splice(idx, 1)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null
      const idx = node.parent.children.indexOf(node)
      return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null
    },
  })
  return { renderer, root: makeFakeNode("root") }
}

function findNodes(root: FakeNode, pred: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (pred(root)) out.push(root)
  for (const child of root.children) findNodes(child, pred, out)
  return out
}

function textContent(node: FakeNode): string {
  if (node.tag === "#text") return node.text
  if (node.tag === "#comment") return ""
  return node.text + node.children.map(textContent).join("")
}

function invokeFn(value: unknown, ...args: unknown[]) {
  if (typeof value === "function") return value(...args)
  if (Array.isArray(value)) {
    for (const fn of value) {
      if (typeof fn === "function") fn(...args)
    }
  }
  return undefined
}

function compileSfc(
  relPath: string,
  globals: Record<string, unknown> = {},
  modules: Record<string, unknown> = {},
  prelude = `import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, toRef, useId, useTemplateRef, watch } from "vue";\n`,
): vue.Component {
  const source = readRepo(relPath)
  const filename = relPath.split("/").pop() ?? relPath
  const compiled = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  const { code } = transformSync(`${prelude}${compiled.content}`, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  })
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name in modules) return modules[name]
    if (name.endsWith(".vue")) return { render: () => null }
    return {}
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  assert.ok(mod.exports.default, `Failed to compile ${relPath}`)
  return mod.exports.default
}

test("native Tooltip/Textarea have zero @ui-sdk imports and deferred modals/menus are lazy", () => {
  for (const rel of ["app/components/ui/Tooltip.vue", "app/components/ui/Textarea.vue"]) {
    const src = readRepo(rel)
    assert.equal(src.includes("@ui-sdk/"), false, `${rel} must not import from @ui-sdk`)
  }
  for (const rel of ["app/components/everyplace/ItemEditor.vue", "app/components/everyplace/ConnectionsView.vue"]) {
    const src = readRepo(rel)
    assert.equal(src.includes("<UiModal"), false, `${rel} must not render eager <UiModal>`)
    assert.ok(src.includes("<LazyUiModal"), `${rel} must render <LazyUiModal>`)
  }
  const usageSrc = readRepo("app/components/everyplace/UsageView.vue")
  assert.equal(usageSrc.includes("<UiDropdownMenu"), false, "UsageView.vue must not render eager <UiDropdownMenu>")
  assert.ok(usageSrc.includes("<LazyUiDropdownMenu"), "UsageView.vue must render <LazyUiDropdownMenu>")
  assert.ok(usageSrc.includes(':default-open="true"'), "UsageView.vue must pass default-open to LazyUiDropdownMenu")
})

test("Tooltip.vue supports 350ms hover delay, immediate focus, Escape dismissal, #content slot, viewport clamping, and unmount cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const winListeners = new Map<string, Set<(event: unknown) => void>>()
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  Object.defineProperty(globalThis, "window", {
    value: {
      innerWidth: 400,
      innerHeight: 300,
      addEventListener(type: string, fn: (event: unknown) => void) {
        let set = winListeners.get(type)
        if (!set) winListeners.set(type, set = new Set())
        set.add(fn)
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        winListeners.get(type)?.delete(fn)
      },
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, "document", { value: undefined, configurable: true })
  t.after(() => {
    if (origWindow) Object.defineProperty(globalThis, "window", origWindow)
    else Reflect.deleteProperty(globalThis, "window")
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc)
    else Reflect.deleteProperty(globalThis, "document")
  })

  const Tooltip = compileSfc("app/components/ui/Tooltip.vue", {}, {}, "")
  const anchorRect = { left: 10, top: 4, right: 60, bottom: 28, width: 50, height: 24 }
  const anchorTarget = { getBoundingClientRect: () => anchorRect }

  // 1. Hover delay (350ms) + pointerleave cancel + focus immediate + Escape dismiss + viewport flip/clamp
  const disabled = vue.ref(false)
  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(Tooltip, { text: "Helpful hint", disabled: disabled.value }, {
      default: ({ trigger }: { trigger: Record<string, unknown> }) => vue.h("button", trigger, "Action"),
    }),
  })
  app.mount(root)
  t.after(() => app.unmount())

  const triggerBtn = () => findNodes(root, n => n.tag === "button")[0]!
  const tipNode = () => findNodes(root, n => n.props.role === "tooltip")[0]

  assert.equal(tipNode(), undefined)
  assert.equal(triggerBtn().props["aria-describedby"], undefined)

  // Touch pointerenter must NOT schedule open
  invokeFn(triggerBtn().props.onPointerenter, { pointerType: "touch", currentTarget: anchorTarget })
  t.mock.timers.tick(500)
  await vue.nextTick()
  assert.equal(tipNode(), undefined, "touch pointerenter must not open tooltip")

  // Mouse pointerenter waits 350ms
  invokeFn(triggerBtn().props.onPointerenter, { pointerType: "mouse", currentTarget: anchorTarget })
  t.mock.timers.tick(349)
  await vue.nextTick()
  assert.equal(tipNode(), undefined, "tooltip must not open before 350ms delay")
  t.mock.timers.tick(1)
  await vue.nextTick()
  await vue.nextTick()

  const shown = tipNode()
  assert.ok(shown, "tooltip opens after 350ms hover delay")
  assert.equal(textContent(shown), "Helpful hint")
  assert.equal(shown.props["data-slot"], "tooltip")
  assert.equal(triggerBtn().props["aria-describedby"], shown.props.id)
  // Anchor is near top edge (top=4), so top placement overflows and flips to bottom and clamps left >= 8
  assert.equal(shown.props["data-side"], "bottom")
  assert.equal(shown.style.left, "8px")
  assert.equal(shown.style.top, "34px")
  assert.equal(winListeners.get("keydown")?.size, 1)

  // Escape dismisses and detaches listeners
  for (const fn of winListeners.get("keydown") ?? []) fn({ key: "Escape" })
  await vue.nextTick()
  assert.equal(tipNode(), undefined)
  assert.equal(triggerBtn().props["aria-describedby"], undefined)
  assert.equal(winListeners.get("keydown")?.size, 0)

  // Hover then leave before 350ms cancels timer cleanly
  invokeFn(triggerBtn().props.onPointerenter, { pointerType: "mouse", currentTarget: anchorTarget })
  t.mock.timers.tick(200)
  invokeFn(triggerBtn().props.onPointerleave)
  t.mock.timers.tick(300)
  await vue.nextTick()
  assert.equal(tipNode(), undefined, "pointerleave before delay must cancel tooltip")

  // Focus opens IMMEDIATELY (0ms) and blur closes immediately
  invokeFn(triggerBtn().props.onFocus, { currentTarget: anchorTarget })
  await vue.nextTick()
  assert.ok(tipNode(), "focus must show tooltip immediately")
  invokeFn(triggerBtn().props.onBlur)
  await vue.nextTick()
  assert.equal(tipNode(), undefined, "blur must close tooltip")

  // Disabled closes and prevents opening
  invokeFn(triggerBtn().props.onFocus, { currentTarget: anchorTarget })
  await vue.nextTick()
  assert.ok(tipNode())
  disabled.value = true
  await vue.nextTick()
  assert.equal(tipNode(), undefined)
  invokeFn(triggerBtn().props.onFocus, { currentTarget: anchorTarget })
  await vue.nextTick()
  assert.equal(tipNode(), undefined)
  disabled.value = false
  await vue.nextTick()

  // Unmount while hover timer is pending cleans up timer & listeners without error
  invokeFn(triggerBtn().props.onPointerenter, { pointerType: "mouse", currentTarget: anchorTarget })
  app.unmount()
  t.mock.timers.tick(500)
  assert.equal(winListeners.get("keydown")?.size ?? 0, 0)

  // 2. #content slot renders custom rich markup (used by UsageBars.vue)
  const { renderer: r2, root: root2 } = makeRenderer()
  const app2 = r2.createApp({
    setup: () => () => vue.h(Tooltip, {}, {
      content: () => vue.h("span", { "data-rich": "1" }, "240K tokens · $1.20"),
      default: ({ trigger }: { trigger: Record<string, unknown> }) => vue.h("div", { ...trigger, "data-bar": "1" }),
    }),
  })
  app2.mount(root2)
  t.after(() => app2.unmount())
  const bar = findNodes(root2, n => n.props["data-bar"] === "1")[0]!
  invokeFn(bar.props.onFocus, { currentTarget: anchorTarget })
  await vue.nextTick()
  const richTip = findNodes(root2, n => n.props.role === "tooltip")[0]!
  assert.ok(richTip)
  assert.equal(findNodes(richTip, n => n.props["data-rich"] === "1").length, 1)
  assert.equal(textContent(richTip), "240K tokens · $1.20")
})

test("Textarea.vue supports v-model, autoresize on paste and clear, attrs forwarding, and focus()", async (t) => {
  const origCss = Object.getOwnPropertyDescriptor(globalThis, "CSS")
  const origDocCtor = Object.getOwnPropertyDescriptor(globalThis, "Document")
  const origShadowCtor = Object.getOwnPropertyDescriptor(globalThis, "ShadowRoot")
  Object.defineProperty(globalThis, "CSS", {
    value: { supports: () => false },
    configurable: true,
  })
  Object.defineProperty(globalThis, "Document", { value: class {}, configurable: true })
  Object.defineProperty(globalThis, "ShadowRoot", { value: class {}, configurable: true })
  t.after(() => {
    if (origCss) Object.defineProperty(globalThis, "CSS", origCss)
    else Reflect.deleteProperty(globalThis, "CSS")
    if (origDocCtor) Object.defineProperty(globalThis, "Document", origDocCtor)
    else Reflect.deleteProperty(globalThis, "Document")
    if (origShadowCtor) Object.defineProperty(globalThis, "ShadowRoot", origShadowCtor)
    else Reflect.deleteProperty(globalThis, "ShadowRoot")
  })

  const Textarea = compileSfc("app/components/ui/Textarea.vue", {}, {}, "")
  const draft = vue.ref("")
  let keydownCount = 0
  let exposed: { focus: () => void } | null = null

  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(Textarea, {
      id: "composer",
      class: "font-mono",
      rows: 2,
      autoresize: true,
      maxlength: "500",
      required: true,
      placeholder: "Write here",
      "aria-label": "Message",
      modelValue: draft.value,
      "onUpdate:modelValue": (value: string) => { draft.value = value },
      onKeydown: () => { keydownCount++ },
      ref: (inst: { focus: () => void } | null) => { exposed = inst },
    }),
  })
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  const ta = findNodes(root, n => n.tag === "textarea")[0]!
  assert.ok(ta)
  assert.equal(ta.props["data-slot"], "textarea")
  assert.equal(ta.props["data-autoresize"], true)
  assert.equal(ta.props.id, "composer")
  assert.equal(ta.props.class, "font-mono")
  assert.equal(ta.props.rows, 2)
  assert.equal(ta.props.maxlength, "500")
  assert.equal(ta.props.required, true)
  assert.equal(ta.props["aria-label"], "Message")

  // Attrs event listener forwarding + focus()
  invokeFn(ta.props.onKeydown, { key: "Enter" })
  assert.equal(keydownCount, 1)
  exposed?.focus()
  assert.equal(ta.focused, true)

  // v-model input update + multi-line paste autoresize fallback
  ta.value = "line 1\nline 2\nline 3\nline 4\nline 5"
  ta.scrollHeight = 148
  ta.dispatchEvent("input", { target: ta })
  invokeFn(ta.props.onInput, { target: ta })
  invokeFn(ta.props.onPaste, { target: ta })
  await vue.nextTick()
  assert.equal(draft.value, "line 1\nline 2\nline 3\nline 4\nline 5")
  assert.equal(ta.style.height, "148px")

  // Clearing model shrinks height back to single-row / empty height
  ta.scrollHeight = 40
  draft.value = ""
  await vue.nextTick()
  await vue.nextTick()
  assert.equal(ta.value, "")
  assert.equal(ta.style.height, "40px")

  ta.scrollHeight = 0
  draft.value = "x"
  await vue.nextTick()
  draft.value = ""
  await vue.nextTick()
  await vue.nextTick()
  assert.equal(ta.style.height, "")
})

test("UsageView.vue defers LazyUiDropdownMenu behind click and keyboard interaction", async (t) => {
  const UsageView = compileSfc(
    "app/components/everyplace/UsageView.vue",
    {
      useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
      useClock: () => vue.ref(new Date(Date.parse("2026-12-20T12:00:00Z"))),
      useComputerScope: () => vue.ref(""),
      useComputerJobs: () => ({ reports: vue.ref([]) }),
      $fetch: async () => ({
        snapshots: [{
          machineId: "m1",
          day: "2026-12-19",
          rows: [{ kind: "model", source: "claude", name: "claude-sonnet-4-5", server: "", calls: 1, errors: 0, timed: 1, durationMs: 100, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } }],
        }],
      }),
    },
    {
      "@vueuse/core": {
        useEventListener() {},
        useLocalStorage: () => vue.ref({ range: 30, hidden: [], prices: {} }),
      },
      "../../../shared/usage-cost": usageCost,
      "../../../shared/usage-view": usageView,
      "../../utils/computer": computerUtils,
      "../ui/DropdownMenu.vue": { default: { render: () => null } },
    },
    `import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch } from "vue";\n`,
  )

  const ws: WorkspaceDetail = {
    id: "ws-1",
    name: "Personal",
    importProfile: "default",
    revision: 1,
    agentAccess: "allow",
    agentUsageAccess: "allow",
    shareSessions: false,
    items: [],
    machines: [],
  }

  let dropdownMounts = 0
  let dropdownDefaultOpen: unknown = undefined
  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(UsageView, { workspace: ws }),
  })
  app.config.warnHandler = () => {}
  app.component("LazyUiDropdownMenu", vue.defineComponent({
    props: ["items", "content", "defaultOpen"],
    setup(props, { slots }) {
      dropdownMounts++
      dropdownDefaultOpen = props.defaultOpen
      return () => vue.h("div", { "data-lazy-dropdown": "1" }, slots.default?.({ trigger: { "data-menu-trigger": "1" } }))
    },
  }))
  for (const name of ["UiButton", "UiIcon", "UiSkeleton", "UiTooltip", "LazyUiModal"]) {
    app.component(name, { render: () => null })
  }
  app.mount(root)
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  assert.equal(dropdownMounts, 0, "UsageView must not mount LazyUiDropdownMenu before interaction")
  const triggerBtn = findNodes(root, n => n.tag === "button" && n.props["aria-haspopup"] === "menu")[0]!
  assert.ok(triggerBtn, "UsageView renders deferred filter trigger button")
  assert.equal(triggerBtn.props["aria-expanded"], "false")

  invokeFn(triggerBtn.props.onClick)
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(dropdownMounts, 1)
  assert.equal(dropdownDefaultOpen, true)
})

test("SkillsView.vue keeps exact row and enriched skill object identity across workspace polls, while updated or hydrated skills get fresh objects", async (t) => {
  interface CapturedRow {
    skill: Item & { description: string; design: boolean }
    items: Item[]
    calls?: number
    errors?: number
    tokens: number
  }
  const captured: CapturedRow[][] = []
  const CaptureMatrix = vue.defineComponent({
    name: "AgentMatrix",
    props: ["rows", "workspace", "rowKey", "rowName", "noun", "rowLabel", "sort", "activityOnly"],
    emits: ["update:activityOnly", "refresh"],
    setup(props) {
      return () => {
        if (Array.isArray(props.rows)) captured.push(props.rows)
        return vue.h("div", { "data-matrix": "1" })
      }
    },
  })

  const usageData = vue.shallowRef<{ empty: boolean; hasRows: boolean; skills: { name: string; calls: number; errors: number }[] }>({
    empty: false,
    hasRows: true,
    skills: [{ name: "alpha", calls: 5, errors: 0 }],
  })
  const itemA: Item = { id: "s1", kind: "skill", name: "alpha", body: "---\nname: alpha\ndescription: First\n---\n\nBody A", source: "", version: 1, updatedAt: 1 }
  const itemB: Item = { id: "s2", kind: "skill", name: "beta", body: "---\nname: beta\ndescription: Second\n---\n", bodyDeferred: true, bodyLength: 400, source: "", version: 1, updatedAt: 1 }
  const itemC: Item = { id: "s3", kind: "skill", name: "gamma", body: "---\nname: gamma\ndescription: Third\n---\n\nBody C", source: "", version: 1, updatedAt: 1 }

  const fullBodyB = "---\nname: beta\ndescription: Second hydrated\n---\n\nFull hydrated body"
  const hydrateResolver = Promise.withResolvers<Item>()
  const SkillsView = compileSfc(
    "app/components/everyplace/SkillsView.vue",
    {
      useComputerScope: () => vue.ref(""),
      useLazyFetch: () => ({ data: usageData, error: vue.ref(null), refresh: async () => {}, status: vue.ref("success") }),
      $fetch: () => hydrateResolver.promise,
    },
    {
      "./AgentMatrix.vue": CaptureMatrix,
      "../../utils/skill-source": skillSourceUtils,
      "../../utils/skill-review": skillReviewUtils,
      "../../utils/design-sheet": designSheetUtils,
      "../../../shared/design-sheet": { DESIGN_SHEET: "design.md" },
      "../../../shared/doctor": doctorShared,
      "../../../shared/skill-fields": skillFields,
    },
  )

  const ws = vue.shallowRef<WorkspaceDetail>({
    id: "ws-1",
    name: "Main",
    importProfile: "default",
    revision: 10,
    agentAccess: "allow",
    agentUsageAccess: "allow",
    shareSessions: false,
    items: [itemA, itemB, itemC],
    machines: [{
      id: "m1", name: "Mac", icon: null, lastSeen: 1000, revision: 10,
      skillsOnly: false, skillFiles: true, skillTargets: true, connectionTargets: true,
      conflict: false, diskFree: 1e9, memoryFree: 1e9, sharesJobs: false, jobs: [],
      exclusions: [], overrides: [],
    }],
  })
  const selectedId = vue.ref<string | undefined>(undefined)

  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(SkillsView, { workspace: ws.value, adding: false, itemId: selectedId.value }),
  })
  app.config.warnHandler = () => {}
  for (const name of ["NuxtLink", "UiTooltip", "UiButton", "UiIcon"]) {
    app.component(name, { render: () => vue.h("span") })
  }
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  const initial = captured.at(-1)!
  assert.equal(initial.length, 3)
  const [rowA0, rowB0, rowC0] = initial

  // 1. Workspace poll updates machine heartbeat without changing items -> ALL rows keep exact identity (===)
  ws.value = applyWorkspacePoll(ws.value, {
    ...ws.value,
    items: undefined,
    machines: ws.value.machines.map(m => ({ ...m, lastSeen: m.lastSeen + 20_000, exclusions: undefined, overrides: undefined })),
  })!
  await vue.nextTick()
  const afterPoll = captured.at(-1)!
  assert.equal(afterPoll[0], rowA0)
  assert.equal(afterPoll[1], rowB0)
  assert.equal(afterPoll[2], rowC0)
  assert.equal(afterPoll[0]!.skill, rowA0!.skill)

  // 2. Workspace poll updates ONLY itemC -> itemA and itemB keep exact identity (===), itemC gets fresh objects
  const updatedC: Item = { ...itemC, version: 2, body: "---\nname: gamma\ndescription: Updated third\n---\n\nNew body" }
  ws.value = { ...ws.value, revision: 11, items: [itemA, itemB, updatedC] }
  await vue.nextTick()
  const afterEdit = captured.at(-1)!
  assert.equal(afterEdit[0], rowA0, "unchanged alpha row keeps exact identity")
  assert.equal(afterEdit[0]!.skill, rowA0!.skill, "unchanged alpha skill keeps exact identity")
  assert.equal(afterEdit[1], rowB0, "unchanged beta row keeps exact identity")
  assert.equal(afterEdit[1]!.skill, rowB0!.skill, "unchanged beta skill keeps exact identity")
  assert.notEqual(afterEdit[2], rowC0, "updated gamma row gets fresh object")
  assert.notEqual(afterEdit[2]!.skill, rowC0!.skill, "updated gamma skill gets fresh object")
  assert.equal(afterEdit[2]!.skill.description, "Updated third")

  // 3. Hydrating deferred itemB gives itemB a fresh object while itemA and updatedC keep exact identity!
  const rowC1 = afterEdit[2]!
  selectedId.value = itemB.id
  await vue.nextTick()
  hydrateResolver.resolve({ ...itemB, body: fullBodyB, bodyDeferred: false })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  selectedId.value = undefined
  await vue.nextTick()
  const afterHydrate = captured.at(-1)!
  assert.equal(afterHydrate[0], rowA0, "alpha row unchanged across sibling hydration")
  assert.equal(afterHydrate[2], rowC1, "gamma row unchanged across sibling hydration")
  assert.notEqual(afterHydrate[1], rowB0, "hydrated beta row gets fresh object")
  assert.notEqual(afterHydrate[1]!.skill, rowB0!.skill, "hydrated beta skill gets fresh object")
  assert.equal(afterHydrate[1]!.skill.body, fullBodyB)
  assert.equal(afterHydrate[1]!.skill.bodyDeferred, false)
})

test("LinkLive tail-windows 1,000 rows with Show earlier, lazy-mounts <details> <pre> on @toggle, and avoids redundant row renders", async (t) => {
  const machine = { id: "m1", label: "Studio", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 }
  const session = { id: "s1", tool: "claude", title: "Long session", folder: "/work", lastActivity: 0 }
  const traceItems = vue.shallowRef<{ id: string; state?: string }[]>([{ id: "trace-1", state: "running" }])

  type Handler = (msg: StreamMessage) => void
  let activeHandler: Handler | null = null
  const connection = {
    subscribe(_topic: string, cb: Handler) {
      activeHandler = cb
      return () => { if (activeHandler === cb) activeHandler = null }
    },
    cursor: () => null,
  }
  const linkMock = {
    machines: vue.ref([machine]),
    connection: () => connection,
    answered: () => {},
    checks: { writtenToShownMs: [] as number[] },
    request: async () => ({ result: { accepted: true }, traceId: "trace-2" }),
  }

  const sessionSource = readRepo("app/composables/useLinkSession.ts")
  const { code: sessionCode } = transformSync(sessionSource, { loader: "ts", format: "cjs" })
  const sessionMod: { exports: { useLinkSession?: typeof import("../app/composables/useLinkSession.ts").useLinkSession } } = { exports: {} }
  new Function("require", "module", "ref", "shallowRef", "watch", sessionCode)(
    (name: string) => name === "../utils/link-transcript" ? linkTranscript : name === "../utils/link-status" ? linkStatus : { useLinkMachines: () => linkMock },
    sessionMod,
    vue.ref,
    vue.shallowRef,
    vue.watch,
  )

  let rowRenders = 0
  const rawRow = compileSfc("app/components/everyplace/link/LinkLiveRow.vue")
  const countedRow = vue.defineComponent({
    name: "LinkLiveRow",
    props: ["row", "hasTrace"],
    emits: ["trace"],
    setup(props, ctx) {
      const setupFn = typeof rawRow === "object" && "setup" in rawRow && typeof rawRow.setup === "function" ? rawRow.setup : null
      const renderFn = setupFn?.(props, ctx)
      return () => {
        rowRenders++
        return typeof renderFn === "function" ? renderFn() : null
      }
    },
  })

  const LinkLive = compileSfc(
    "app/components/everyplace/link/LinkLive.vue",
    {
      useLinkMachines: () => linkMock,
      useLinkTraces: () => ({ items: traceItems }),
      useLinkSession: sessionMod.exports.useLinkSession,
    },
    {
      "../../../utils/link-status": linkStatus,
      "./LinkFailureNote.vue": { render: () => null },
      "./LinkLiveRow.vue": countedRow,
      "./LinkLiveComposer.vue": { render: () => null },
    },
  )

  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(LinkLive, { target: { machineId: "m1", sessionId: "s1" }, session }),
  })
  app.config.warnHandler = () => {}
  app.component("UiButton", vue.defineComponent({
    props: { label: String },
    emits: ["click"],
    setup: (props, { emit }) => () => vue.h("button", { onClick: () => emit("click") }, props.label),
  }))
  app.component("UiIcon", { render: () => vue.h("i") })
  app.component("UiSkeleton", { render: () => vue.h("span") })
  app.mount(root)
  t.after(() => app.unmount())

  // Load 1,000 rows, each with a tool call + paired result (2,000 stream messages -> 1,000 visible rows)
  const baseAt = Date.parse("2026-12-20T10:00:00.000Z")
  const messages: linkTranscript.LinkMessage[] = []
  for (let i = 0; i < 1000; i++) {
    const toolId = `tool_${i}`
    messages.push({
      role: "assistant",
      at: baseAt + i * 2000,
      text: `Step ${i}`,
      tools: [{ id: toolId, name: "Bash", input: JSON.stringify({ command: `echo step-${i}` }) }],
      results: [],
    })
    messages.push({
      role: "user",
      at: baseAt + i * 2000 + 1000,
      text: "",
      tools: [],
      results: [{ id: toolId, text: `output-${i}`, error: false }],
    })
  }
  activeHandler!({ kind: "snapshot", topic: "session:s1", seq: 2000, data: { messages } })
  await vue.nextTick()

  // Renders only tail 150 rows + Show earlier (850) button
  assert.equal(findNodes(root, n => n.tag === "article").length, 150, "must render only the last 150 rows initially")
  const earlierBtn = () => findNodes(root, n => n.tag === "button" && textContent(n).startsWith("Show earlier"))[0]
  assert.equal(textContent(earlierBtn()!), "Show earlier (850)")

  // All 150 closed <details> mount ZERO <pre> nodes!
  assert.equal(findNodes(root, n => n.tag === "details").length, 150)
  assert.equal(findNodes(root, n => n.tag === "pre").length, 0, "closed <details> must mount 0 <pre> nodes")

  // Toggling one <details> open mounts ONLY its 2 <pre> nodes (input + result), and closing unmounts them back to 0!
  const firstDetails = findNodes(root, n => n.tag === "details")[0]!
  invokeFn(firstDetails.props.onToggle, { target: { open: true } })
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.tag === "pre").length, 2, "opening one <details> mounts its input and result <pre>")
  assert.match(textContent(firstDetails), /output-850/)
  invokeFn(firstDetails.props.onToggle, { target: { open: false } })
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.tag === "pre").length, 0, "closing <details> unmounts its <pre> nodes")

  // Updating trace status without changing trace IDs triggers 0 row re-renders
  rowRenders = 0
  traceItems.value = [{ id: "trace-1", state: "done" }]
  await vue.nextTick()
  assert.equal(rowRenders, 0, "unchanged trace IDs must trigger 0 LinkLiveRow renders")

  // Clicking "Show earlier (850)" expands window to 300 rows and updates button label to "Show earlier (700)"
  invokeFn(earlierBtn()!.props.onClick)
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.tag === "article").length, 300)
  assert.equal(textContent(earlierBtn()!), "Show earlier (700)")
  assert.equal(findNodes(root, n => n.tag === "pre").length, 0)

  // Live event appends 1 row and only renders that new row (v-memo skips unchanged visible rows)
  rowRenders = 0
  activeHandler!({
    kind: "event",
    topic: "session:s1",
    seq: 2001,
    at: 0,
    data: {
      type: "message",
      message: { role: "assistant", at: baseAt + 3_000_000, text: "Live tail", tools: [], results: [] },
    },
  })
  await vue.nextTick()
  assert.equal(findNodes(root, n => n.tag === "article").length, 300)
  assert.equal(rowRenders, 1, "live append should render only the new row")
})

test("LinkSessions precomputes folder/search and isolates 5s stale ticks from 200 session rows", async (t) => {
  const baseMs = Date.parse("2026-12-20T12:00:00Z")
  const staleClock = vue.shallowRef(new Date(baseMs))
  const rowClock = vue.shallowRef(new Date(baseMs))
  const requestedIntervals: number[] = []
  let formatCalls = 0

  const LinkSessions = compileSfc(
    "app/components/everyplace/link/LinkSessions.vue",
    {
      useClock(interval: number) {
        requestedIntervals.push(interval)
        return interval === 5000 ? staleClock : rowClock
      },
    },
    {
      "@vueuse/core": {
        formatTimeAgo(date: Date, _opts: unknown, now: Date) {
          formatCalls++
          const diffSec = Math.max(0, Math.round((now.getTime() - date.getTime()) / 1000))
          return `${diffSec}s ago`
        },
      },
      "./LinkFailureNote.vue": { render: () => null },
    },
  )

  const sessions = vue.shallowRef(Array.from({ length: 200 }, (_, i) => ({
    id: `s_${i}`,
    tool: i % 2 === 0 ? "claude" : "codex",
    title: i === 42 ? "Refactor Billing" : `Session ${i}`,
    folder: i === 42 ? "/home/maxi/work/everyplace-web" : `/home/maxi/proj-${i}`,
    lastActivity: baseMs - (i + 1) * 1000,
    ...(i === 42 ? { t3: { environmentId: "e1", threadId: "t1", title: "Billing T3 Thread", current: true } } : {}),
  })))
  const cachedAt = vue.ref<number | null>(baseMs - 10_000)
  const list = {
    sessions,
    cachedAt,
    loading: vue.ref(false),
    error: vue.ref(null),
    stale: (at: number) => at - (cachedAt.value ?? at) > 25_000,
    refresh: async () => {},
  }
  const selected = vue.ref<string | null>(null)

  const { renderer, root } = makeRenderer()
  const app = renderer.createApp({
    setup: () => () => vue.h(LinkSessions, { selected: selected.value, list }),
  })
  app.config.warnHandler = () => {}
  app.component("UiInput", vue.defineComponent({
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup: (props, { emit }) => () => vue.h("input", {
      value: props.modelValue,
      onInput: (val: string) => emit("update:modelValue", val),
    }),
  }))
  app.component("UiButton", { render: () => vue.h("button") })
  app.component("UiIcon", { render: () => vue.h("i") })
  app.component("UiBadge", vue.defineComponent({ props: ["label"], setup: props => () => vue.h("span", props.label) }))
  app.component("UiSkeleton", { render: () => vue.h("span") })
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()

  assert.deepEqual(requestedIntervals, [5000, 60_000])
  assert.equal(findNodes(root, n => n.tag === "li").length, 200)
  assert.match(textContent(root), /Listed 10s ago/)
  assert.match(textContent(root), /everyplace-web/)

  // Ticking the 5s stale clock updates the stale badge with ONLY 1 formatTimeAgo call (0 row timestamp re-renders!)
  formatCalls = 0
  staleClock.value = new Date(baseMs + 30_000)
  await vue.nextTick()
  assert.match(textContent(root), /Stale, listed 40s ago/)
  assert.equal(formatCalls, 1, "5s stale clock tick must NOT re-render the 200 session rows")

  // Ticking the 60s row clock updates all 200 row timestamps
  formatCalls = 0
  rowClock.value = new Date(baseMs + 60_000)
  await vue.nextTick()
  assert.equal(formatCalls, 200, "60s row clock tick updates all 200 row timestamps")

  // Search filters using precomputed folder/title/tool/t3.title text
  const input = findNodes(root, n => n.tag === "input")[0]!
  invokeFn(input.props.onInput, "everyplace-web billing")
  await vue.nextTick()
  const matched = findNodes(root, n => n.tag === "li")
  assert.equal(matched.length, 1)
  assert.match(textContent(matched[0]!), /Billing T3 Thread/)
})
