import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import * as serviceUtils from "../app/utils/services.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"

const NOW = Date.parse("2026-12-31T12:00:00Z")

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  parent: Node | null = null
  options: Node[] = []
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }
  addEventListener() {}
  removeEventListener() {}
  focus() { focused.push(this) }
  querySelectorAll(selector: string) {
    const attribute = /^\[(.+)\]$/.exec(selector)![1]!
    return all(this, node => node !== this && attribute in node.props)
  }
}
const focused: Node[] = []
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

function compile(path: string, globals: Record<string, unknown>, modules: Record<string, unknown>): vue.Component {
  const source = readFileSync(new URL(`../app/components/${path}`, import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: path }).descriptor, { id: path, inlineTemplate: true })
  const { code } = transformSync(`import { computed, nextTick, ref, useTemplateRef, watch } from "vue"\n${content}`, { loader: "ts", format: "cjs" })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? { render: () => null }
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

const slot = vue.defineComponent({ setup: (_, { slots }) => () => slots.default?.() })
function mount(t: TestContext, render: () => vue.VNode, components: Record<string, vue.Component> = {}) {
  focused.length = 0
  const root = new Node("root")
  const app = renderer.createApp({ render })
  app.config.warnHandler = () => {}
  app.component("UiIcon", { render: () => null })
  app.component("UiButton", vue.defineComponent({ props: ["label"], setup: props => () => vue.h("button", props.label as string) }))
  for (const [name, component] of Object.entries(components)) app.component(name, component)
  app.mount(root)
  t.after(() => app.unmount())
  return root
}

/* ComputerSync */

const skill = (id: string, name = `skill ${id}`) => ({ id, kind: "skill", name })
type Skill = ReturnType<typeof skill>
const machine = (id: string, exclusions: { itemId: string; agent: string }[] = [], extra: object = {}) =>
  ({ id, name: `Computer ${id}`, icon: "desktop", lastSeen: NOW, revision: 1, skillFiles: true, skillTargets: true, exclusions, ...extra })
type Computer = ReturnType<typeof machine>

function syncPage(t: TestContext, items: Skill[], selected: Computer | null = machine("m1")) {
  const now = vue.shallowRef(new Date(NOW))
  const workspace = vue.shallowRef({ id: "w1", name: "Main", revision: 2, items, machines: [machine("m1")] })
  const current = vue.shallowRef(selected)
  let links = 0
  const Sync = compile("everyplace/ComputerSync.vue", { useClock: () => now }, { "../../../shared/workspace-routes": {
    ...workspaceRoutes,
    // The template calls this once per skill, so it counts the rows that render.
    viewPath(view: workspaceRoutes.View) { links++; return workspaceRoutes.viewPath(view) },
  }, "../../utils/computer": computer })
  const NuxtLink = vue.defineComponent({ props: ["to"], setup: (props, { slots }) => () =>
    vue.h("a", { href: `${props.to.path}?${new URLSearchParams(props.to.query)}` }, slots.default?.()) })
  const root = mount(t, () => vue.h(Sync, { workspace: workspace.value, machine: current.value }), { NuxtLink })
  return {
    now, workspace, current, root,
    rendered() { const count = links; links = 0; return count },
    rows: () => all(root, node => node.props.class === "computer-fact").map(row => [textOf(tags(row, "a")[0]!).trim(), tags(row, "a")[0]!.props.href, textOf(tags(row, "dd")[0]!)]),
  }
}
const row = (id: string, label = "Codex and Claude Code", workspace = "w1", name = `skill ${id}`) => [name, `/skills?workspace=${workspace}&item=${id}`, label]

test("the clock leaves the skill assignments alone and still updates the computer's status", async (t) => {
  const page = syncPage(t, Array.from({ length: 500 }, (_, index) => skill(`s${index}`)))
  assert.equal(page.rendered(), 500)
  assert.match(textOf(page.root), /Updating to r2/)
  for (let tick = 1; tick <= 20; tick++) {
    page.now.value = new Date(NOW + tick * 15_000)
    await vue.nextTick()
  }
  assert.equal(page.rendered(), 0)
  assert.equal(page.rows().length, 500)
  assert.match(textOf(page.root), /Catches up on reconnect/, "a computer that stopped reporting shows it")
})

test("every change to what the skill assignments show appears at once", async (t) => {
  const page = syncPage(t, [skill("a"), skill("b")])
  const update = async (change: () => void) => { change(); await vue.nextTick(); return page.rows() }
  assert.deepEqual(page.rows(), [row("a"), row("b")])
  assert.deepEqual(await update(() => { page.current.value = machine("m1", [{ itemId: "a", agent: "codex" }]) }), [row("a", "Claude Code"), row("b")])
  assert.deepEqual(await update(() => { page.current.value = machine("m2") }), [row("a"), row("b")], "another computer")
  assert.deepEqual(await update(() => { page.current.value = machine("m2", [{ itemId: "b", agent: "claude" }], { skillTargets: false }) }), [row("a"), row("b", "Update CLI")], "an older CLI")
  assert.deepEqual(await update(() => { page.workspace.value = { ...page.workspace.value, id: "w2" } }), [row("a", undefined, "w2"), row("b", "Update CLI", "w2")], "the same skills in another workspace")
  assert.deepEqual(await update(() => { page.workspace.value = { ...page.workspace.value, items: [skill("a")] } }), [row("a", undefined, "w2")], "a removed skill")
  assert.deepEqual(await update(() => { page.workspace.value = { ...page.workspace.value, items: [skill("a", "renamed")] } }), [row("a", undefined, "w2", "renamed")])
  assert.deepEqual(await update(() => { page.workspace.value = { ...page.workspace.value, items: [] } }), [])
})

