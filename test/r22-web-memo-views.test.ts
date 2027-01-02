import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { formatTimeAgo } from "@vueuse/core"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as deliveries from "../app/utils/deliveries.ts"
import * as computerRuns from "../shared/computer-runs.ts"
import * as schedule from "../shared/schedule.ts"
import * as usageView from "../shared/usage-view.ts"

const NOW = new Date(2026, 11, 31, 12).getTime()
const MINUTE = 60_000

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  parent: Node | null = null
  style = {}
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }
}
function detach(node: Node) {
  if (!node.parent) return
  node.parent.children.splice(node.parent.children.indexOf(node), 1)
  node.parent = null
}
const renderer = vue.createRenderer<Node, Node>({
  createElement: tag => new Node(tag),
  createText: text => new Node("#text", text),
  createComment: text => new Node("#comment", text),
  setText(node, text) { node.text = text },
  setElementText(node, text) { node.children = []; node.text = text },
  patchProp(node, key, _, next) { node.props[key] = next },
  insert(node, parent, anchor) {
    detach(node)
    node.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
  },
  remove: detach,
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})
const all = (node: Node, match: (node: Node) => boolean): Node[] => [...match(node) ? [node] : [], ...node.children.flatMap(child => all(child, match))]
const tags = (node: Node, tag: string) => all(node, item => item.tag === tag)
const textOf = (node: Node): string => node.tag === "#comment" ? "" : node.text + node.children.map(textOf).join("")
const labelled = (root: Node, label: string) => all(root, node => node.props["aria-label"] === label)[0]!
const withText = (root: Node, tag: string, text: string | RegExp) => tags(root, tag).find(node => typeof text === "string" ? textOf(node).includes(text) : text.test(textOf(node)))!
const settle = () => new Promise(resolve => setImmediate(resolve))
async function click(node: Node) {
  for (const handler of [node.props.onClick].flat() as (() => void)[]) handler()
  await settle()
}

function compile(name: string, globals: Record<string, unknown> = {}, modules: Record<string, unknown> = {}) {
  const source = readFileSync(new URL(`../app/components/everyplace/${name}.vue`, import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: name }).descriptor, { id: name, inlineTemplate: true })
  const { code } = transformSync(`import { computed, nextTick, ref, shallowReactive, shallowRef, useTemplateRef, watch } from "vue"\n${content}`, {
    loader: "ts", format: "cjs", define: { "import.meta.server": "false" },
  })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (path: string) => path === "vue" ? vue : modules[path] ?? { render: () => null }
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

function mount(t: TestContext, component: vue.Component, props: () => Record<string, unknown> = () => ({})) {
  const root = new Node("root")
  const app = renderer.createApp({ render: () => vue.h(component, props()) })
  app.config.warnHandler = () => {}
  app.component("UiButton", vue.defineComponent({ props: ["label", "icon", "variant", "size"], setup: props => () => vue.h("button", props.label as string) }))
  app.component("UiIcon", vue.defineComponent({ props: ["name"], setup: props => () => vue.h("i", { name: props.name }) }))
  app.component("UiTooltip", vue.defineComponent({ props: ["text"], setup: (_, { slots }) => () => slots.default?.({ trigger: {} }) }))
  app.mount(root)
  t.after(() => app.unmount())
  return root
}

/** Counts how often a template reads `key` of each object, which is how often the row that shows it rendered. */
function counted<T extends { id: string }>(value: T, key: keyof T, reads: string[]): T {
  const shown = value[key]
  return Object.defineProperty({ ...value }, key, { enumerable: true, get() { reads.push(value.id); return shown } })
}
const taken = (reads: string[]) => [...new Set(reads.splice(0))].sort()

/* TasksView */

const run = (id: string, extra: object = {}) => ({
  id, at: NOW - 5 * MINUTE, outcome: "accepted", state: "finished", machineId: "m1", detail: null,
  claimedAt: NOW - 5 * MINUTE, finishedAt: NOW - 3 * MINUTE, scheduledFor: NOW - 5 * MINUTE, ...extra,
})
const task = (id: string, extra: object = {}) => ({
  id, name: `Task ${id}`, prompt: "Go", schedule: { every: 60 }, machineId: "m1", anyComputer: false, provider: "codex", model: "", project: "",
  enabled: true, nextRunAt: NOW + 10 * MINUTE, runs: [run(`${id}-run`)], ...extra,
})

