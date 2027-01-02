import assert from "node:assert/strict"
import { mock, test, type TestContext } from "node:test"
import * as vue from "vue"
import * as computer from "../app/utils/computer.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import * as quotaWindow from "../app/utils/quota-window.ts"
import * as doctor from "../shared/doctor.ts"
import * as itemRules from "../shared/item-rules.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as teleproxy from "../shared/teleproxy-quota.ts"
import type { Item } from "../shared/workspace.ts"
import { component, render } from "./vue-sfc.ts"
import { load } from "./vue-setup.ts"

const item = (fields: Partial<Item>): Item => ({ id: "it_1", kind: "instruction", name: "AGENTS.md", body: "", source: "", version: 1, updatedAt: 0, ...fields })
const workspace = (fields: object = {}) => ({ id: "ws", name: "Personal", primaryMachineId: "m1", revision: 1, machines: [], items: [], ...fields })
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await vue.nextTick() }

/** Mounts what `view` renders, without a page. */
function mount(t: TestContext, view: () => vue.VNode, classes = new Map<string, string>()) {
  const node = () => ({})
  const app = vue.createRenderer({
    createComment: node, createElement: tag => ({ tag }), createText: node, insert() {}, remove() {}, patchProp(el, key, _old, value) {
      if (key === "class" && "tag" in el) classes.set(String(el.tag), value)
    }, setElementText() {}, setText() {},
    parentNode: () => null, nextSibling: () => null,
  }).createApp({ render: view })
  app.config.warnHandler = () => {}
  app.component("ClientOnly", vue.defineComponent({ setup: (_, { slots }) => () => slots.default?.() }))
  app.mount({})
  t.after(() => app.unmount())
}

test("an open plugin asks for its usage once, and again only for another name, kind or profile", async (t) => {
  const requests: string[] = []
  const { default: PluginTargets } = await load<{ default: vue.ComponentOptions }>("components/everyplace/PluginTargets.vue", {
    useEveryplaceSession: () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
    useAgentTargets: () => ({}),
    // Nuxt fetches again when the URL changes, or the query is a new object.
    useLazyFetch: (url: () => string, { query }: { query: vue.Ref<{ kind: string, name: string[] }> }) => {
      vue.watch([url, query], ([path, { kind, name }]) => requests.push(`${path} ${kind} ${name.join()}`), { immediate: true })
      return { data: vue.shallowRef(), error: vue.ref(), status: vue.ref("success") }
    },
  }, false)
  const items = vue.shallowRef([item({ kind: "skill", name: "review" })])
  const profile = vue.shallowRef(workspace())
  let renders = 0
  const page = { ...PluginTargets, render: () => (renders++, null) }
  mount(t, () => vue.h(page, { items: items.value.slice(), workspace: profile.value }))
  const first = "/api/workspaces/ws/usage skill review"
  assert.deepEqual(requests, [first])

  for (const on of [false, true, false, true]) {
    items.value = [{ ...items.value[0]!, targetDefaults: { codex: on } }]
    await vue.nextTick()
  }
  profile.value = workspace({ revision: 2, machines: [{ id: "m1" }] })
  await vue.nextTick()
  assert.ok(renders >= 6, "each change reached the component")
  assert.deepEqual(requests, [first])

  for (const [change, request] of [
    [() => { items.value = [item({ kind: "skill", name: "deploy" })] }, "/api/workspaces/ws/usage skill deploy"],
    [() => { items.value = [item({ kind: "connection", name: "deploy" })] }, "/api/workspaces/ws/usage mcp deploy"],
    [() => { items.value = ["deploy", "linear"].map(name => item({ kind: "connection", name })) }, "/api/workspaces/ws/usage mcp deploy,linear"],
    [() => { items.value = ["deploy", "sentry"].map(name => item({ kind: "connection", name })) }, "/api/workspaces/ws/usage mcp deploy,sentry"],
    [() => { profile.value = workspace({ id: "other" }) }, "/api/workspaces/other/usage mcp deploy,sentry"],
  ] as const) {
    requests.length = 0
    change()
    await vue.nextTick()
    assert.deepEqual(requests, [request])
  }
})

