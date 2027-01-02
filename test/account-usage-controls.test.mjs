import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { refDebounced } from "@vueuse/core"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as palette from "../shared/command-palette.ts"
import * as catalog from "../app/utils/connection-catalog.ts"
import * as usageView from "../shared/usage-view.ts"
import * as usageCost from "../shared/usage-cost.ts"
import * as computer from "../app/utils/computer.ts"

const renderer = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} })

function mount(t, filename, props, globals, modules = {}) {
  const source = readFileSync(new URL(`../app/components/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename })
  const { code } = transformSync(`import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch } from "vue";\n${script.content}`, { loader: "ts", format: "cjs" })
  const module = { exports: {} }
  const load = name => name === "vue" ? vue : modules[name] ?? {}
  new Function("require", "module", ...Object.keys(globals), code)(load, module, ...Object.values(globals))
  const app = renderer.createApp({ ...module.exports.default, render: () => null }, props)
  const { setupState } = app.mount({}).$
  t.after(() => app.unmount())
  return setupState
}

function key(options) {
  return { ...options, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
}

function mountUsage(t, props, { scope = vue.ref(""), rows = [{}], onKey = () => {} } = {}) {
  return mount(t, "everyplace/UsageView.vue", props, {
    useEveryplaceSession: () => ({ data: vue.ref({ user: { views: [] } }) }),
    useComputerScope: () => scope,
    useComputerColor: () => () => "",
    useComputerJobs: () => ({ reports: vue.ref([]) }),
    useClock: () => vue.ref(new Date()),
    $fetch: async () => ({ rows }),
    document: { querySelector: () => null },
    HTMLElement: class {},
  }, {
    "@vueuse/core": { useEventListener: (_event, handler) => onKey(handler), useLocalStorage: (_name, value) => vue.ref(value) },
    "../../../shared/usage-view": usageView,
    "../../../shared/usage-cost": usageCost,
    "../../utils/computer": computer,
  })
}

test("Usage range shortcuts use Control, not the macOS screenshot chords", async t => {
  let onWindowKey
  const view = mountUsage(t, { workspace: { id: "work", machines: [] } }, { onKey: handler => { onWindowKey = handler } })
  await vue.nextTick()

  for (const code of ["Digit3", "Digit4"]) {
    const screenshot = key({ code, metaKey: true, shiftKey: true })
    onWindowKey(screenshot)
    assert.equal(screenshot.defaultPrevented, false)
  }
  for (const [code, days] of [["Digit2", 7], ["Digit3", 30], ["Digit4", 90]]) {
    const range = key({ code, ctrlKey: true, shiftKey: true })
    onWindowKey(range)
    assert.equal(range.defaultPrevented, true)
    assert.equal(view.range, days)
  }

  const unrelated = key({ key: "t" })
  onWindowKey(unrelated)
  assert.equal(unrelated.defaultPrevented, false)
})

test("Usage only grays out the computers the chart combines", async t => {
  const machines = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, name: `Computer ${i}`, icon: null }))
  const day = new Date().toISOString().slice(0, 10)
  const rows = machines.map(({ id }, i) => ({
    machineId: id, day, kind: "model", name: "claude-opus-5-6", server: "", source: "claude", calls: 1, errors: 0, timed: 0, durationMs: 0,
    tokens: { input: 7 - i, output: 0, cacheRead: 0, cacheWrite: 0 },
  }))
  const scope = vue.ref("")
  const view = mountUsage(t, { workspace: { id: "work", machines } }, { scope, rows })
  await new Promise(setImmediate)
  view.group = "computer"

  assert.deepEqual(view.parts.map(part => part.label), ["Computer 0", "Computer 1", "Computer 2", "Computer 3", "Computer 4", "2 more"])
  const gray = view.parts.at(-1).color
  assert.deepEqual(view.listed.filter(row => row.color === gray).map(row => row.key), ["c5", "c6"])

  scope.value = "c5"
  assert.deepEqual(view.parts.map(part => part.label), ["Computer 5"])
  assert.notEqual(view.parts[0].color, gray)
})

test("saving a profile updates the signed-in user without refetching the session", async t => {
  const user = { id: "self", name: "Before", image: "photo", email: "user@example.com", views: ["teleproxy"] }
  const providers = { github: true }
  const data = vue.shallowRef({ user, providers })
  const messages = []
  const requests = []
  let refreshes = 0
  const view = mount(t, "account/Profile.vue", { user }, {
    useEveryplaceSession: () => ({ data, refresh: async () => { refreshes++; data.value = undefined } }),
    useAuthClient: () => ({ updateUser: async fields => { requests.push(fields); return { data: { status: true } } } }),
    useToast: () => ({ add: message => messages.push(message.title) }),
    useImageUpload: () => ({ busy: vue.ref(false), error: vue.ref("") }),
  })
  view.name = "  After  "
  view.image = null
  await view.save()
  assert.equal(refreshes, 0)
  assert.deepEqual(requests, [{ name: "After", image: null }])
  assert.deepEqual(data.value, { user: { ...user, name: "After", image: null }, providers })
  assert.equal(view.name, "After")
  assert.deepEqual(messages, ["Account updated"])
})

function mountSearch(t, calls, pages, catalogStatus) {
  return mount(t, "everyplace/CommandPalette.vue", {
    open: true, workspace: { items: [], machines: [] }, rows: [], actions: [],
    pages, catalogStatus,
    onLoadCatalog: () => calls.push("load"),
  }, {}, {
    "@vueuse/core": { refDebounced },
    "@ui-sdk/vue/command": { createCommandController: () => ({ focus: () => calls.push("focus") }) },
    "../../../shared/command-palette": palette,
    "../../utils/connection-catalog": catalog,
  })
}

test("workspace search skips the catalog when Connections is hidden", async t => {
  const calls = []
  const view = mountSearch(t, calls, [{ view: "home", label: "Home" }], "idle")
  view.query = "connect"
  await vue.nextTick()
  assert.deepEqual(view.groups, [])
  assert.deepEqual(calls, [])
})

test("an unavailable catalog keeps workspace matches and retries without clearing the query", async t => {
  const calls = []
  const view = mountSearch(t, calls, [{ view: "connections", label: "Connections" }], "error")
  view.query = "connect"
  await vue.nextTick()
  assert.deepEqual(view.groups.flatMap(group => group.entries.map(entry => entry.label)), ["Connections"])
  view.retryCatalog()
  assert.deepEqual(calls, ["focus", "load"])
  assert.equal(view.query, "connect")
})

test("closed workspace search skips building groups and loading the catalog", async t => {
  const calls = []
  const view = mount(t, "everyplace/CommandPalette.vue", {
    open: false,
    workspace: { items: [{ id: "s1", kind: "skill", name: "demo", body: "---\ndescription: Demo\n---" }], machines: [] },
    rows: [],
    actions: [],
    pages: [{ view: "connections", label: "Connections" }],
    catalogStatus: "idle",
    onLoadCatalog: () => calls.push("load"),
  }, {}, {
    "@vueuse/core": { refDebounced },
    "@ui-sdk/vue/command": { createCommandController: () => ({ focus: () => calls.push("focus") }) },
    "../../../shared/command-palette": palette,
    "../../utils/connection-catalog": catalog,
  })
  view.query = "demo"
  await vue.nextTick()
  assert.deepEqual(view.groups, [])
  assert.deepEqual(calls, [])
})
