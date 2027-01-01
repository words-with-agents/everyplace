import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as disk from "../app/utils/disk.ts"
import * as chat from "../shared/chat.ts"
import * as itemRules from "../shared/item-rules.ts"
import * as skillFields from "../shared/skill-fields.ts"

// Vue's text and select bindings look for these on a real page.
Object.assign(globalThis, { Document: class {}, ShadowRoot: class {} })

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  listeners: Record<string, (event: object) => void> = {}
  parent: Node | null = null
  options: Node[] = []
  value: unknown
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }

  addEventListener(name: string, listener: (event: object) => void) { this.listeners[name] = listener }
  getRootNode() { return {} }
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
const textOf = (node: Node): string => node.tag === "#comment" ? "" : node.text + node.children.map(textOf).join(" ")
const words = (node: Node) => textOf(node).replace(/\s+/g, " ").trim()

/** Compiles a component as the browser build does. `expose` names script variables the test reads back. */
function compile(name: string, expose: string, globals: Record<string, unknown>, modules: Record<string, unknown>) {
  const source = readFileSync(new URL(`../app/components/everyplace/${name}.vue`, import.meta.url), "utf8")
  const marked = source.replace("</script>", `expose(() => ({ ${expose} }))\n</script>`)
  const { content } = compileScript(parse(marked, { filename: name }).descriptor, { id: name, inlineTemplate: true })
  const { code } = transformSync(`import { computed, ref, shallowRef, watch } from "vue"\n${content}`, {
    loader: "ts", format: "cjs", define: { "import.meta.server": "false" },
  })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const state: { read: () => Record<string, { value: unknown }> } = { read: () => ({}) }
  const names = { ...globals, expose: (read: typeof state.read) => { state.read = read } }
  new Function("require", "module", ...Object.keys(names), code)((path: string) => path === "vue" ? vue : modules[path] ?? { render: () => null }, module, ...Object.values(names))
  return { component: module.exports.default!, state }
}
const label = vue.defineComponent({ props: ["label"], setup: props => () => vue.h("span", props.label as string) })
function mount(t: TestContext, component: vue.Component, props: Record<string, unknown>) {
  const root = new Node("root")
  const current = vue.shallowReactive(props)
  const app = renderer.createApp({ render: () => vue.h(component, { ...current }) })
  app.config.warnHandler = () => {}
  for (const name of ["UiButton", "UiCopyButton", "UiBadge"]) app.component(name, label)
  for (const name of ["UiIcon", "UiInput", "UiTextarea"]) app.component(name, { render: () => null })
  app.component("UiTooltip", vue.defineComponent({ setup: (_, { slots }) => () => slots.default?.({ trigger: {} }) }))
  app.component("LazyUiModal", vue.defineComponent({ setup: (_, { slots }) => () => slots.body?.() }))
  app.component("UiCheckbox", vue.defineComponent({
    props: ["modelValue"], emits: ["update:modelValue"],
    setup: (props, { emit }) => () => vue.h("input", { type: "checkbox", checked: props.modelValue, onChange: (event: { target: { checked: boolean } }) => emit("update:modelValue", event.target.checked) }),
  }))
  app.mount(root)
  t.after(() => app.unmount())
  return { root, props: current }
}

/** The checkbox rows, as the page shows them, and how to click one. */
function checkboxes(root: Node) {
  const rows = () => all(root, node => node.tag === "label" && node.children.some(child => child.props.type === "checkbox"))
  const input = (row: Node) => row.children.find(child => child.props.type === "checkbox")!
  const find = (id: string) => input(rows().find(row => input(row).props.value === id)!)
  return {
    ids: (key: "checked" | "disabled") => rows().map(input).filter(node => node.props[key]).map(node => node.props.value),
    texts: () => rows().map(words),
    async click(id: string) {
      const node = find(id)
      assert.ok(!node.props.disabled, `${id} is disabled`)
      const on = !node.props.checked;
      (node.props.onChange as (event: object) => void)({ target: { checked: on } })
      await vue.nextTick()
      assert.equal(find(id).props.checked, on)
    },
  }
}
/** Counts how often a template reads `key` of each object, which is how often the row that shows it rendered. */
function counted<T extends object>(value: T, key: keyof T, reads: unknown[]): T {
  const shown = value[key]
  return Object.defineProperty({ ...value }, key, { enumerable: true, get() { reads.push(shown); return shown } })
}

/* OrganizationTokens */