function tasksPage(t: TestContext, initial: ReturnType<typeof task>[]) {
  const reads: string[] = []
  const track = (tasks: ReturnType<typeof task>[]) => ({ tasks: tasks.map(item => counted(item, "name", reads)) })
  const data = vue.shallowRef(track(initial))
  const clock = vue.shallowRef(new Date(NOW))
  const workspace = vue.shallowRef({ id: "ws", machines: [{ id: "m1", name: "Studio" }, { id: "m2", name: "Laptop" }] })
  const requests: { url: string; options: { method: string; body?: object }; done: () => void }[] = []
  const next: { tasks?: ReturnType<typeof task>[] } = {}
  const TasksView = compile("TasksView", {
    useLazyFetch: () => ({ data, error: vue.ref(), status: vue.ref("success"), refresh: async () => { if (next.tasks) data.value = track(next.tasks) } }),
    useToast: () => ({ add() {} }),
    useClock: () => clock,
    $fetch: (url: string, options: { method: string; body?: object }) => new Promise<void>(done => requests.push({ url, options, done })),
    problemText: String,
    document: { activeElement: null },
    HTMLElement: class {},
  }, {
    "@vueuse/core": { formatTimeAgo, useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume() {} }) },
    "../../../shared/computer-runs": computerRuns,
    "../../../shared/schedule": schedule,
    "../../../shared/usage-view": usageView,
    "../../utils/deliveries": deliveries,
  })
  const root = mount(t, TasksView, () => ({ workspace: workspace.value }))
  return {
    root, reads, clock, workspace, requests,
    load(tasks: ReturnType<typeof task>[]) { data.value = track(tasks); return settle() },
    afterRefresh(tasks: ReturnType<typeof task>[]) { next.tasks = tasks },
    row: (name: string) => tags(root, "li").find(node => tags(node, "button").some(button => textOf(button) === name))!,
    disclosure: (name: string) => tags(root, "button").find(node => "aria-expanded" in node.props && textOf(node) === name)!,
  }
}

test("TasksView renders only the task that opens or closes", async t => {
  const page = tasksPage(t, [task("a"), task("b"), task("c")])
  assert.deepEqual(taken(page.reads), ["a", "b", "c"])

  await click(page.disclosure("Task b"))
  assert.deepEqual(taken(page.reads), ["b"])
  assert.equal(page.disclosure("Task b").props["aria-expanded"], true)
  assert.match(textOf(page.row("Task b")), /codex · No project · Studio/)

  await click(page.disclosure("Task a"))
  assert.deepEqual(taken(page.reads), ["a"])
  assert.deepEqual(["a", "b", "c"].map(id => page.disclosure(`Task ${id}`).props["aria-expanded"]), [true, true, false])

  await click(page.disclosure("Task b"))
  assert.deepEqual(taken(page.reads), ["b"])
  assert.doesNotMatch(textOf(page.row("Task b")), /No project/)
})