test("the only change to the workspace id is enough to update the links", async (t) => {
  // The same workspace object, so that the assignments are not computed again.
  const page = syncPage(t, [skill("a")])
  page.workspace.value = vue.shallowReactive(page.workspace.value)
  await vue.nextTick()
  page.workspace.value.id = "w2"
  await vue.nextTick()
  assert.deepEqual(page.rows(), [row("a", undefined, "w2")])
})

test("changes made in place to a skill or a computer appear too", async (t) => {
  const items = vue.reactive([skill("a")])
  const selected = vue.reactive(machine("m1"))
  const page = syncPage(t, items, selected)
  items[0]!.name = "renamed"
  await vue.nextTick()
  assert.deepEqual(page.rows(), [row("a", undefined, "w1", "renamed")])
  selected.exclusions.push({ itemId: "a", agent: "codex" })
  await vue.nextTick()
  assert.deepEqual(page.rows(), [row("a", "Claude Code", "w1", "renamed")])
  items.pop()
  await vue.nextTick()
  assert.deepEqual(page.rows(), [])
})

test("the skill assignments come back after the list of all computers was open", async (t) => {
  const selected = machine("m1")
  const page = syncPage(t, [skill("a"), skill("b")], selected)
  page.current.value = null
  await vue.nextTick()
  assert.deepEqual(page.rows(), [])
  page.workspace.value = { ...page.workspace.value, items: [skill("b")] }
  await vue.nextTick()
  page.current.value = selected
  await vue.nextTick()
  assert.deepEqual(page.rows(), [row("b")])
  page.current.value = null
  await vue.nextTick()
  page.current.value = selected
  await vue.nextTick()
  assert.deepEqual(page.rows(), [row("b")], "nothing changed in between")
})

/* ComputerActions */

const action = (machineId: string, index: number, extra: object = {}) =>
  ({ id: `${machineId}-${index}`, at: NOW - index * 60_000, kind: index % 2 ? "park" : "revive", actor: "recovery", subjectKind: "session", subject: `${machineId}-${index}`, outcome: index % 5 ? "ok" : "failed", ...extra })
function actionsPage(t: TestContext, computers: number, each: number, more = false) {
  const machines = Array.from({ length: computers }, (_, index) => ({ id: `m${index}`, name: `Computer ${index}` }))
  const answers = (count: number, more: boolean) => machines.map(({ id }) => ({ answer: { computers: [id], more, checkedAt: NOW, actions: Array.from({ length: count }, (_, index) => action(id, index)) } }))
  const live = vue.shallowRef(answers(each, more))
  const machineId = vue.ref<string>()
  const fleet = vue.shallowRef(machines)
  const workspaceId = vue.ref("w1")
  const chart: { rows?: unknown[] } = {}
  let params!: () => { limit: number }
  const Actions = compile("everyplace/ComputerActions.vue", {
    useLinkRead: (_reader: string, _ids: unknown, options: { params: typeof params }) => {
      params = options.params
      return { live, links: vue.shallowRef(new Map(machines.map(({ id }) => [id, "live"]))), loaded: vue.ref(true), status: vue.ref("success"),
        refresh: async () => { live.value = answers(Math.min(params().limit, 120), params().limit < 120) } }
    },
  }, {
    "../../utils/link-sessions": linkSessions,
    "./ActionChart.vue": vue.defineComponent({ props: ["rows", "partial"], setup: props => () => { chart.rows = props.rows; return null } }),
  })
  const root = mount(t, () => vue.h(Actions, { workspace: { id: workspaceId.value, name: "Main", machines: fleet.value }, machineId: machineId.value }))
  const button = (label: RegExp) => tags(root, "button").find(node => label.test(textOf(node)))
  return {
    root, live, fleet, machineId, workspaceId, chart, answers, button,
    rows: () => all(root, node => node.props.tabindex === "-1"),
    counts: () => /\d+ of \d+ loaded/.exec(textOf(root))?.[0],
    async press(label: RegExp) {
      const node = button(label)
      assert.ok(node, `no button ${label}`)
      ;(node.props.onClick as () => void)()
      await vue.nextTick()
      await vue.nextTick()
    },
    async outcome(value: string) {
      ;(tags(root, "select")[0]!.props["onUpdate:modelValue"] as (value: string) => void)(value)
      await vue.nextTick()
    },
  }
}