const skill = (i: number, name = `skill-${i}`) => ({ itemId: `s${i}`, name, version: 1 })
function tokens(t: TestContext, props: Record<string, unknown>) {
  const { component, state } = compile("OrganizationTokens", "itemIds, tokens", {
    useRequestURL: () => ({ origin: "https://everyplace.test" }), useRuntimeConfig: () => ({ public: {} }),
  }, {})
  const page = mount(t, component, { slug: "acme", agents: [], ...props })
  return { ...page, rows: checkboxes(page.root), selected: () => state.read().itemIds!.value as string[], tokens: () => state.read().tokens!.value as object[], state }
}

test("an agent token takes at most 100 skills, in the order they were selected", async (t) => {
  const skills = Array.from({ length: 103 }, (_, i) => skill(i))
  const page = tokens(t, { skills })
  const ids = skills.map(s => s.itemId)
  const order = ids.slice(0, 99).reverse()
  for (const id of order) await page.rows.click(id)
  assert.deepEqual(page.selected(), order)
  assert.deepEqual(page.rows.ids("disabled"), [])

  await page.rows.click("s100")
  assert.deepEqual(page.selected(), [...order, "s100"])
  assert.deepEqual(page.rows.ids("disabled"), ["s99", "s101", "s102"])

  await page.rows.click("s50")
  assert.deepEqual(page.rows.ids("disabled"), [])
  await page.rows.click("s102")
  const expected = [...order.filter(id => id !== "s50"), "s100", "s102"]
  assert.deepEqual(page.selected(), expected)
  assert.deepEqual(page.rows.ids("disabled"), ["s50", "s99", "s101"])
  assert.deepEqual(page.rows.ids("checked"), ids.filter(id => expected.includes(id)))

  // The form goes away while the new token is shown, and comes back with the same selection.
  page.props.issued = "token"
  await vue.nextTick()
  assert.deepEqual(page.rows.texts(), [])
  assert.equal(all(page.root, node => node.tag === "code").length, 100)
  page.props.issued = undefined
  await vue.nextTick()
  assert.deepEqual(page.rows.ids("disabled"), ["s50", "s99", "s101"])
  await page.rows.click("s102")
  assert.deepEqual(page.rows.ids("disabled"), [])
  assert.deepEqual(page.selected(), expected.slice(0, -1))
})

test("selecting a skill renders its row alone, and a renamed or moved skill shows at once", async (t) => {
  const reads: unknown[] = []
  const page = tokens(t, { skills: [0, 1, 2].map(i => counted(skill(i), "name", reads)) })
  await page.rows.click("s1")
  // Each row reads its name once to compare it, and a row that renders reads it again.
  reads.length = 0
  await page.rows.click("s2")
  assert.deepEqual(reads.toSorted(), ["skill-0", "skill-1", "skill-2", "skill-2"])

  page.props.skills = [skill(2), skill(1, "renamed"), skill(3)]
  await vue.nextTick()
  assert.deepEqual(page.rows.texts(), ["skill-2", "renamed", "skill-3"])
  assert.deepEqual(page.rows.ids("checked"), ["s2", "s1"])
  await page.rows.click("s1")
  assert.deepEqual(page.selected(), ["s2"])
})

test("checking an ID that is already selected never adds it twice", async (t) => {
  const page = tokens(t, { skills: [skill(0), skill(1)] })
  const box = all(page.root, node => node.props.value === "s0")[0]!
  const change = (on: boolean) => (box.props.onChange as (event: object) => void)({ target: { checked: on } })
  change(true)
  change(true)
  assert.deepEqual(page.selected(), ["s0"])
  change(false)
  assert.deepEqual(page.selected(), [])
})

test("a token lists its skills by name in scope order, with the first name for a repeated ID and the ID when it is gone", async (t) => {
  const agents = [{ id: "t1", name: "CI", itemIds: ["s2", "gone", "s1", "s2"] }, { id: "t2", name: "Bot", itemIds: [] }]
  const page = tokens(t, { agents, skills: [skill(1), skill(2), skill(1, "second name")] })
  assert.deepEqual(page.tokens(), [{ id: "t1", name: "CI", scope: "skill-2, gone, skill-1, skill-2" }, { id: "t2", name: "Bot", scope: "" }])
  page.props.skills = [skill(1, ""), { ...skill(9), itemId: "gone" }]
  await vue.nextTick()
  assert.deepEqual(page.tokens()[0], { id: "t1", name: "CI", scope: "s2, skill-9, , s2" })
})