test("TasksView shows refreshed tasks, renamed computers and clock ticks in open and closed rows", async t => {
  const page = tasksPage(t, [task("a"), task("b", { runs: [] })])
  await click(page.disclosure("Task a"))
  assert.match(textOf(page.row("Task a")), /5 minutes ago/)
  assert.match(textOf(page.row("Task b")), /Never ran.*in 10 minutes/)

  page.workspace.value = { ...page.workspace.value, machines: [{ id: "m1", name: "Workshop" }] }
  await settle()
  assert.equal(textOf(page.row("Task a")).match(/Workshop/g)?.length, 2, "the target and the run")
  assert.doesNotMatch(textOf(page.row("Task a")), /Studio/)

  page.workspace.value = { ...page.workspace.value, machines: [] }
  await settle()
  assert.equal(textOf(page.row("Task a")).match(/Unpaired computer/g)?.length, 2)

  page.clock.value = new Date(NOW + 3 * MINUTE)
  await settle()
  assert.equal(textOf(page.row("Task a")).match(/8 minutes ago/g)?.length, 2, "the summary and the run")
  assert.match(textOf(page.row("Task b")), /in 7 minutes/)
  page.clock.value = new Date(NOW + 20 * MINUTE)
  await settle()
  assert.match(textOf(page.row("Task b")), /Waiting for a computer/)

  await page.load([task("a", { runs: [] }), task("b", { name: "Same place", runs: [run("first")] })])
  assert.match(textOf(page.row("Task a")), /Never ran.*No runs yet/)
  assert.match(textOf(page.row("Same place")), /25 minutes ago/)

  await page.load([
    task("b", { name: "Renamed", enabled: false, runs: [] }),
    task("a", { runs: [run("late", { state: "failed", detail: "No quota" }), run("a-run")] }),
    task("c", { machineId: null }),
  ])
  assert.deepEqual(tags(page.root, "button").filter(node => "aria-expanded" in node.props).map(textOf), ["Renamed", "Task a", "Task c"])
  assert.equal(page.disclosure("Task a").props["aria-expanded"], true, "a refresh keeps the row open")
  assert.equal(textOf(page.row("Task a")).match(/No quota/g)?.length, 2)
  assert.match(textOf(page.row("Renamed")), /Paused/)
  assert.match(textOf(page.row("Task c")), /Computer removed/)

  await page.load([task("c")])
  assert.equal(tags(page.root, "li").length, 1)
})

test("TasksView dims only the busy task and acts on its refreshed state", async t => {
  const page = tasksPage(t, [task("a"), task("b")])
  const busy = () => ["Task a", "Task b"].map(name => labelled(page.root, `Edit ${name}`).props["aria-disabled"])
  assert.deepEqual(busy(), [false, false])

  await click(labelled(page.root, "Pause Task a"))
  assert.deepEqual(busy(), [true, false])
  await click(labelled(page.root, "Run now Task a"))
  assert.equal(page.requests.length, 1, "a busy task ignores clicks")

  page.afterRefresh([task("a", { enabled: false }), task("b")])
  page.requests[0]!.done()
  await settle()
  assert.deepEqual(busy(), [false, false])
  assert.equal(labelled(page.root, "Run now Task a").props["aria-disabled"], true)

  await click(labelled(page.root, "Resume Task a"))
  assert.deepEqual(page.requests.map(request => request.options.body), [{ enabled: false }, { enabled: true }])
  assert.deepEqual(busy(), [true, false])
})

/* HistoryList */

const event = (id: string, extra: object = {}) => ({
  id, v: 1, at: NOW, type: "item.updated", actor: "owner", subject: "item:i1", machineId: null as string | null, label: `Label ${id}`, area: "skills", text: `Edited ${id}`, data: { id }, ...extra,
})

async function historyPage(t: TestContext, pages: ReturnType<typeof event>[][], props: object = {}) {
  const reads: string[] = []
  const served = pages.map(page => page.map(item => counted(item, "text", reads)))
  const workspace = vue.shallowRef({ id: "ws", machines: [{ id: "m1", name: "Studio" }], items: [{ id: "i1" }] })
  const filters = vue.shallowRef<object>({})
  const HistoryList = compile("HistoryList", {
    $fetch: async (_: string, { query }: { query: { before?: string } }) => {
      const index = Number(query.before ?? 0)
      return { entries: served[index], next: served[index + 1] ? String(index + 1) : null, usage: {} }
    },
  }, {
    "./HistoryRow.vue": compile("HistoryRow"),
    "../../utils/computer-sessions": { agentName: (id: string) => id === "codex" ? "Codex" : id },
  })
  const root = mount(t, HistoryList, () => ({ workspace: workspace.value, filters: filters.value, ...props }))
  await settle()
  return {
    root, reads, workspace, filters,
    row: (id: string) => tags(root, "li").find(node => textOf(node).includes(`Edited ${id}`))!,
    toggle: (id: string) => click(withText(root, "button", `Edited ${id}`)),
    opened: () => tags(root, "pre").map(node => (JSON.parse(textOf(node)) as { data: { id: string } }).data.id),
  }
}