test("the editor keeps its place while a body loads, and waits for the visual editor before showing controls", async (t) => {
  const globals = {
    window: {},
    shallowRef: vue.shallowRef, onBeforeUnmount: vue.onBeforeUnmount,
    useToast: () => ({ add() {} }), useRouter: () => ({ beforeEach: () => () => {} }),
  }
  const modules = {
    "vite-hub/ui": {
      DocumentEditor: vue.defineComponent({
        inheritAttrs: false,
        setup: (_, { attrs, slots }) => () => vue.h("div", { class: attrs.class }, slots.body?.() ?? slots.default?.()),
      }),
    },
    "@vueuse/core": { useEventListener() {}, formatTimeAgo: () => "" },
    "../../../shared/item-rules": itemRules, "../../../shared/skill-fields": skillFields,
  }
  const ItemEditor = component("ItemEditor.vue", globals, modules) as vue.Component
  const editor = async (value: Item, props: object = {}) => {
    const html = await render({ render: () => vue.h(ItemEditor, { item: value, workspace: workspace({ items: [value] }), ...props }) })
    const classes = (tag: string) => new RegExp(`<${tag} class="([^"]*)"`).exec(html)![1]!.split(" ")
    return {
      hidden: [classes("footer"), classes("details")].map(list => list.includes("invisible")),
      tall: html.includes("min-h-dvh"), short: html.includes("min-h-80"),
    }
  }
  for (const kind of ["instruction", "script"] as const) {
    const hidden = [kind === "instruction", kind === "instruction"]
    const deferred = (bodyLength: number) => item({ kind, bodyDeferred: true, bodyLength })
    assert.deepEqual(await editor(deferred(3001), { loading: true }), { hidden: [true, true], tall: true, short: false })
    assert.deepEqual(await editor(deferred(3000), { loading: true }), { hidden: [true, true], tall: false, short: true })
    assert.deepEqual(await editor(item({ kind, body: "x".repeat(3001) })), { hidden, tall: true, short: false }, "the height holds once the body is in")
    assert.deepEqual(await editor(item({ kind, body: "x".repeat(2999) + "😀" })), { hidden, tall: false, short: true }, "3,000 Unicode code points still fit after loading")
    assert.deepEqual(await editor(item({ kind, body: "short" })), { hidden, tall: false, short: true })
    assert.deepEqual((await editor(deferred(3001), { error: "Offline" })).hidden, [false, false], "a failed load still offers the footer")
  }
  const ready = vue.ref(false)
  const chunk = Promise.withResolvers<vue.Component>()
  const block = component("BlockEditor.vue", {
    defineAsyncComponent: () => vue.defineAsyncComponent(() => chunk.promise),
  }, {}, true, false, false)
  const client = component("ItemEditor.vue", globals, { ...modules, "./BlockEditor.vue": block }, true, false, false) as vue.Component
  const classes = new Map<string, string>()
  const value = vue.ref(item({ bodyDeferred: true }))
  const hidden = () => ["footer", "details"].map(tag => classes.get(tag)!.includes("invisible"))
  mount(t, () => vue.h(client, { item: value.value, workspace: workspace() }), classes)
  value.value = item({ body: "line\n".repeat(80) })
  await settle()
  assert.deepEqual(hidden(), [true, true])
  chunk.resolve(vue.defineComponent({ setup: (_, { slots }) => () => ready.value ? vue.h("div", slots.default?.()) : null }))
  await settle()
  assert.deepEqual(hidden(), [true, true])
  ready.value = true
  await settle()
  assert.deepEqual(hidden(), [false, false])
})

test("Home hydrates with the server quota before applying a reset that occurred in transit", async (t) => {
  const reset = Date.now()
  const account = { provider: "claude", state: "ready", checkedAt: reset - 1000, week: { left: 63, renews: reset }, models: [] }
  const { default: Home } = await load<{ default: vue.ComponentOptions }>("components/everyplace/HomeView.vue", {
    useNuxtApp: () => ({ isHydrating: true }),
    useState: () => vue.ref(new Date(reset - 1)),
    useClock: () => vue.ref(new Date(reset + 1)),
    useRuntimeConfig: () => ({ public: {} }), useComputerScope: () => vue.ref(""),
    useComputerSessions: () => ({ sessions: vue.ref([]), links: vue.ref(new Map()) }),
    useLazyFetch: () => ({ data: vue.ref({ report: { machineId: "m1", accounts: [account] } }) }),
  }, false)
  const messages: string[] = []
  Home.render = function () {
    const state = (vue.getCurrentInstance() as unknown as { setupState: { quotaRows: { message: string }[] } }).setupState
    messages.push(state.quotaRows[0]!.message)
    return vue.h("div")
  }
  mount(t, () => vue.h(Home, { workspace: workspace(), views: ["home", "teleproxy"] }))
  await vue.nextTick()
  assert.deepEqual(messages, ["63% left", "Updating"])
})

test("the server sends Home with its quotas, and without them when they can't be read", async () => {
  const report = { machineId: "m1", accounts: [{ id: "a", provider: "claude", name: "Work", state: "ready", checkedAt: Date.now(), week: { left: 63, renews: null }, models: [] }] }
  const home = async (reply: object | undefined) => {
    const Home = component("HomeView.vue", {
      useState: (_: string, init: () => Date) => vue.ref(init()),
      useRuntimeConfig: () => ({ public: {} }), useClock: () => vue.ref(new Date()), useComputerScope: () => vue.ref(""),
      useComputerSessions: () => ({ sessions: vue.ref([]), links: vue.ref(new Map()) }), injectHead: () => ({}), prioritizeText() {},
      defineAsyncComponent: vue.defineAsyncComponent,
      // Nuxt's server skips a request with `server: false`, and keeps a failed one as an error.
      useLazyFetch: (_: unknown, options: { server?: boolean }) => {
        const data = options.server === false ? undefined : reply
        return { data: vue.ref(data), error: vue.ref(data ? undefined : new Error("503")), status: vue.ref(data ? "success" : "error"), refresh: async () => {} }
      },
    }, {
      "@vueuse/core": { formatTimeAgo: () => "", useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => ({ pause() {}, resume: () => assert.fail("started a timer on the server") }) },
      "../../../shared/doctor": doctor, "../../../shared/teleproxy-quota": teleproxy,
      "../../utils/computer": computer, "../../utils/computer-sessions": computerSessions, "../../utils/quota-window": quotaWindow,
    }, true, true) as vue.Component
    const interval = mock.method(globalThis, "setInterval", () => 0)
    try {
      const html = await render({ render: () => vue.h(Home, { workspace: workspace({ machines: [{ id: "m1", name: "Studio", revision: 1, lastSeen: Date.now(), exclusions: [], overrides: [] }] }), views: ["home", "computers", "teleproxy"] }) })
      assert.equal(interval.mock.callCount(), 0)
      return html
    } finally {
      interval.mock.restore()
    }
  }
  const html = await home({ report })
  assert.match(html, /Weekly quota/)
  assert.match(html, /63% left/)
  const failed = await home(undefined)
  assert.doesNotMatch(failed, /Weekly quota/)
  assert.match(failed, /Getting started/, "the rest of Home is there")
})