/* ChatSetup */

test("the chat prompt keeps its selection, and a row follows its item", async (t) => {
  const { component, state } = compile("ChatSetup", "selected, open: { value: open }", {
    useRequestURL: () => ({ origin: "https://everyplace.test" }), useToast: () => ({ add() {} }), useCopy: () => ({ copy: async () => true }),
  }, { "~~/shared/chat": chat })
  const item = (id: string, extra: object = {}) => ({ id, name: `Item ${id}`, kind: "skill", body: "Do it", source: "", version: 1, updatedAt: 1, ...extra })
  const workspace = (items: object[]) => ({ id: "ws", name: "Home", items, machines: [], agentAccess: "off" })
  const reads: unknown[] = []
  const page = mount(t, component, { workspace: workspace([counted(item("a"), "name", reads), counted(item("b"), "name", reads), item("script", { kind: "script" }), item("c", { kind: "connection" })]), item: { id: "b" } })
  const open = state.read().open!.value as (chat: string) => void
  open("Claude")
  await vue.nextTick()
  const rows = checkboxes(page.root)
  const selected = () => state.read().selected!.value
  assert.deepEqual(rows.texts(), ["Item a skill · v1", "Item b skill · v1", "Item c Name only"])
  assert.deepEqual(rows.ids("checked"), ["b"])

  reads.length = 0
  await rows.click("c")
  assert.deepEqual(reads.filter(name => name === "Item a"), ["Item a"], "a row that did not change is compared, not rendered")
  await rows.click("a")
  assert.deepEqual(selected(), ["b", "c", "a"])
  await rows.click("b")
  await rows.click("b")
  assert.deepEqual(selected(), ["c", "a", "b"])
  await rows.click("c")

  page.props.workspace = workspace([item("b", { version: 2 }), item("a", { name: "Renamed" }), item("c", { kind: "instruction" })])
  await vue.nextTick()
  assert.deepEqual(rows.texts(), ["Item b skill · v2", "Renamed skill · v1", "Item c instruction · v1"])
  assert.deepEqual(rows.ids("checked"), ["b", "a"])
  await rows.click("a")
  assert.deepEqual(selected(), ["b"])

  open("ChatGPT")
  await vue.nextTick()
  assert.deepEqual(rows.ids("checked"), ["b"])
})

/* ComputerStorage */

test("cleanup rows follow each computer's name and sizes, and keep their selection while they exist", async (t) => {
  const { component, state } = compile("ComputerStorage", "selected, prompt", {
    useClock: () => vue.ref(new Date(1)), useComputerColor: () => () => "#888",
  }, { "@vueuse/core": { formatTimeAgo: () => "now" }, "../../utils/computer": computer, "../../utils/disk": disk, "../../../shared/doctor": { LOW_DISK: 0 } })
  const GB = 1024 ** 3
  const machine = (id: string, name: string, sizes: Record<string, number>) => ({
    id, name, lastSeen: 1, diskFree: 20 * GB, doctor: { result: { completedAt: 1, disk: { total: 100 * GB, atLeast: GB, categories: Object.entries(sizes).map(([source, size]) => ({ source, atLeast: size * GB, atMost: size * GB })) } } },
  })
  const page = mount(t, component, { machines: [machine("m1", "Studio", { pnpm: 2, docker: 5 }), machine("m2", "Laptop", { pnpm: 4, cargo: 0 })] })
  const rows = checkboxes(page.root)
  const selected = () => state.read().selected!.value
  const text = (name: string, source: string, size: number) => `${name} ${disk.diskCategoryLabel(source)} ${computer.bytes(size * GB)}`
  assert.deepEqual(rows.texts(), [text("Studio", "docker", 5), text("Laptop", "pnpm", 4), text("Studio", "pnpm", 2)])

  await rows.click("m1:pnpm")
  await rows.click("m2:pnpm")
  assert.deepEqual(selected(), ["m1:pnpm", "m2:pnpm"])
  assert.deepEqual(rows.ids("checked"), ["m2:pnpm", "m1:pnpm"])

  page.props.machines = [machine("m1", "Studio", { pnpm: 2, docker: 5 }), machine("m2", "Laptop", { pnpm: 3 })]
  await vue.nextTick()
  assert.deepEqual(rows.texts(), [text("Studio", "docker", 5), text("Laptop", "pnpm", 3), text("Studio", "pnpm", 2)])

  page.props.machines = [machine("m1", "Tower", { pnpm: 9, docker: 5 }), machine("m2", "Laptop", { pnpm: 4, cargo: 1 })]
  await vue.nextTick()
  assert.deepEqual(rows.texts(), [text("Tower", "pnpm", 9), text("Tower", "docker", 5), text("Laptop", "pnpm", 4), text("Laptop", "cargo", 1)])
  assert.deepEqual(rows.ids("checked"), ["m1:pnpm", "m2:pnpm"])
  assert.match(state.read().prompt!.value as string, /"Tower"/)

  page.props.machines = [machine("m1", "Tower", { docker: 5 }), machine("m2", "Laptop", { pnpm: 3 })]
  await vue.nextTick()
  assert.deepEqual(selected(), ["m2:pnpm"])
  assert.deepEqual(rows.ids("checked"), ["m2:pnpm"])
  await rows.click("m2:pnpm")
  assert.deepEqual(selected(), [])
})