test("HistoryList opens several events, renders only the one that changes and keeps them open when older events load", async t => {
  const page = await historyPage(t, [[event("a"), event("b"), event("c", { at: NOW - 86_400_000 })], [event("d", { at: NOW - 86_400_000 }), event("e", { at: NOW - 2 * 86_400_000 })]])
  assert.deepEqual(taken(page.reads), ["a", "b", "c"])
  const groups = () => tags(page.root, "section").map(section => [textOf(tags(section, "h2")[0]!), tags(section, "li").length])
  assert.deepEqual(groups(), [["Thursday, Dec 31", 2], ["Wednesday, Dec 30", 1]])

  await page.toggle("a")
  assert.deepEqual(taken(page.reads), ["a"])
  await page.toggle("c")
  assert.deepEqual(taken(page.reads), ["c"])
  assert.deepEqual(page.opened(), ["a", "c"])
  assert.deepEqual(["a", "b", "c"].map(id => tags(page.row(id), "button")[0]!.props["aria-expanded"]), [true, false, true])

  await click(withText(page.root, "button", "Show older"))
  assert.deepEqual(taken(page.reads), ["d", "e"], "events already listed do not render again")
  assert.deepEqual(groups(), [["Thursday, Dec 31", 2], ["Wednesday, Dec 30", 2], ["Tuesday, Dec 29", 1]])
  assert.deepEqual(page.opened(), ["a", "c"])
  assert.equal(withText(page.root, "button", "Show older"), undefined)

  await page.toggle("a")
  await page.toggle("e")
  assert.deepEqual(page.opened(), ["c", "e"])
  page.filters.value = { q: "x" }
  await settle()
  assert.deepEqual(page.opened(), ["c"], "an event stays open when a filter brings it back")
})

for (const compact of [false, true]) test(`HistoryList follows removed items and renamed computers${compact ? " in the compact list" : ""}`, async t => {
  const page = await historyPage(t, [[
    event("item"), event("machine", { machineId: "m1", actor: "agent:codex" }), event("own", { machineId: "m1", actor: "machine:m1", subject: "machine:m1" }), event("plain", { label: null, actor: "system" }),
  ]], { compact })
  const text = (id: string) => textOf(page.row(id)).replace(/\s+/g, " ")
  assert.doesNotMatch(textOf(page.root), /removed/i)
  assert.match(text("item"), /You/)
  assert.match(text("machine"), compact ? /Studio/ : /Codex · Studio/)
  assert.match(text("own"), /Studio/)
  assert.match(text("plain"), /Everyplace/)
  taken(page.reads)

  page.workspace.value = { ...page.workspace.value, machines: [{ id: "m1", name: "Workshop" }] }
  await settle()
  assert.match(text("machine"), /Workshop/)
  assert.match(text("own"), /Workshop/)
  assert.deepEqual(taken(page.reads), ["machine", "own"])

  page.workspace.value = { ...page.workspace.value, items: [] }
  await settle()
  assert.match(text("item"), /Label item \(removed\)/)
  assert.doesNotMatch(text("own"), /\(removed\)/)

  page.workspace.value = { ...page.workspace.value, machines: [] }
  await settle()
  assert.match(text("own"), /Label own \(removed\)/)
  assert.match(text("machine"), compact ? /Removed/ : /Codex · A removed computer/)
  if (!compact) assert.match(text("own"), /A computer/)
})

/* PluginCatalog */

