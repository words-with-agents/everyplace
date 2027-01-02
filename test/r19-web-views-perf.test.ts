import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { refDebounced } from "@vueuse/core"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as designSheetUtils from "../app/utils/design-sheet.ts"
import * as skillReviewUtils from "../app/utils/skill-review.ts"
import * as skillSourceUtils from "../app/utils/skill-source.ts"
import * as appGroups from "../app/utils/app-groups.ts"
import * as connectionCatalogUtils from "../app/utils/connection-catalog.ts"
import * as connectionMigration from "../app/utils/connection-migration.ts"
import { rankByLabel, rankEntries } from "../shared/command-palette.ts"
import * as doctorShared from "../shared/doctor.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import type { Item, WorkspaceDetail } from "../shared/workspace.ts"

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const settle = () => new Promise(resolve => setImmediate(resolve))
const catalog = connectionCatalogUtils.connectionCatalog(JSON.parse(read("public/executor-catalog.v2.json")) as connectionCatalogUtils.CatalogSnapshot)

class Node {
  props: Record<string, unknown> = {}
  children: Node[] = []
  parent: Node | null = null
  style: Record<string, string> = {}
  options: Node[] = []
  value = ""
  open = false
  // Taller than its box, so that a list does not add its next page by itself.
  scrollHeight = 2000
  clientHeight = 0
  scrollTop = 0
  tag: string
  text: string
  constructor(tag: string, text = "") {
    this.tag = tag
    this.text = text
    vue.markRaw(this)
  }
  showModal() { this.open = true }
  close() { this.open = false }
  focus() { focused.push(this) }
  scrollTo() {}
  scrollIntoView() {}
  addEventListener() {}
  removeEventListener() {}
  querySelector() { return null }
  closest() { return null }
  // Enough for "tbody th button": each part is a tag inside the one before.
  querySelectorAll(selector: string) {
    return selector.split(" ").reduce<Node[]>((nodes, tag) => nodes.flatMap(node => tags(node, tag).filter(match => match !== node)), [this])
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
const button = (root: Node, label: string | RegExp) => tags(root, "button").find(node => {
  const text = String(node.props["aria-label"] ?? "") || textOf(node)
  return typeof label === "string" ? text === label : label.test(text)
})
async function fire(node: Node | undefined, name: string, event: Record<string, unknown> = {}) {
  assert.ok(node, `no element for ${name}`)
  let prevented = false
  const handlers = [node.props[name]].flat() as ((event: unknown) => void)[]
  assert.ok(handlers[0], `no ${name} on the element`)
  for (const handler of handlers) handler({ currentTarget: node, target: node, preventDefault() { prevented = true }, ...event })
  await settle()
  await vue.nextTick()
  return prevented
}

const AUTO_IMPORTS = ["computed", "defineAsyncComponent", "nextTick", "onMounted", "ref", "shallowRef", "useTemplateRef", "watch"]
function compile(path: string, globals: Record<string, unknown> = {}, modules: Record<string, unknown> = {}): vue.Component {
  const { descriptor } = parse(read(path), { filename: path })
  const { content } = compileScript(descriptor, { id: path, inlineTemplate: true })
  const names = AUTO_IMPORTS.filter(name => !new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from "vue"`).test(content))
  const { code } = transformSync(`import { ${names.join(", ")} } from "vue"\n${content}`, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name in modules) {
      if (modules[name] instanceof Error) throw modules[name]
      return modules[name]
    }
    return name.endsWith(".vue") ? { render: () => null } : {}
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  return module.exports.default!
}

const UiButton = vue.defineComponent({ props: ["label", "icon", "variant", "size", "loading", "disabled"], setup: (props, { slots }) => () => vue.h("button", slots.default?.() ?? props.label as string) })
function mount(t: TestContext, render: () => vue.VNode, components: Record<string, vue.Component> = {}) {
  const root = new Node("root")
  const app = renderer.createApp({ render })
  app.config.warnHandler = () => {}
  for (const name of ["UiIcon", "UiTooltip", "UiCopyButton", "UiCheckbox", "UiInput", "UiEmpty"]) if (!components[name]) app.component(name, { render: () => null })
  app.component("UiButton", UiButton)
  app.component("NuxtLink", vue.defineComponent({ props: ["to"], setup: (props, { slots }) => () => vue.h("a", { href: props.to as string }, slots.default?.()) }))
  for (const [name, component] of Object.entries(components)) app.component(name, component)
  app.mount(root)
  t.after(() => app.unmount())
  return root
}

const workspace = (items: Item[] = []): WorkspaceDetail => ({ id: "w1", name: "Personal", importProfile: "default", revision: 1, agentAccess: "allow", agentUsageAccess: "allow", shareSessions: false, items, machines: [] })
const item = (index: number, extra: Partial<Item> = {}): Item => {
  const name = `skill-${String(index).padStart(3, "0")}`
  return { id: `s${index}`, kind: "skill", name, body: `---\nname: ${name}\ndescription: About ${name}\n---\n\nBody`, source: "", version: 1, updatedAt: 1, ...extra }
}

/* Skills matrix */

// The first 40 of 60 skills have no calls, and the later the skill, the more calls it has.
const USAGE = { empty: false, hasRows: true, skills: Array.from({ length: 20 }, (_, index) => ({ name: `skill-0${40 + index}`, calls: index + 1, errors: 0 })) }
function skillsPage(t: TestContext, count: number, itemId?: string) {
  focused.length = 0
  const items = vue.shallowRef(Array.from({ length: count }, (_, index) => item(index)))
  const targets = { enabled: () => true, mixed: () => false, saving: () => false, overridden: () => false, supported: () => true, set() {} }
  const agents = { skillAgents: [{ id: "codex", name: "Codex" }, { id: "claude", name: "Claude" }] }
  const SkillsView = compile("app/components/everyplace/SkillsView.vue", {
    useComputerScope: () => vue.ref(""),
    useLazyFetch: () => ({ data: vue.shallowRef(USAGE), error: vue.ref(null), refresh: async () => {}, status: vue.ref("success") }),
  }, {
    "./AgentMatrix.vue": compile("app/components/everyplace/AgentMatrix.vue", { useAgentTargets: () => targets, useComputerScope: () => vue.ref("") }, {
      "@vueuse/core": { useMediaQuery: () => vue.ref(false) },
      "../../../shared/agents": agents,
      "./AgentMatrixRow.vue": compile("app/components/everyplace/AgentMatrixRow.vue", {}, { "../../../shared/agents": agents }),
    }),
    "./ItemEditor.vue": { setup(_: unknown, { expose }: { expose: (value: object) => void }) { expose({ finishEditing: async () => true }); return () => null } },
    "../../utils/skill-source": skillSourceUtils,
    "../../utils/skill-review": skillReviewUtils,
    "../../utils/design-sheet": designSheetUtils,
    "../../../shared/design-sheet": { DESIGN_SHEET: "design.md" },
    "../../../shared/doctor": doctorShared,
    "../../../shared/skill-fields": skillFields,
  })
  const root = mount(t, () => vue.h(SkillsView, { workspace: workspace(items.value), adding: false, itemId }))
  return {
    root,
    items,
    names: () => root.querySelectorAll("tbody th button").map(node => /skill-\d+/.exec(textOf(node))![0]),
    sidebar: () => all(root, node => node.tag === "nav" && node.props["aria-label"] === "Skills").flatMap(node => tags(node, "button")),
    more: () => button(root, /^Show \d+ more$/),
    async filter(value: string) {
      const select = all(root, node => node.props["aria-label"] === "Filter skills")[0]!
      ;(select.props["onUpdate:modelValue"] as (value: string) => void)(value)
      await vue.nextTick()
    },
  }
}
const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `skill-${String(from + index).padStart(3, "0")}`)

test("the skills matrix starts with 25 rows and keeps the full counts", async (t) => {
  const page = skillsPage(t, 500)
  await vue.nextTick()
  assert.deepEqual(page.names(), ids(0, 25))
  assert.equal(textOf(tags(page.root, "h2")[0]!), "500 skills")
  assert.equal(page.sidebar().length, 501, "the sidebar lists every skill")
  assert.equal(textOf(page.sidebar()[0]!), "All skills500")
  assert.equal(textOf(page.more()!), "Show 475 more")
})

test("a library of 25 skills has no button for more", async (t) => {
  const page = skillsPage(t, 25)
  await vue.nextTick()
  assert.equal(page.names().length, 25)
  assert.ok(!page.more())
})

test("showing more skills reveals all of them and moves the focus to the first new one", async (t) => {
  const page = skillsPage(t, 60)
  await vue.nextTick()
  const first = page.root.querySelectorAll("tbody th button")
  await fire(page.more(), "onClick")
  assert.deepEqual(page.names(), ids(0, 60))
  assert.ok(!page.more())
  // Compared by identity: a failed deepEqual would print the whole tree.
  const rows = page.root.querySelectorAll("tbody th button")
  assert.ok(focused.length === 1 && focused[0] === rows[25], "the first new row has the focus")
  assert.ok(first.every((row, index) => row === rows[index]), "the rows on screen stay")

  // A new skill from another computer does not hide the rows again.
  page.items.value = [...page.items.value, item(60)]
  await vue.nextTick()
  assert.equal(page.names().length, 61)
})

test("skills are filtered and sorted before the first 25 are taken, and a new filter starts over", async (t) => {
  const page = skillsPage(t, 60)
  await vue.nextTick()
  await fire(button(page.root, "Calls · 30d"), "onClick")
  assert.deepEqual(page.names().slice(0, 20), ids(40, 60).reverse())
  assert.equal(page.names().length, 25)

  await fire(page.more(), "onClick")
  assert.equal(page.names().length, 60)
  await page.filter("missing")
  assert.equal(page.names().length, 25)
  assert.equal(textOf(tags(page.root, "h2")[0]!), "40 skills")
  assert.equal(textOf(page.more()!), "Show 15 more")
  await page.filter("all")
  assert.equal(page.names().length, 25)
  assert.equal(textOf(page.more()!), "Show 35 more")
})

test("a skill past the first 25 opens from the sidebar or a link, and the rows shown stay shown after it closes", async (t) => {
  const linked = skillsPage(t, 60, "s50")
  await vue.nextTick()
  assert.equal(linked.names().length, 0, "the open skill takes the place of the matrix")
  assert.match(textOf(linked.sidebar().find(node => String(node.props.class).includes("font-semibold"))!), /skill-050/)

  const page = skillsPage(t, 60)
  await vue.nextTick()
  await fire(page.sidebar().find(node => textOf(node) === "skill-050"), "onClick")
  assert.equal(page.names().length, 0)
  await fire(page.sidebar()[0], "onClick")
  assert.equal(page.names().length, 25)
  await fire(page.more(), "onClick")
  await fire(page.root.querySelectorAll("tbody th button")[50], "onClick")
  assert.equal(page.names().length, 0)
  await fire(page.sidebar()[0], "onClick")
  assert.equal(page.names().length, 60)
})

/* Logos while someone types */

const vueuse = { refDebounced }
const AppLogo = compile("app/components/everyplace/AppLogo.vue", {}, { "~/utils/connection-catalog": connectionCatalogUtils })
const sheetsOf = (root: Node) => new Set(all(root, node => node.props.class === "app-logo")
  .map(node => (node.props.style as Record<string, string> | undefined)?.["--logo-light"]).filter(Boolean))
const logos = (root: Node) => all(root, node => node.props.class === "app-logo")

function pickerPage(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let type: (value: string) => void = () => {}
  let picker: { open: () => void } | undefined
  const AppPicker = compile("app/components/everyplace/AppPicker.vue", {}, {
    "@vueuse/core": vueuse,
    "~/utils/connection-catalog": connectionCatalogUtils,
    "~/utils/app-groups": appGroups,
    "./AppPill.vue": compile("app/components/everyplace/AppPill.vue", {}, { "./AppLogo.vue": AppLogo }),
  })
  const root = mount(t, () => vue.h(AppPicker, { ref: (value: unknown) => { picker = value as typeof picker }, title: "Add connections", apps: catalog }), {
    UiInput: vue.defineComponent({ props: ["modelValue"], emits: ["update:modelValue"], setup: (_, { emit }) => { type = value => emit("update:modelValue", value); return () => null } }),
  })
  return {
    root,
    names: () => all(root, node => String(node.props.class).includes("rounded-full")).map(node => node.props["aria-label"]),
    async open() { picker!.open(); await vue.nextTick() },
    async type(value: string) { type(value); await vue.nextTick() },
    async wait(ms: number) { t.mock.timers.tick(ms); await vue.nextTick() },
  }
}
const found = (search: string) => connectionCatalogUtils.searchCatalog(catalog, search, "All categories").slice(0, 60)
const sheetCount = (apps: connectionCatalogUtils.CatalogApp[]) => new Set(apps.flatMap(app => app.icon === undefined ? [] : [Math.floor(app.icon / connectionCatalogUtils.logosPerSheet)])).size

test("the app picker shows its logos at once when it opens", async (t) => {
  const page = pickerPage(t)
  await page.open()
  assert.equal(page.names().length, 60)
  assert.equal(sheetsOf(page.root).size, 1)
  assert.ok(logos(page.root).every(node => node.props.style), "no logo waits before someone types")
})

test("typing in the app picker lists the apps at once and loads their logos when it stops", async (t) => {
  const page = pickerPage(t)
  await page.open()
  const loaded = new Set(sheetsOf(page.root))
  const everyKey = new Set<string>()
  for (const search of ["c", "ca", "cal", "cale", "calen", "calend"]) {
    await page.type(search)
    assert.deepEqual(page.names(), found(search).map(app => app.name), `“${search}” lists its apps before any timer runs`)
    assert.equal(logos(page.root).length, found(search).filter(app => app.icon !== undefined).length, "a waiting logo keeps its box")
    for (const app of found(search)) if (app.icon !== undefined) everyKey.add(connectionCatalogUtils.logoStyle(app.icon)["--logo-light"])
    for (const sheet of sheetsOf(page.root)) loaded.add(sheet!)
    await page.wait(100)
    for (const sheet of sheetsOf(page.root)) loaded.add(sheet!)
  }
  assert.equal(loaded.size, 1, "no new sheet loads between the keys")
  assert.ok(everyKey.size > 5, `without the wait these keys load ${everyKey.size} sheets`)
  await page.wait(49)
  assert.ok(logos(page.root).some(node => !node.props.style))
  await page.wait(1)
  assert.ok(logos(page.root).every(node => node.props.style))
  assert.equal(sheetsOf(page.root).size, sheetCount(found("calend")))
})

test("a logo on screen stays while someone types, and an empty search shows every logo at once", async (t) => {
  const page = pickerPage(t)
  await page.open()
  const kept = catalog.slice(0, 60).find(app => app.icon !== undefined && found(app.name.toLowerCase()).includes(app))!
  await page.type(kept.name.toLowerCase())
  const pill = () => all(page.root, node => node.props["aria-label"] === kept.name)[0]!
  assert.ok(logos(pill())[0]!.props.style)
  await page.type("zz")
  await page.type("")
  assert.equal(page.names().length, 60)
  assert.ok(logos(page.root).every(node => node.props.style))
})

test("typing in the workspace search ranks the apps at once and loads their logos when it stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let type: (value: string) => void = () => {}
  const box = { setup: (_: unknown, { slots }: { slots: vue.Slots }) => () => vue.h("div", slots.default?.()) }
  const blank = { render: () => null }
  const CommandPalette = compile("app/components/everyplace/CommandPalette.vue", {}, {
    "@vueuse/core": vueuse,
    "./AppLogo.vue": AppLogo,
    "@ui-sdk/vue/command": {
      Command: vue.defineComponent({ emits: ["update:query"], setup: (_, { emit, slots }) => { type = value => emit("update:query", value); return () => vue.h("div", slots.default?.()) } }),
      CommandGroup: box, CommandGroupLabel: blank, CommandInput: blank, CommandList: box,
      CommandItem: vue.defineComponent({ setup: (_, { slots }) => () => vue.h("li", slots.default?.()) }),
      createCommandController: () => ({ focus() {} }),
    },
    "@ui-sdk/vue/dialog": { Dialog: box, DialogBackdrop: blank, DialogContent: box, DialogDescription: blank, DialogTitle: blank },
    "../../../shared/skill-fields": skillFields,
    "../../../shared/command-palette": { rankByLabel, rankEntries },
    "../../utils/connection-catalog": connectionCatalogUtils,
    "../../utils/connection-migration": connectionMigration,
  })
  const root = mount(t, () => vue.h(CommandPalette, { open: true, workspace: workspace(), pages: [{ view: "connections", label: "Connections", icon: "" }], actions: [], rows: [], catalog, catalogStatus: "success" }))
  const apps = (search: string) => rankByLabel(connectionCatalogUtils.searchCatalog(catalog, search, "All categories"), app => app.name, search, 5)
  for (const search of ["n", "no", "notion"]) {
    type(search)
    await vue.nextTick()
    const rows = tags(root, "li").map(textOf)
    for (const app of apps(search)) assert.ok(rows.some(row => row.startsWith(app.name)), `“${search}” lists ${app.name}`)
    assert.equal(sheetsOf(root).size, 0)
    t.mock.timers.tick(100)
    await vue.nextTick()
  }
  t.mock.timers.tick(50)
  await vue.nextTick()
  assert.equal(sheetsOf(root).size, sheetCount(apps("notion")))
  assert.ok(sheetsOf(root).size > 0)
})

/* Menus and dialogs that load on first use */

type Mounted = { defaultOpen?: unknown; takeFocus?: unknown }
function menuParts(loaded: unknown = { render: () => null }) {
  const mounts: Mounted[] = []
  return {
    mounts,
    UiDeferredMenu: compile("app/components/ui/DeferredMenu.vue", {}, { "./DropdownMenu.vue": loaded }),
    LazyUiDropdownMenu: vue.defineComponent({
      props: { items: Array, content: Object, defaultOpen: Boolean, takeFocus: Boolean },
      setup(props, { slots }) {
        mounts.push({ defaultOpen: props.defaultOpen, takeFocus: props.takeFocus })
        return () => [slots.default?.({ trigger: { "data-menu": "" } }), (props.items as { label: string; onSelect: () => void }[][]).flat().map(entry => vue.h("li", { onClick: entry.onSelect }, entry.label))]
      },
    }),
  }
}

for (const [how, event, detail, takeFocus] of [
  ["a click", "onClick", {}, false], ["Enter", "onKeydown", { key: "Enter" }, true],
  ["Space", "onKeydown", { key: " " }, true], ["the down arrow", "onKeydown", { key: "ArrowDown" }, true],
] as const) {
  test(`a deferred menu loads and opens with ${how}`, async (t) => {
    const { mounts, ...components } = menuParts()
    const root = mount(t, () => vue.h(vue.resolveComponent("UiDeferredMenu"), { items: [[{ label: "Edit" }]], content: { align: "end" } }, {
      default: ({ trigger }: { trigger: Record<string, unknown> }) => vue.h("button", trigger, "Options"),
    }), components)
    const trigger = () => button(root, "Options")
    assert.equal(trigger()!.props["aria-haspopup"], "menu")
    assert.equal(trigger()!.props["aria-expanded"], "false")
    await fire(trigger(), "onPointerenter")
    await fire(trigger(), "onFocus")
    assert.equal(await fire(trigger(), "onKeydown", { key: "Tab" }), false, "Tab still moves on")
    assert.deepEqual(mounts, [], "hover and focus only load it")
    assert.equal(await fire(trigger(), event, detail), event === "onKeydown", "a key must not also press the button")
    assert.deepEqual(mounts, [{ defaultOpen: true, takeFocus }])
    assert.equal(tags(root, "button").length, 1, "the menu's own button takes the place of the plain one")
    assert.equal(trigger()!.props["data-menu"], "")
  })
}

test("a menu that cannot load leaves its button in place for another try", async (t) => {
  const { mounts, ...components } = menuParts(new Error("offline"))
  const root = mount(t, () => vue.h(vue.resolveComponent("UiDeferredMenu"), { items: [], content: { align: "end" } }, {
    default: ({ trigger }: { trigger: Record<string, unknown> }) => vue.h("button", trigger, "Options"),
  }), components)
  await fire(button(root, "Options"), "onClick")
  await fire(button(root, "Options"), "onClick")
  assert.deepEqual(mounts, [])
  assert.ok(button(root, "Options"))
})

const connection: Item = { ...item(1), id: "c1", kind: "connection", name: "Linear", body: "https://mcp.linear.app/mcp" }
const other: Item = { ...connection, id: "c2", name: "Linear work", body: "https://mcp.linear.app/work", source: "app-setup:linear" }

test("the options menu of a connection opens on the first click, one menu per address", async (t) => {
  const { mounts, ...components } = menuParts()
  const ConnectionsView = compile("app/components/everyplace/ConnectionsView.vue", { useToast: () => ({ add() {} }) }, {
    "~~/shared/connection-url": { isLandingfolioMcp: () => false },
    "~~/shared/chat": {},
    "~/utils/connection-catalog": connectionCatalogUtils,
    "~/utils/connection-migration": connectionMigration,
  })
  const root = mount(t, () => vue.h(ConnectionsView, { workspace: { ...workspace([connection, other]), inventory: { version: 1, apps: [{ slug: "linear", accounts: [] }] } }, itemId: "c1", catalogStatus: "idle" }), components)
  await vue.nextTick()
  assert.deepEqual(mounts, [])
  await fire(button(root, "Options for Linear"), "onClick")
  assert.equal(mounts.length, 1)
  assert.deepEqual(tags(root, "li").map(textOf), ["Add to Claude", "Edit", "Remove"])
  await fire(button(root, "Options for Linear work"), "onKeydown", { key: "Enter" })
  assert.deepEqual(mounts, [{ defaultOpen: true, takeFocus: false }, { defaultOpen: true, takeFocus: true }])
})

test("searches of the same connection list read each address once", async (t) => {
  let indexed = 0
  const ConnectionsView = compile("app/components/everyplace/ConnectionsView.vue", { useToast: () => ({ add() {} }) }, {
    "~~/shared/connection-url": { isLandingfolioMcp: () => false },
    "~~/shared/chat": {},
    "~/utils/connection-catalog": connectionCatalogUtils,
    "~/utils/connection-migration": {
      ...connectionMigration,
      connectionSearchIndex(rows: Parameters<typeof connectionMigration.connectionSearchIndex>[0]) { indexed++; return connectionMigration.connectionSearchIndex(rows) },
    },
  })
  const list = vue.shallowRef(workspace([connection, { ...other, source: "" }]))
  const request = vue.shallowRef<{ apps: string }>()
  const root = mount(t, () => vue.h(ConnectionsView, { workspace: list.value, catalogStatus: "success", catalog, request: request.value }), menuParts())
  const search = async (apps: string) => {
    request.value = { apps }
    await vue.nextTick()
    return tags(tags(root, "nav")[0]!, "button").slice(1).map(node => textOf(node).trim())
  }
  await vue.nextTick()
  assert.equal(indexed, 0, "a page without a search builds nothing")
  assert.deepEqual(await search("lin"), ["Linear", "Linear work"])
  assert.deepEqual(await search("LINEAR W"), ["Linear work"])
  assert.deepEqual(await search("  "), ["Linear", "Linear work"])
  assert.equal(indexed, 1)
  list.value = workspace([connection, { ...connection, id: "c3", name: "Ζήτα", body: "https://mcp.example.org:8443/mcp" }])
  assert.deepEqual(await search("ζή"), ["Ζήτα"])
  assert.deepEqual(await search(":8443"), ["Ζήτα"])
  assert.equal(indexed, 2, "a new list is read again, once")
})

function libraryPage(t: TestContext, props: Record<string, unknown> = {}, search: Record<string, string> = {}) {
  const { mounts, ...components } = menuParts()
  const picked: (string | undefined)[] = []
  const chats: string[] = []
  let pickers = 0
  const network = { down: false }
  const PluginsView = compile("app/components/everyplace/PluginsView.vue", {
    useRoute: () => ({ path: "/plugins", query: search }),
    useRouter: () => ({ replace() {}, resolve: ({ path, query }: { path: string; query: Record<string, string> }) => ({ href: `${path}?item=${query.item ?? ""}&appId=${query.appId ?? ""}` }) }),
  }, {
    "../../../shared/workspace-routes": workspaceRoutes,
    "../../../shared/skill-fields": skillFields,
    "../../utils/connection-catalog": connectionCatalogUtils,
    "../../utils/connection-migration": connectionMigration,
    "~~/shared/chat": { chats: { ChatGPT: { icon: "" }, Claude: { icon: "" } } },
    get "./AddConnections.vue"() {
      return network.down ? new Error("offline") : { setup(_: unknown, { expose }: { expose: (value: object) => void }) { pickers++; expose({ open: (id?: string) => picked.push(id) }); return () => null } }
    },
    "./ChatSetup.vue": { setup(_: unknown, { expose }: { expose: (value: object) => void }) { expose({ open: (name: string) => chats.push(name) }); return () => null } },
  })
  const inventory = { version: 1, apps: [{ slug: "sentry", accounts: [] }] }
  const root = mount(t, () => vue.h(PluginsView, { workspace: { ...workspace([connection, item(2)]), inventory }, views: ["connections", "skills"], catalogStatus: "idle", ...props }), components)
  return { root, mounts, picked, chats, network, pickers: () => pickers }
}

test("the library loads its app picker on the first press and opens it on the right app", async (t) => {
  const page = libraryPage(t)
  await vue.nextTick()
  assert.equal(page.pickers(), 0)
  await fire(button(page.root, "Add Sentry"), "onClick")
  assert.equal(page.pickers(), 1)
  assert.deepEqual(page.picked, ["sentry"], "it opens once")
  await fire(button(page.root, "Add to Connections"), "onClick")
  await fire(button(page.root, "Add Sentry"), "onClick")
  assert.deepEqual(page.picked, ["sentry", undefined, "sentry"])
  assert.equal(page.pickers(), 1)
})

test("a picker that could not load opens on the next press", async (t) => {
  const page = libraryPage(t)
  await vue.nextTick()
  page.network.down = true
  await fire(button(page.root, "Add Sentry"), "onClick")
  assert.deepEqual([page.pickers(), page.picked], [0, []])
  page.network.down = false
  await fire(button(page.root, "Add Sentry"), "onClick")
  assert.deepEqual([page.pickers(), page.picked], [1, ["sentry"]])
})

test("the library's chat menu opens on first use and starts the chosen chat", async (t) => {
  for (const props of [{}, { workspace: workspace([connection]) }]) {
    const page = libraryPage(t, props)
    await vue.nextTick()
    assert.deepEqual(page.mounts, [])
    await fire(button(page.root, "Use in a chat"), "onKeydown", { key: "ArrowDown" })
    assert.deepEqual(page.mounts, [{ defaultOpen: true, takeFocus: true }])
    await fire(tags(page.root, "li").find(node => textOf(node) === "Claude"), "onClick")
    assert.deepEqual(page.chats, ["Claude"])
  }
})

test("links into the library need neither the picker nor the menu", async (t) => {
  const page = libraryPage(t, {}, { tab: "skills", search: "skill" })
  await vue.nextTick()
  assert.deepEqual(tags(page.root, "h2").map(node => textOf(node).trim()), ["Skills"])
  assert.ok(tags(page.root, "a").some(node => String(node.props.href).endsWith("item=s2&appId=")))
  assert.deepEqual([page.pickers(), page.mounts.length], [0, 0])
})

test("the disconnect dialog loads on the first click and stays for its closing", async (t) => {
  let dialogs = 0
  const requests: string[] = []
  const shown = vue.ref<boolean>()
  const Disconnect = compile("app/components/services/Disconnect.vue", {
    useMounted: () => vue.ref(true),
    $fetch: async (path: string) => { requests.push(path); return { unconfirmed: ["Notes"], failed: [] } },
  }, { "../ui/Modal.vue": { render: () => null }, "~/utils/services": { problemText: String } })
  const root = mount(t, () => vue.h(Disconnect, { service: { id: "sv_1", name: "Notes" } }), {
    LazyUiModal: vue.defineComponent({
      props: { open: Boolean, title: String, description: String, busy: Boolean }, emits: ["update:open"],
      setup(props, { slots }) { dialogs++; vue.watchEffect(() => { shown.value = props.open }); return () => vue.h("dialog", props.open ? [props.title, slots.footer?.()] : []) },
    }),
  })
  const opener = button(root, "Disconnect")!
  await fire(opener, "onPointerenter")
  await fire(opener, "onFocus")
  assert.equal(dialogs, 0)
  await fire(opener, "onClick")
  assert.deepEqual([dialogs, shown.value], [1, true])
  assert.match(textOf(tags(root, "dialog")[0]!), /^Disconnect Notes\?/)

  // The dialog returns the focus to this button, so it has to be the same element.
  assert.ok(tags(root, "button").includes(opener))
  await fire(button(root, "Cancel"), "onClick")
  assert.deepEqual([dialogs, shown.value], [1, false])
  await fire(opener, "onClick")
  assert.deepEqual([dialogs, shown.value], [1, true], "a second opening reuses it")

  await fire(tags(tags(root, "dialog")[0]!, "button").find(node => textOf(node) === "Disconnect"), "onClick")
  assert.deepEqual(requests, ["/api/services/sv_1"])
  assert.equal(shown.value, false)
  assert.match(textOf(root), /Disconnected\. Everyplace has no access left, but Notes did not confirm it/)
})

test("these views name no menu or dialog that would load with the page", () => {
  for (const path of ["everyplace/ConnectionsView.vue", "everyplace/PluginsView.vue", "services/Disconnect.vue", "ui/DeferredMenu.vue"]) {
    const source = read(`app/components/${path}`)
    assert.doesNotMatch(source, /<Ui(Modal|DropdownMenu)\b/, path)
    assert.doesNotMatch(source, /^import (?!type)\w+.*(AddConnections|ConnectionEditor|DropdownMenu|Modal)\.vue/m, path)
  }
})