/** Workspace in a browser, with one deferred item, as Nuxt hydrates it or as a later navigation mounts it. */
async function openWorkspace(t: TestContext, isHydrating: boolean) {
  const resolved: (() => void)[] = []
  const requests: PromiseWithResolvers<Item>[] = []
  const detail = vue.shallowRef(workspace({ items: [item({ bodyDeferred: true, bodyLength: 9 })], modelRules: [], inventory: { version: 1, apps: [] } }))
  const { default: Workspace } = await load<{ default: vue.ComponentOptions }>("components/Workspace.vue", {
    nextTick: vue.nextTick, onBeforeUnmount: vue.onBeforeUnmount, onScopeDispose: vue.onScopeDispose,
    useNuxtApp: () => ({ isHydrating, hooks: { hookOnce: (name: string, run: () => void) => { assert.equal(name, "app:suspense:resolve"); resolved.push(run) } } }),
    useRoute: () => ({ path: "/instructions", query: {} }),
    useRouter: () => ({ replace() {}, resolve: () => ({ href: "/" }) }),
    useRequestFetch: () => async () => null,
    useColorMode: () => ({ value: "light", preference: "system" }),
    useEveryplaceSession: () => ({ data: vue.ref(null) }),
    useCookie: (_: string, options?: { default?: () => unknown }) => vue.ref(options?.default?.() ?? null),
    useState: () => vue.ref(false),
    useToast: () => ({ add() {} }),
    useNuxtData: () => ({ data: vue.ref(null) }),
    useAsyncData: async (key: string) => ({
      data: key.startsWith("everyplace-workspaces-") ? vue.shallowRef({ workspaces: [{ id: "ws", name: "Personal", logo: null, personal: true }], organizations: [], invitations: [] }) : detail,
      refresh: async () => {}, error: vue.ref(null), status: vue.ref("success"),
    }),
    provideComputerScope: () => vue.ref(null),
    $fetch: () => { const request = Promise.withResolvers<Item>(); requests.push(request); return request.promise },
  }, false)
  const state = Promise.withResolvers<{ hydrateItem: (id: string) => Promise<Item | null> }>()
  const user = { id: "u", name: "Ada", email: "ada@example.test", image: null, emailVerified: true, views: ["home", "instructions"] }
  const page = { ...Workspace, render: () => null, setup: async (props: never, context: never) => { const values = await Workspace.setup!(props, context); state.resolve(values as never); return values } }
  mount(t, () => vue.h(vue.Suspense, null, { default: () => vue.h(page, { user, providers: null }) }))
  const { hydrateItem } = await state.promise
  return { hydrateItem, requests, resolved, body: () => (detail.value.items as Item[])[0]!.body }
}

test("a body that arrives before the page is hydrated waits for it, and its request doesn't", async (t) => {
  const { hydrateItem, requests, resolved, body } = await openWorkspace(t, true)
  const opened = hydrateItem("it_1")
  assert.equal(requests.length, 1, "asked for at once")
  requests[0]!.resolve(item({ body: "# Rules" }))
  await settle()
  assert.equal(body(), "", "the page still matches the server's")
  assert.equal(resolved.length, 1)
  resolved[0]!()
  assert.equal((await opened)?.body, "# Rules")
  assert.equal(body(), "# Rules")
})

test("a body that fails before the page is hydrated still reports its error", async (t) => {
  const { hydrateItem, requests, resolved } = await openWorkspace(t, true)
  const opened = hydrateItem("it_1")
  requests[0]!.reject(new Error("Offline"))
  await settle()
  resolved[0]!()
  await assert.rejects(opened, /Offline/)
})

test("a body opened after hydration is applied as soon as it arrives", async (t) => {
  const { hydrateItem, requests, resolved, body } = await openWorkspace(t, false)
  const opened = hydrateItem("it_1")
  requests[0]!.resolve(item({ body: "# Rules" }))
  await opened
  assert.equal(body(), "# Rules")
  assert.equal(resolved.length, 0, "nothing to wait for")
})