/* AddSkillForm */

test("each imported skill shows its own problem or the version it replaces, and editing one updates the rows it affects", async (t) => {
  const bodies: string[] = []
  const { component, state } = compile("AddSkillForm", "way, candidates", { useToast: () => ({ add() {} }) }, {
    "@vueuse/core": { useFileDialog: () => ({ open() {}, onChange() {} }) },
    "../../../shared/item-rules": itemRules,
    "../../../shared/skill-fields": { skillFields: (body: string) => { bodies.push(body); return skillFields.skillFields(body) } },
    "../../../shared/skill-import": { skillSlug: (name: string) => name },
  })
  const item = (name: string, version: number, kind = "skill") => ({ id: `${kind}-${name}-${version}`, kind, name, version, body: "", source: "" })
  const page = mount(t, component, { workspace: { id: "ws", items: [item("notes", 9, "connection"), item("notes", 3), item("notes", 7), item("plan", 2)] } })
  const { way, candidates } = state.read() as { way: vue.Ref<string>; candidates: vue.Ref<{ name: string; selected: boolean }[]> }
  way.value = "file"
  await vue.nextTick()
  candidates.value = ["notes", "fresh", "fresh", "Not valid"].map(name => ({ name, body: `---\nname: x\ndescription: About ${name}\n---\n`, source: "", selected: true }))
  await vue.nextTick()
  const list = () => all(page.root, node => node.tag === "li")
  const nameInput = (i: number) => all(list()[i]!, node => node.props.maxlength === "64")[0]!
  const rows = () => list().map((row, i) => {
    const text = words(row)
    return [nameInput(i).value, nameInput(i).props["aria-invalid"], text.match(/Use lowercase|unique name/)?.[0], text.match(/Replaces v\d+/)?.[0]]
  })
  async function rename(i: number, name: string) {
    const input = nameInput(i)
    input.value = name
    input.listeners.input!({ target: input })
    await vue.nextTick()
  }
  assert.deepEqual(rows(), [["notes", false, undefined, "Replaces v3"], ["fresh", true, "unique name", undefined], ["fresh", true, "unique name", undefined], ["Not valid", true, "Use lowercase", undefined]])

  bodies.length = 0
  await rename(3, "plan")
  assert.equal(bodies.length, 1, "only the renamed row renders")
  assert.deepEqual(rows()[3], ["plan", false, undefined, "Replaces v2"])

  await rename(1, "notes")
  assert.deepEqual(rows(), [["notes", true, "unique name", "Replaces v3"], ["notes", true, "unique name", "Replaces v3"], ["fresh", false, undefined, undefined], ["plan", false, undefined, "Replaces v2"]])

  const box = all(list()[1]!, node => node.props.type === "checkbox")[0]!;
  (box.props.onChange as (event: object) => void)({ target: { checked: false } })
  await vue.nextTick()
  assert.equal(candidates.value[1]!.selected, false)
  assert.equal(all(list()[1]!, node => node.props.type === "checkbox")[0]!.props.checked, false)
  assert.deepEqual(rows().map(row => row[1]), [false, false, false, false])

  page.props.workspace = { id: "ws", items: [item("notes", 4), item("fresh", 1)] }
  await vue.nextTick()
  assert.deepEqual(rows().map(row => row[3]), ["Replaces v4", "Replaces v4", "Replaces v1", undefined])

  candidates.value = [{ ...candidates.value[2]!, name: "plan" }]
  await vue.nextTick()
  assert.deepEqual(rows(), [["plan", false, undefined, undefined]])
})