test("1,000 actions start as 50 rows with the full chart and counts, and one press shows the rest", async (t) => {
  const page = actionsPage(t, 20, 50)
  const first = page.rows()
  assert.equal(first.length, 50)
  assert.equal(page.chart.rows!.length, 1000)
  assert.equal(page.counts(), "1000 of 1000 loaded")
  assert.match(textOf(page.root), /500 reported · 100 failed/)

  await page.press(/^Show 950 more$/)
  const rows = page.rows()
  assert.equal(rows.length, 1000)
  // Compared by identity: a failed deepEqual would print the whole tree.
  assert.ok(first.every((row, index) => row === rows[index]), "the rows on screen stay")
  assert.ok(focused.length === 1 && focused[0] === rows[50], "the first new row has the focus")
  assert.ok(!page.button(/^Show/))

  // The next answer from the computers does not hide them again.
  page.live.value = page.answers(51, false)
  await vue.nextTick()
  assert.equal(page.rows().length, 1020)
})

test("50 actions have no button for more", (t) => {
  const page = actionsPage(t, 1, 50)
  assert.equal(page.rows().length, 50)
  assert.ok(!page.button(/^Show/))
})

test("a new filter, computer or workspace starts the actions over at 50 rows", async (t) => {
  const page = actionsPage(t, 3, 100)
  const starts = async (counts: string, label: RegExp) => {
    assert.equal(page.rows().length, 50)
    assert.equal(page.counts(), counts)
    await page.press(label)
  }
  await starts("300 of 300 loaded", /^Show 250 more$/)
  await page.outcome("ok")
  assert.equal(page.chart.rows!.length, 240)
  await starts("240 of 300 loaded", /^Show 190 more$/)
  await page.press(/Parked a session/)
  await starts("120 of 300 loaded", /^Show 70 more$/)
  await page.press(/^All actions$/)
  await starts("240 of 300 loaded", /^Show 190 more$/)
  await page.outcome("")
  await starts("300 of 300 loaded", /^Show 250 more$/)
  const allMachines = page.fleet.value
  page.fleet.value = allMachines.slice().reverse()
  await vue.nextTick()
  assert.equal(page.rows().length, 300, "reordering the same fleet preserves expansion")
  page.fleet.value = allMachines.slice(0, 2)
  await vue.nextTick()
  await starts("200 of 200 loaded", /^Show 150 more$/)
  page.fleet.value = allMachines
  await vue.nextTick()
  await starts("300 of 300 loaded", /^Show 250 more$/)
  page.machineId.value = "m1"
  await vue.nextTick()
  await starts("100 of 100 loaded", /^Show 50 more$/)
  page.workspaceId.value = "w2"
  await vue.nextTick()
  await starts("100 of 100 loaded", /^Show 50 more$/)
})

test("older actions are offered once every loaded one is on screen, and appear without another press", async (t) => {
  const page = actionsPage(t, 1, 50, true)
  await page.press(/^Show older$/)
  assert.equal(page.rows().length, 100)
  await page.press(/^Show older$/)
  assert.equal(page.rows().length, 120)
  assert.ok(!page.button(/^Show/))

  const several = actionsPage(t, 2, 50, true)
  assert.ok(!several.button(/^Show older$/))
  await several.press(/^Show 50 more$/)
  await several.press(/^Show older$/)
  assert.equal(several.rows().length, 200)
})

/* services/Details */

test("the activity of a service shows the same dates as before", async (t) => {
  const dates = [
    0, -1, NOW, NOW + 0.5, Date.parse("2026-01-01T00:00:00Z"), Date.parse("2024-02-29T23:59:59.999Z"), Date.parse("1999-12-31T12:00:00Z"),
    // Both sides of the clock changes in Europe and the United States.
    ...["2026-03-08T06:59:59Z", "2026-03-08T07:00:00Z", "2026-03-29T00:59:59Z", "2026-03-29T01:00:00Z", "2026-10-25T00:59:59Z", "2026-10-25T01:00:00Z", "2026-11-01T06:00:00Z"].map(Date.parse),
    ...Array.from({ length: 200 }, (_, index) => NOW - index * 7_654_321),
    8.64e15, -8.64e15,
  ]
  const service = { name: "Notes", connected: true, tools: [], activity: dates.map(at => ({ tool: "list", at, outcome: "succeeded" })) }
  const Details = compile("services/Details.vue", { useFetch: async () => ({ data: vue.ref(service), error: vue.ref() }), useMounted: () => vue.ref(true), useDecision: () => ({}) }, { "~/utils/services": serviceUtils })
  const root = mount(t, () => vue.h(vue.Suspense, null, { default: () => vue.h(Details, { id: "sv_1" }) }), { ClientOnly: slot })
  await new Promise(resolve => setImmediate(resolve))
  const shown = tags(root, "li").map(node => textOf(tags(node, "span")[1]!))
  assert.deepEqual(shown, dates.map(at => `Done · ${new Date(at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })}`))
})
