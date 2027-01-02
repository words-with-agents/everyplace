import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import type { StreamMessage } from "fleetlink/stream"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { renderToString } from "vue/server-renderer"
import * as linkStatus from "../app/utils/link-status.ts"
import * as linkTranscript from "../app/utils/link-transcript.ts"
import * as designSheetUtils from "../app/utils/design-sheet.ts"
import * as computerUtils from "../app/utils/computer.ts"
import * as skillReviewUtils from "../app/utils/skill-review.ts"
import * as skillSourceUtils from "../app/utils/skill-source.ts"
import * as doctorShared from "../shared/doctor.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as usageCost from "../shared/usage-cost.ts"
import * as usageView from "../shared/usage-view.ts"
import { applyWorkspacePoll, type Item, type WorkspaceDetail } from "../shared/workspace.ts"

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const settle = () => new Promise(resolve => setImmediate(resolve))

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number }
const rect = (left: number, top: number, width: number, height: number): Rect => ({ left, top, width, height, right: left + width, bottom: top + height })

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  options: Node[] = []
  parent: Node | null = null
  style: Record<string, string> = {}
  value = ""
  scrollTop = 0
  scrollHeight = 0
  clientHeight = 0
  offsetHeight = 0
  rect = rect(0, 0, 0, 0)
  popovers = 0
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }
  get nextElementSibling(): Node | null {
    const siblings = this.parent!.children
    return siblings.slice(siblings.indexOf(this) + 1).find(node => !node.tag.startsWith("#")) ?? null
  }
  getBoundingClientRect() { return this.rect }
  showPopover() { this.popovers++ }
  scrollTo() {}
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return null }
  getRootNode() { return { activeElement: null } }
}

function detach(node: Node) {
  if (!node.parent) return
  node.parent.children.splice(node.parent.children.indexOf(node), 1)
  node.parent = null
}
// The body takes teleported nodes. `size` gives each new element its rectangle.
function dom(size: (tag: string) => Rect = () => rect(0, 0, 0, 0)) {
  const root = new Node("root")
  const body = new Node("body")
  const renderer = vue.createRenderer<Node, Node>({
    createElement: tag => Object.assign(new Node(tag), { rect: size(tag) }),
    createText: text => new Node("#text", text),
    createComment: text => new Node("#comment", text),
    setText(node, text) { node.text = text },
    setElementText(node, text) { node.children = []; node.text = text },
    patchProp(node, key, _, next) {
      if (key === "value") node.value = String(next ?? "")
      node.props[key] = next
    },
    insert(node, parent, anchor) {
      detach(node)
      node.parent = parent
      parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
    },
    remove: detach,
    parentNode: node => node.parent,
    nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    querySelector: () => body,
  })
  return { renderer, root, body }
}

const all = (node: Node, match: (node: Node) => boolean): Node[] => [...match(node) ? [node] : [], ...node.children.flatMap(child => all(child, match))]
const tags = (node: Node, tag: string) => all(node, item => item.tag === tag)
const textOf = (node: Node): string => node.tag === "#comment" ? "" : node.text + node.children.map(textOf).join("")
function fire(node: Node, name: string, event: Record<string, unknown> = {}) {
  const handlers = node.props[name]
  for (const handler of Array.isArray(handlers) ? handlers : [handlers]) handler({ currentTarget: node, target: node, preventDefault() {}, ...event })
}