function catalogPage(t: TestContext, count: number) {
  const reads: string[] = []
  // The search index also reads each description, but only when the catalog changes.
  const plugin = (index: number, extra: object = {}) => ({ id: `p${index}`, name: `Plugin ${index}.`, description: "Tool", ...extra })
  const update = vue.shallowRef({ plugins: Array.from({ length: count }, (_, index) => counted(plugin(index), "description", reads)) })
  const snapshot = vue.shallowRef<{ id: string; icon?: number }[]>([])
  const bookmarks = vue.ref<string[]>([])
  const PluginCatalog = compile("PluginCatalog", {
    useHead() {},
    useFetch: (url: string) => ({ data: url === "/plugin-catalog.json" ? update : snapshot, status: vue.ref("success"), refresh() {} }),
    useLocalStorage: () => bookmarks,
  }, {
    "@everyplace/ai-plugins": {
      publicCatalog: (_: unknown, value: typeof update.value) => value.plugins,
      pluginSetup: () => undefined,
    },
    "~~/shared/chat": { chats: {} },
    "~/utils/connection-catalog": { decodeCatalogSnapshot: (value: unknown) => value, logoStyle: (icon: number) => ({ "--icon": icon }), logoSpriteVersion: "1" },
  })
  const root = mount(t, PluginCatalog)
  const save = (index: number) => labelled(root, `Save Plugin ${index}.`)
  return {
    root, reads, update, snapshot, bookmarks, plugin, save,
    ids: () => tags(root, "li").map(node => Number(textOf(node).match(/Plugin (\d+)\./)![1])),
    state: (index: number) => [save(index).props["aria-pressed"], tags(save(index), "i")[0]!.props.name],
  }
}
const SAVED = [true, "i-mingcute-bookmark-fill"]
const UNSAVED = [false, "i-lucide-bookmark"]

test("PluginCatalog renders only the plugin whose bookmark changes", async t => {
  const page = catalogPage(t, 150)
  assert.equal(page.ids().length, 60)
  page.reads.length = 0

  await click(page.save(3))
  assert.deepEqual(taken(page.reads), ["p3"])
  assert.deepEqual(page.state(3), SAVED)
  assert.deepEqual(page.state(4), UNSAVED)
  assert.ok(withText(page.root, "button", "Saved · 1"))

  page.bookmarks.value = ["p4", "p5"]
  await settle()
  assert.deepEqual(taken(page.reads), ["p3", "p4", "p5"], "bookmarks changed in another tab")
  assert.deepEqual([3, 4, 5].map(page.state), [UNSAVED, SAVED, SAVED])

  await click(withText(page.root, "button", /Load more/))
  assert.equal(page.ids().length, 120)
  assert.equal(taken(page.reads).length, 60)
})

test("PluginCatalog keeps rows right through the saved filter", async t => {
  const page = catalogPage(t, 70)
  for (const index of [2, 5, 9]) await click(page.save(index))
  await click(withText(page.root, "button", "Saved · 3"))
  assert.deepEqual(page.ids(), [2, 5, 9])
  assert.deepEqual([2, 5, 9].map(page.state), [SAVED, SAVED, SAVED])

  await click(page.save(5))
  assert.deepEqual(page.ids(), [2, 9])
  await click(withText(page.root, "button", "Saved · 2"))
  assert.equal(page.ids().length, 60)
  assert.deepEqual([2, 5, 9].map(page.state), [SAVED, UNSAVED, SAVED])
})

test("PluginCatalog shows logos and plugins that arrive later", async t => {
  const page = catalogPage(t, 4)
  const logo = (index: number) => all(page.root, node => node.props.class === "app-logo" && textOf(node.parent!.parent!).includes(`Plugin ${index}.`)).map(node => node.props.style)
  assert.deepEqual(logo(1), [])

  page.snapshot.value = [{ id: "p1", icon: 7 }]
  await settle()
  assert.deepEqual(logo(1), [{ "--icon": 7 }])
  page.snapshot.value = [{ id: "p1", icon: 8 }]
  await settle()
  assert.deepEqual(logo(1), [{ "--icon": 8 }])

  page.update.value = { plugins: [0, 1, 2, 3].map(index => page.plugin(index, index === 3 ? { description: "Same place" } : {})) }
  await settle()
  assert.ok(withText(page.root, "li", "Same place"))

  await click(page.save(2))
  page.update.value = { plugins: [page.plugin(9), page.plugin(2, { description: "Rewritten" }), page.plugin(1)] }
  await settle()
  assert.deepEqual(page.ids(), [9, 2, 1])
  assert.ok(withText(page.root, "li", "Rewritten"))
  assert.deepEqual([9, 2, 1].map(page.state), [UNSAVED, SAVED, UNSAVED])
  assert.deepEqual(logo(1), [{ "--icon": 8 }])
})

/* UsageActivity */

