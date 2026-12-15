import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as palette from "../shared/command-palette.ts"
import * as catalog from "../app/utils/connection-catalog.ts"
import * as usageView from "../shared/usage-view.ts"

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

test("Usage range shortcuts use Control, not the macOS screenshot chords; metric shortcuts are local", async t => {
  let onWindowKey
  const view = mount(t, "everyplace/UsageView.vue", { workspace: { id: "work", machines: [] } }, {
    useEveryplaceSession: () => ({ data: vue.ref({ user: { views: [] } }) }),
    useComputerScope: () => vue.ref(""),
    useClock: () => vue.ref(new Date()),
    $fetch: async () => ({ rows: [{}] }),
    document: { querySelector: () => null },
    HTMLElement: class {},
  }, {
    "@vueuse/core": { useEventListener: (_event, handler) => { onWindowKey = handler }, useLocalStorage: (_name, value) => vue.ref(value) },
    "../../../shared/usage-view": usageView,
  })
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
  assert.equal(view.metric, "cost")
  assert.equal(unrelated.defaultPrevented, false)
  const unavailable = key({ key: "l" })
  view.selectMetricShortcut(unavailable)
  assert.equal(unavailable.defaultPrevented, false)
  const focused = key({ key: "t" })
  view.selectMetricShortcut(focused)
  assert.equal(view.metric, "tokens")
  assert.equal(focused.defaultPrevented, true)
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
  assert.deepEqual(messages, ["Profile updated"])
})

function mountSearch(t, calls, pages, catalogStatus) {
  return mount(t, "everyplace/CommandPalette.vue", {
    open: true, workspace: { items: [], machines: [] }, rows: [], actions: [],
    pages, catalogStatus,
    onLoadCatalog: () => calls.push("load"),
  }, {}, {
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
    "@ui-sdk/vue/command": { createCommandController: () => ({ focus: () => calls.push("focus") }) },
    "../../../shared/command-palette": palette,
    "../../utils/connection-catalog": catalog,
  })
  view.query = "demo"
  await vue.nextTick()
  assert.deepEqual(view.groups, [])
  assert.deepEqual(calls, [])
})