const AUTO_IMPORTS = "computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, toRef, useId, useSlots, useTemplateRef, watch"
function compile(path: string, globals: Record<string, unknown> = {}, modules: Record<string, unknown> = {}): vue.Component {
  const { descriptor } = parse(read(path), { filename: path })
  const { content } = compileScript(descriptor, { id: path, inlineTemplate: true })
  const imported = /import \{[^}]*\bdefineAsyncComponent\b[^}]*\} from "vue"/.test(content)
  const names = imported ? AUTO_IMPORTS.replace("defineAsyncComponent, ", "") : AUTO_IMPORTS
  const { code } = transformSync(`import { ${names} } from "vue"\n${content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? (name.endsWith(".vue") ? { render: () => null } : {})
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

function setGlobal(t: TestContext, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  t.after(() => original ? Object.defineProperty(globalThis, name, original) : Reflect.deleteProperty(globalThis, name))
}

/* Tooltip */

const TRIGGER = "Copy"
const renderTrigger = ({ trigger }: { trigger: Record<string, unknown> }) => vue.h("button", trigger, TRIGGER)

function tooltipPage(t: TestContext, { anchor = rect(200, 200, 80, 30), tip = rect(0, 0, 120, 24), props = { text: "Copies the link" } as Record<string, unknown>, slots = {} as Record<string, unknown> } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let clock = 10_000
  t.mock.method(performance, "now", () => clock)
  const view = Object.assign(new EventTarget(), { innerWidth: 400, innerHeight: 300 })
  setGlobal(t, "window", view)
  const { renderer, root, body } = dom(tag => ({ ...tag === "div" ? tip : anchor }))
  const app = renderer.createApp(() => vue.h(compiled, props, { default: renderTrigger, ...slots }))
  const compiled = compile("app/components/ui/Tooltip.vue")
  app.mount(root)
  t.after(() => app.unmount())
  return {
    app, body, view,
    button: tags(root, "button")[0]!,
    tip: () => all(body, node => node.props.role === "tooltip")[0],
    async wait(ms: number) {
      clock += ms
      t.mock.timers.tick(ms)
      await vue.nextTick()
    },
    async key(key: string) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key })
      view.dispatchEvent(event)
      await vue.nextTick()
      return event
    },
  }
}
const keyboardFocus = { target: { matches: (selector: string) => selector === ":focus-visible" } }

test("the tooltip renders only its trigger on the server", async () => {
  const Tooltip = compile("app/components/ui/Tooltip.vue")
  const html = await renderToString(vue.createSSRApp(() => vue.h(Tooltip, { text: "Copies the link" }, { default: renderTrigger })))
  assert.match(html, /<button>Copy<\/button>/)
  assert.doesNotMatch(html, /tooltip|aria-describedby|Copies the link/)
})

test("a hover opens the tooltip after 350 ms and leaving closes it", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onMouseenter")
  await page.wait(349)
  assert.equal(page.tip(), undefined)
  await page.wait(1)
  const tip = page.tip()!
  assert.equal(textOf(tip), "Copies the link")
  assert.equal(tip.props.class, "pointer-events-none z-70 max-w-64 wrap-anywhere rounded-md bg-inverted px-2 py-1 text-xs text-inverted")
  assert.equal(tip.popovers, 1, "the top layer keeps it above a dialog")
  assert.ok(tip.props.id)
  assert.equal(page.button.props["aria-describedby"], tip.props.id)
  fire(page.button, "onMouseleave")
  await vue.nextTick()
  assert.equal(page.tip(), undefined)
  assert.equal(page.button.props["aria-describedby"], undefined)

  // The next one opens at once for a moment, then waits again.
  fire(page.button, "onMouseenter")
  await page.wait(0)
  assert.ok(page.tip())
  fire(page.button, "onMouseleave")
  await page.wait(400)
  fire(page.button, "onMouseenter")
  await page.wait(300)
  assert.equal(page.tip(), undefined)
})

test("leaving, or the page removing the trigger, cancels a tooltip that has not opened", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onMouseenter")
  await page.wait(200)
  fire(page.button, "onMouseleave")
  await page.wait(1000)
  assert.equal(page.tip(), undefined)
  fire(page.button, "onMouseenter")
  await page.wait(200)
  page.app.unmount()
  await page.wait(1000)
  assert.equal(page.tip(), undefined)
})

test("keyboard focus opens the tooltip at once, and mouse focus does not", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onFocusin", { target: { matches: () => false } })
  await vue.nextTick()
  assert.equal(page.tip(), undefined)
  fire(page.button, "onFocusin", keyboardFocus)
  await vue.nextTick()
  assert.ok(page.tip())
  fire(page.button, "onFocusout")
  await vue.nextTick()
  assert.equal(page.tip(), undefined)
})

test("Escape closes the tooltip without closing the dialog around it", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onFocusin", keyboardFocus)
  await vue.nextTick()
  assert.equal((await page.key("a")).defaultPrevented, false)
  assert.ok(page.tip())
  assert.equal((await page.key("Escape")).defaultPrevented, true)
  assert.equal(page.tip(), undefined)
  assert.equal((await page.key("Escape")).defaultPrevented, false, "a closed tooltip leaves Escape to the dialog")
})

test("a press closes the tooltip until the pointer comes back", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onMouseenter")
  await page.wait(350)
  fire(page.button, "onClick", { detail: 1 })
  fire(page.button, "onMouseenter")
  await page.wait(1000)
  assert.equal(page.tip(), undefined)
  fire(page.button, "onMouseleave")
  fire(page.button, "onMouseenter")
  await page.wait(350)
  assert.ok(page.tip())
})

test("the tooltip sits 6 px above its trigger, flips below at the top and stays in the window", async (t) => {
  const page = tooltipPage(t)
  fire(page.button, "onFocusin", keyboardFocus)
  await vue.nextTick()
  const at = () => [page.tip()!.style.left, page.tip()!.style.top]
  assert.deepEqual(at(), ["180px", "170px"])
  page.button.rect = rect(4, 4, 50, 24)
  page.view.dispatchEvent(new Event("scroll"))
  assert.deepEqual(at(), ["8px", "34px"])
  page.button.rect = rect(380, 200, 20, 24)
  page.view.dispatchEvent(new Event("resize"))
  assert.deepEqual(at(), ["272px", "170px"])

  const tip = page.tip()!
  page.app.unmount()
  page.button.rect = rect(200, 200, 80, 30)
  page.view.dispatchEvent(new Event("resize"))
  assert.equal(tip.style.left, "272px", "a removed tooltip stops listening")
})

test("the content slot replaces the text, and a tooltip with neither never opens", async (t) => {
  const rich = tooltipPage(t, { props: {}, slots: { content: () => vue.h("b", "240K tokens") } })
  fire(rich.button, "onFocusin", keyboardFocus)
  await vue.nextTick()
  assert.equal(textOf(tags(rich.tip()!, "b")[0]!), "240K tokens")
  rich.app.unmount()
  t.mock.reset()

  const empty = tooltipPage(t, { props: {} })
  fire(empty.button, "onFocusin", keyboardFocus)
  await vue.nextTick()
  assert.equal(empty.tip(), undefined)
})

/* Textarea */

test("the textarea renders its text and attributes on the server", async () => {
  const Textarea = compile("app/components/ui/Textarea.vue")
  const html = await renderToString(vue.createSSRApp(() => vue.h(Textarea, { modelValue: "Hello", autoresize: true, id: "note", class: "font-mono", rows: 2, placeholder: "Write" })))
  assert.match(html, /^<textarea[^>]*>Hello<\/textarea>$/)
  for (const attribute of ['data-slot="textarea"', 'id="note"', 'class="font-mono"', 'rows="2"', 'placeholder="Write"']) assert.ok(html.includes(attribute), attribute)
  assert.doesNotMatch(html, /autoresize/)
})

test("the textarea follows its model both ways and grows with its text", async (t) => {
  let resized: ((entries: unknown[]) => void) | undefined
  let disconnected = 0
  setGlobal(t, "ResizeObserver", class {
    constructor(callback: (entries: unknown[]) => void) { resized = callback }
    observe() {}
    disconnect() { disconnected++ }
  })
  const Textarea = compile("app/components/ui/Textarea.vue")
  const text = vue.ref("one")
  const keys: string[] = []
  const { renderer, root } = dom()
  const app = renderer.createApp(() => vue.h(Textarea, {
    "modelValue": text.value, "autoresize": true, "aria-label": "Message", "maxlength": 500,
    "onUpdate:modelValue": (value: string) => { text.value = value },
    "onKeydown": (event: { key: string }) => { keys.push(event.key) },
  }))
  app.mount(root)
  const field = tags(root, "textarea")[0]!
  assert.equal(field.props["data-slot"], "textarea")
  assert.equal(field.props["aria-label"], "Message")
  assert.equal(field.props.maxlength, 500)
  fire(field, "onKeydown", { key: "Enter" })
  assert.deepEqual(keys, ["Enter"])

  Object.assign(field, { value: "one\ntwo", scrollHeight: 60, offsetHeight: 42, clientHeight: 40 })
  fire(field, "onInput")
  await vue.nextTick()
  assert.equal(text.value, "one\ntwo")
  assert.equal(field.style.height, "62px", "the height includes the borders")

  field.scrollHeight = 20
  text.value = ""
  await vue.nextTick()
  assert.equal(field.value, "")
  assert.equal(field.style.height, "22px")

  field.scrollHeight = 80
  resized!([{ contentRect: { width: 100 } }])
  assert.equal(field.style.height, "82px", "a narrower field wraps onto more lines")
  field.scrollHeight = 90
  resized!([{ contentRect: { width: 100 } }])
  assert.equal(field.style.height, "82px", "its own height change does not measure again")
  app.unmount()
  assert.equal(disconnected, 1)
})

test("a textarea without autoresize keeps its height", async () => {
  const Textarea = compile("app/components/ui/Textarea.vue")
  const text = vue.ref("one")
  const { renderer, root } = dom()
  const app = renderer.createApp(() => vue.h(Textarea, { modelValue: text.value }))
  app.mount(root)
  text.value = "one\ntwo"
  await vue.nextTick()
  assert.equal(tags(root, "textarea")[0]!.value, "one\ntwo")
  assert.deepEqual(tags(root, "textarea")[0]!.style, {})
  app.unmount()
})

/* Deferred modals and menus */

test("views load dialogs and menus only when someone opens them", () => {
  for (const path of ["ItemEditor.vue", "ConnectionsView.vue"]) {
    const source = read(`app/components/everyplace/${path}`)
    assert.doesNotMatch(source, /<UiModal/)
    assert.match(source, /<LazyUiModal\s+v-if=/)
  }
  // Both hold a dialog, so a static import would bring it back.
  assert.doesNotMatch(read("app/components/everyplace/ConnectionsView.vue"), /^import (?!type)\w+.*(ConnectionEditor|AddConnections)\.vue/m)
  assert.doesNotMatch(read("app/components/everyplace/UsageView.vue"), /<UiDropdownMenu/)
  for (const path of ["Tooltip.vue", "Textarea.vue"]) assert.doesNotMatch(read(`app/components/ui/${path}`), /@ui-sdk/)
})

const workspace = (items: Item[] = []): WorkspaceDetail => ({
  id: "w1", name: "Personal", importProfile: "default", revision: 1, agentAccess: "allow", agentUsageAccess: "allow", shareSessions: false, items,
  machines: [{
    id: "m1", name: "Mac", icon: null, lastSeen: 1000, revision: 1, skillsOnly: false, skillFiles: true, skillTargets: true, connectionTargets: true,
    conflict: false, diskFree: 1e9, memoryFree: 1e9, sharesJobs: false, jobs: [], exclusions: [], overrides: [],
  }],
})
function register(app: vue.App, names: string[]) {
  app.config.warnHandler = () => {}
  for (const name of names) app.component(name, { render: () => null })
}

for (const [how, event, takesFocus] of [["click", "onClick", false], ["key", "onKeydown", true]] as const) {
  test(`the usage filter menu loads on the first ${how} and opens`, async (t) => {
    const mounts: { defaultOpen: unknown; takeFocus: unknown }[] = []
    const row = { kind: "model", source: "claude", name: "claude-sonnet-4-5", server: "", calls: 1, errors: 0, timed: 1, durationMs: 100, tokens: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } }
    const UsageView = compile("app/components/everyplace/UsageView.vue", {
      useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
      useClock: () => vue.ref(new Date("2026-12-20T12:00:00Z")),
      useComputerScope: () => vue.ref(""),
      useComputerJobs: () => ({ reports: vue.ref([]) }),
      $fetch: async () => ({ snapshots: [{ machineId: "m1", day: "2026-12-19", rows: [row] }] }),
    }, {
      "@vueuse/core": { useEventListener() {}, useLocalStorage: () => vue.ref({ range: 30, hidden: [], prices: {} }) },
      "../../../shared/usage-cost": usageCost,
      "../../../shared/usage-view": usageView,
      "../../utils/computer": computerUtils,
    })
    const { renderer, root } = dom()
    const app = renderer.createApp(() => vue.h(UsageView, { workspace: workspace() }))
    register(app, ["UiButton", "UiIcon", "UiSkeleton", "UiTooltip", "LazyUiModal"])
    app.component("LazyUiDropdownMenu", vue.defineComponent({
      props: ["items", "content", "defaultOpen", "takeFocus"],
      setup(props, { slots }) {
        mounts.push({ defaultOpen: props.defaultOpen, takeFocus: props.takeFocus })
        return () => slots.default?.({ trigger: { "data-menu": "" } })
      },
    }))
    app.mount(root)
    t.after(() => app.unmount())
    await settle()

    const button = () => all(root, node => node.tag === "button" && String(node.props.class).includes("min-h-9"))
    assert.equal(mounts.length, 0)
    assert.equal(button().length, 1)
    assert.equal(button()[0]!.props["aria-haspopup"], "menu")
    const classes = button()[0]!.props.class
    fire(button()[0]!, event, { key: "ArrowDown" })
    await settle()
    assert.deepEqual(mounts, [{ defaultOpen: true, takeFocus: takesFocus }])
    assert.equal(button().length, 1, "the menu takes the place of the button")
    assert.equal(button()[0]!.props["data-menu"], "")
    assert.equal(button()[0]!.props.class, classes)
  })
}

/* Skills */

test("a poll keeps the row of every skill that did not change", async (t) => {
  type Row = { skill: Item & { description: string }; calls?: number }
  let rows: Row[] = []
  const skill = (id: string, name: string, extra: Partial<Item> = {}): Item => ({ id, kind: "skill", name, body: `---\nname: ${name}\ndescription: About ${name}\n---\n\nBody`, source: "", version: 1, updatedAt: 1, ...extra })
  const [alpha, beta, gamma] = [skill("s1", "alpha"), skill("s2", "beta", { bodyDeferred: true, bodyLength: 400 }), skill("s3", "gamma")]
  const usage = vue.shallowRef({ empty: false, hasRows: true, skills: [{ name: "alpha", calls: 5, errors: 0 }] })
  const hydrated = Promise.withResolvers<Item>()
  const SkillsView = compile("app/components/everyplace/SkillsView.vue", {
    useComputerScope: () => vue.ref(""),
    useLazyFetch: () => ({ data: usage, error: vue.ref(null), refresh: async () => {}, status: vue.ref("success") }),
    $fetch: () => hydrated.promise,
  }, {
    "./AgentMatrix.vue": vue.defineComponent({ props: ["rows"], setup: props => () => { rows = props.rows as Row[]; return null } }),
    "../../utils/skill-source": skillSourceUtils,
    "../../utils/skill-review": skillReviewUtils,
    "../../utils/design-sheet": designSheetUtils,
    "../../../shared/design-sheet": { DESIGN_SHEET: "design.md" },
    "../../../shared/doctor": doctorShared,
    "../../../shared/skill-fields": skillFields,
  })
  const current = vue.shallowRef(workspace([alpha, beta, gamma]))
  const open = vue.ref<string>()
  const { renderer, root } = dom()
  const app = renderer.createApp(() => vue.h(SkillsView, { workspace: current.value, adding: false, itemId: open.value }))
  register(app, ["NuxtLink", "UiTooltip", "UiButton", "UiIcon"])
  app.mount(root)
  t.after(() => app.unmount())
  await vue.nextTick()
  const first = rows
  assert.deepEqual(first.map(row => [row.skill.name, row.skill.description, row.calls]), [["alpha", "About alpha", 5], ["beta", "About beta", 0], ["gamma", "About gamma", 0]])

  const poll = { ...current.value, items: undefined, machines: current.value.machines.map(machine => ({ ...machine, lastSeen: 21_000, exclusions: undefined, overrides: undefined })) }
  current.value = applyWorkspacePoll(current.value, poll)!
  await vue.nextTick()
  rows.forEach((row, index) => assert.equal(row, first[index]))

  current.value = { ...current.value, items: [alpha, beta, skill("s3", "gamma", { version: 2, body: "---\nname: gamma\ndescription: New\n---\n" })] }
  await vue.nextTick()
  const edited = rows
  assert.equal(edited[0], first[0])
  assert.equal(edited[1], first[1])
  assert.equal(edited[2]!.skill.description, "New")

  open.value = "s2"
  await vue.nextTick()
  hydrated.resolve({ ...beta, body: "---\nname: beta\ndescription: Loaded\n---\n", bodyDeferred: false })
  await settle()
  open.value = undefined
  await vue.nextTick()
  assert.equal(rows[0], first[0])
  assert.equal(rows[2], edited[2])
  assert.equal(rows[1]!.skill.description, "Loaded")

  usage.value = { ...usage.value, skills: [{ name: "alpha", calls: 6, errors: 0 }] }
  await vue.nextTick()
  assert.equal(rows[0]!.calls, 6, "a new count makes a new row")
  assert.equal(rows[2], edited[2])
})

/* Live sessions */

const START = Date.parse("2026-12-20T10:00:00Z")
const step = (index: number): linkTranscript.LinkMessage[] => [
  { role: "assistant", at: START + index * 2000, text: `Step ${index}`, tools: [{ id: `tool-${index}`, name: "Bash", input: `echo ${index}` }], results: [] },
  { role: "user", at: START + index * 2000 + 1000, text: "", tools: [], results: [{ id: `tool-${index}`, text: `output-${index}`, error: false }] },
]

function livePage(t: TestContext, count: number, embedded = false) {
  let send: ((message: StreamMessage) => void) | undefined
  const link = {
    machines: vue.ref([{ id: "m1", label: "Studio", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 }]),
    connection: () => ({ subscribe: (_: string, handler: typeof send) => { send = handler; return () => {} }, cursor: () => null }),
    answered() {},
    checks: { writtenToShownMs: [] },
  }
  const { code } = transformSync(read("app/composables/useLinkSession.ts"), { loader: "ts", format: "cjs" })
  const composable: { exports: Record<string, unknown> } = { exports: {} }
  new Function("require", "module", "ref", "shallowRef", "watch", code)(
    (name: string) => name.endsWith("link-transcript") ? linkTranscript : name.endsWith("link-status") ? linkStatus : { useLinkMachines: () => link },
    composable, vue.ref, vue.shallowRef, vue.watch,
  )
  let renders = 0
  const Row = compile("app/components/everyplace/link/LinkLiveRow.vue") as { setup: (props: unknown, context: unknown) => () => vue.VNode }
  const LinkLive = compile("app/components/everyplace/link/LinkLive.vue", {
    useLinkMachines: () => link,
    useLinkTraces: () => ({ items: vue.ref([]) }),
    useLinkSession: composable.exports.useLinkSession,
  }, {
    "../../../utils/link-status": linkStatus,
    "./LinkLiveRow.vue": { ...Row, setup(props: unknown, context: unknown) { const render = Row.setup(props, context); return () => { renders++; return render() } } },
  })
  const { renderer, root } = dom()
  const app = renderer.createApp(() => vue.h(LinkLive, { target: { machineId: "m1", sessionId: "s1" }, session: null, embedded }))
  register(app, ["UiButton", "UiIcon", "UiSkeleton"])
  app.mount(root)
  t.after(() => app.unmount())
  let seq = count * 2
  send!({ kind: "snapshot", topic: "session:s1", seq, data: { messages: Array.from({ length: count }, (_, index) => step(index)).flat() } })
  return {
    root,
    scroller: () => all(root, node => "aria-live" in node.props)[0]!,
    steps: () => tags(root, "article").map(node => /Step \d+/.exec(textOf(node))![0]),
    earlier: () => tags(root, "button").find(node => textOf(node).startsWith("Show earlier")),
    async append(index: number) {
      renders = 0
      send!({ kind: "event", topic: "session:s1", seq: ++seq, at: 0, data: { type: "message", message: step(index)[0]! } })
      await vue.nextTick()
      return renders
    },
  }
}

test("a long session shows its newest 150 rows and earlier ones on request", async (t) => {
  const page = livePage(t, 1000)
  await vue.nextTick()
  assert.equal(page.steps().length, 150)
  assert.equal(page.steps()[0], "Step 850")
  assert.equal(page.steps().at(-1), "Step 999")
  assert.equal(textOf(page.earlier()!), "Show earlier (850)")

  // The row the reader sees keeps its place when rows appear above it.
  const seen = tags(page.root, "article")[0]!
  page.scroller().scrollTop = 40
  let measured = 0
  seen.getBoundingClientRect = () => rect(0, measured++ ? 3000 : 20, 100, 20)
  fire(page.earlier()!, "onClick")
  await settle()
  assert.equal(page.steps().length, 300)
  assert.equal(page.steps()[0], "Step 700")
  assert.equal(textOf(page.earlier()!), "Show earlier (700)")
  assert.equal(page.scroller().scrollTop, 40 + 2980)
})

test("a short session has no button for earlier rows", async (t) => {
  const page = livePage(t, 150)
  await vue.nextTick()
  assert.equal(page.steps().length, 150)
  assert.equal(page.earlier(), undefined)
})

test("a live row renders alone and drops the oldest only while the view follows it", async (t) => {
  const page = livePage(t, 200)
  await vue.nextTick()
  assert.equal(await page.append(200), 1)
  assert.equal(page.steps()[0], "Step 51")
  assert.equal(page.steps().length, 150)

  const scroller = page.scroller()
  Object.assign(scroller, { scrollHeight: 5000, clientHeight: 400, scrollTop: 4600 })
  fire(scroller, "onScrollPassive")
  scroller.scrollTop = 1000
  fire(scroller, "onScrollPassive")
  assert.equal(await page.append(201), 1)
  assert.equal(page.steps()[0], "Step 51", "a reader who scrolled up keeps the rows on screen")
  assert.equal(page.steps().length, 151)
})

test("a closed tool call has no content in the page", async (t) => {
  const page = livePage(t, 3)
  await vue.nextTick()
  const details = tags(page.root, "details")
  assert.equal(details.length, 3)
  assert.equal(tags(page.root, "pre").length, 0)
  fire(details[1]!, "onToggle", { target: { open: true } })
  await vue.nextTick()
  assert.deepEqual(tags(page.root, "pre").map(textOf), ["echo 1", "output-1"])
  fire(details[1]!, "onToggle", { target: { open: false } })
  await vue.nextTick()
  assert.equal(tags(page.root, "pre").length, 0)
})

/* Session list */

test("the session list searches as before and updates row times once a minute", async (t) => {
  const NOW = Date.parse("2026-12-20T12:00:00Z")
  const clocks: Record<number, vue.ShallowRef<Date>> = {}
  let formatted = 0
  const LinkSessions = compile("app/components/everyplace/link/LinkSessions.vue", {
    useClock: (interval: number) => clocks[interval] = vue.shallowRef(new Date(NOW)),
  }, {
    "@vueuse/core": { formatTimeAgo: (date: Date, _: unknown, now: Date) => { formatted++; return `${(now.getTime() - date.getTime()) / 1000}s ago` } },
  })
  const sessions = Array.from({ length: 60 }, (_, index) => ({
    id: `s${index}`, tool: index % 2 ? "codex" : "claude", title: index % 7 ? `Fix Büg ${index}` : undefined, folder: index % 5 ? `/home/me/Project-${index % 6}` : undefined, lastActivity: NOW,
    ...index % 4 ? {} : { t3: { environmentId: "e1", threadId: `t${index}`, title: `Billing ${index}`, current: true } },
  }))
  const list = { sessions: vue.shallowRef(sessions), cachedAt: vue.ref(NOW), loading: vue.ref(false), error: vue.ref(null), stale: (at: number) => at - NOW > 60_000, refresh() {} }
  let type: (value: string) => void = () => {}
  const { renderer, root } = dom()
  const app = renderer.createApp(() => vue.h(LinkSessions, { selected: null, list }))
  register(app, ["UiButton", "UiIcon", "UiBadge", "UiSkeleton"])
  app.component("UiInput", vue.defineComponent({ props: ["modelValue"], emits: ["update:modelValue"], setup: (_, { emit }) => { type = value => emit("update:modelValue", value); return () => null } }))
  app.mount(root)
  t.after(() => app.unmount())

  formatted = 0
  clocks[5000]!.value = new Date(NOW + 65_000)
  await vue.nextTick()
  assert.match(textOf(root), /Stale, listed/)
  assert.ok(formatted <= 1, `the 5 s check formatted ${formatted} times`)
  formatted = 0
  clocks[60_000]!.value = new Date(NOW + 60_000)
  await vue.nextTick()
  assert.equal(formatted, 61)

  // What the list did before: every word in any one field.
  const before = (filter: string) => {
    const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return sessions.filter(session => words.every(word => [session.title, session.folder, session.tool, session.t3?.title].some(text => text?.toLowerCase().includes(word)))).map(session => session.id)
  }
  for (const filter of ["", "  ", "claude", "BILLING", "büg 1", "project-3 codex", "claude billing 8", "home/me fix", "1codex", "undefined", "nothing"]) {
    type(filter)
    await vue.nextTick()
    assert.equal(tags(root, "li").length, before(filter).length, `“${filter}”`)
  }
  assert.ok(before("project-3 codex").length > 0)
  assert.equal(before("nothing").length, 0)
})