const ranked = (prefix: string, count: number, calls = 1000) => Array.from({ length: count }, (_, index) => ({
  key: `${prefix}${index}`, name: `${prefix}-${index}`, server: "srv", calls: calls - index, errors: 0, timed: calls - index, durationMs: 1000, avgMs: 5 as number | null,
}))
const totals = { calls: 10, errors: 0, timed: 10, durationMs: 1000 }
const summary = (sections: object): usageView.UsageSummary => ({
  days: [{ day: "2026-12-31", calls: 1, errors: 0, sessions: 1 }], sessions: [], mcpServers: [], mcpTools: [], builtins: [], skills: [],
  totals: { sessions: 1, activity: totals, mcp: totals }, empty: false, ...sections,
})

function usagePage(t: TestContext, initial: usageView.UsageSummary) {
  const current = vue.shallowRef(initial)
  let rows = 0
  const UsageActivity = compile("UsageActivity", {}, {
    // Every row shows its average time, which only the rows set to 5 ms.
    "../../../shared/usage-view": { ...usageView, formatDuration: (ms: number) => { if (ms === 5) rows++; return usageView.formatDuration(ms) } },
  })
  const root = mount(t, UsageActivity, () => ({ summary: current.value }))
  const section = (title: string) => tags(root, "section").find(node => node.props["aria-labelledby"] !== "usage-activity" && textOf(tags(node, "h2")[0]!) === title)
  return {
    root, current, section,
    names: (title: string) => tags(section(title)!, "li").map(node => textOf(tags(node, "span")[1]!)),
    more: (title: string) => tags(section(title)!, "button")[0],
    rendered: () => { const count = rows; rows = 0; return count },
  }
}

test("UsageActivity renders only the section that expands or collapses", async t => {
  const page = usagePage(t, summary({ mcpServers: ranked("server", 20), mcpTools: ranked("tool", 100), skills: ranked("skill", 3) }))
  assert.equal(page.rendered(), 8 + 8 + 3)

  await click(page.more("MCP tools")!)
  assert.equal(page.rendered(), 100)
  assert.equal(page.names("MCP tools").length, 100)
  assert.equal(textOf(page.more("MCP tools")!).trim(), "Show fewer")

  await click(page.more("Servers reported by agents")!)
  assert.equal(page.rendered(), 20, "the open tools do not render again")
  assert.equal(page.names("Servers reported by agents").length, 20)
  assert.equal(page.names("MCP tools").length, 100)

  await click(page.more("MCP tools")!)
  assert.equal(page.rendered(), 8)
  assert.equal(textOf(page.more("MCP tools")!).trim(), "Show all 100")
  assert.equal(page.more("MCP tools")!.props["aria-expanded"], false)
  assert.equal(page.more("Servers reported by agents")!.props["aria-expanded"], true)
})

test("UsageActivity follows a new summary with sections open, gone and back", async t => {
  const page = usagePage(t, summary({ mcpServers: ranked("server", 10), mcpTools: ranked("tool", 12) }))
  await click(page.more("MCP tools")!)

  page.current.value = summary({ mcpServers: ranked("other", 9, 50), mcpTools: ranked("fresh", 30), builtins: ranked("shell", 2) })
  await settle()
  assert.deepEqual(page.names("MCP tools"), ranked("fresh", 30).map(row => row.name), "stays open with the new tools")
  assert.deepEqual(page.names("Servers reported by agents"), ranked("other", 8).map(row => row.name))
  assert.match(textOf(page.section("Servers reported by agents")!), /50 calls/)
  assert.equal(textOf(page.more("Servers reported by agents")!).trim(), "Show all 9")
  assert.equal(page.names("Built-in tools").length, 2)

  page.current.value = summary({ mcpServers: ranked("other", 9, 50) })
  await settle()
  assert.equal(page.section("MCP tools"), undefined)
  assert.equal(page.section("Built-in tools"), undefined)

  page.current.value = summary({ mcpTools: ranked("back", 11) })
  await settle()
  assert.equal(page.section("Servers reported by agents"), undefined)
  assert.equal(page.names("MCP tools").length, 11)
  await click(page.more("MCP tools")!)
  assert.equal(page.names("MCP tools").length, 8)
})
