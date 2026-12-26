import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as workspaceShared from "../shared/workspace.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import * as actionPrompt from "../app/utils/action-prompt.ts"
import * as releases from "../app/utils/releases.ts"
import * as workspaceNav from "../app/utils/workspace-navigation.ts"
import * as connectionCatalog from "../app/utils/connection-catalog.ts"
import * as connectionMigration from "../app/utils/connection-migration.ts"
import * as doctor from "../shared/doctor.ts"
import * as computer from "../app/utils/computer.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import * as quotaWindow from "../app/utils/quota-window.ts"
import * as teleproxyShared from "../shared/teleproxy.ts"

const readApp = (rel: string) => readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")

function makeRenderer() {
  return vue.createRenderer<{ tag: string; props: Record<string, unknown>; children: unknown[]; parent: unknown; focus: () => void; scrollTo: () => void }, { tag: string; props: Record<string, unknown>; children: unknown[]; parent: unknown; focus: () => void; scrollTo: () => void }>({
    createElement: (tag: string) => ({ tag, props: {}, children: [], parent: null, focus() {}, scrollTo() {} }),
    createText: () => ({ tag: "#text", props: {}, children: [], parent: null, focus() {}, scrollTo() {} }),
    createComment: () => ({ tag: "#comment", props: {}, children: [], parent: null, focus() {}, scrollTo() {} }),
    setText() {},
    setElementText() {},
    patchProp(el, key, _prev, next) { el.props[key] = next },
    insert(child, parent) {
      child.parent = parent
      parent.children.push(child)
    },
    remove(child) {
      const parent = child.parent
      if (parent && typeof parent === "object" && "children" in parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(child)
        if (idx >= 0) parent.children.splice(idx, 1)
      }
    },
    parentNode: node => {
      const p = node.parent
      return p && typeof p === "object" && "tag" in p ? Reflect.get(node, "parent") : null
    },
    nextSibling: () => null,
  })
}

test("Workspace, HomeView, ItemEditor, InlineEdit, and Settings keep heavy modules off initial chunks", () => {
  const workspaceSource = readApp("components/Workspace.vue")
  assert.equal(/^\s*import\s+HomeView\s+from\b/m.test(workspaceSource), false, "Workspace.vue must not statically import HomeView")
  assert.equal(/^\s*import\s+WorkflowsView\s+from\b/m.test(workspaceSource), false, "Workspace.vue must not statically import WorkflowsView")
  assert.ok(workspaceSource.includes('defineAsyncComponent(() => import("./everyplace/HomeView.vue"))'))
  assert.ok(workspaceSource.includes('defineAsyncComponent(() => import("./everyplace/WorkflowsView.vue"))'))

  const homeSource = readApp("components/everyplace/HomeView.vue")
  assert.equal(/^\s*import\s+QuotaForecast\s+from\b/m.test(homeSource), false, "HomeView.vue must not statically import QuotaForecast")
  assert.equal(/^\s*import\s+HomeCards\s+from\b/m.test(homeSource), false, "HomeView.vue must not statically import HomeCards")
  assert.ok(homeSource.includes('defineAsyncComponent(() => import("./QuotaForecast.vue"))'))
  assert.ok(homeSource.includes('defineAsyncComponent(() => import("./HomeCards.vue"))'))

  const itemEditorSource = readApp("components/everyplace/ItemEditor.vue")
  assert.equal(/^\s*import\s+[^;\n]*skill-fields-write/m.test(itemEditorSource), false, "ItemEditor.vue must not statically import skill-fields-write")
  assert.ok(itemEditorSource.includes('import("../../../shared/skill-fields-write")'))
  assert.ok(itemEditorSource.includes("skillFields"))

  const inlineEditSource = readApp("components/ui/InlineEdit.vue")
  assert.equal(/^\s*import\s+[^;\n]*vite-hub\/ui\/motion\/core/m.test(inlineEditSource), false, "InlineEdit.vue must not statically import motion/core")
  assert.ok(inlineEditSource.includes('import("vite-hub/ui/motion/core")'))

  const settingsSource = readApp("components/account/Settings.vue")
  assert.equal(/from\s+["']vite-hub\/ui["']/.test(settingsSource), false, "Settings.vue must not import from the vite-hub/ui barrel")
  assert.ok(settingsSource.includes("<UiInlineEdit"))
})

test("Workspace.vue gates /executor-catalog.json fetch to connections/plugins views and CommandPalette load-catalog", async (t) => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  const origHtmlEl = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement")
  Object.defineProperty(globalThis, "document", {
    value: { activeElement: null, body: {}, querySelector: () => null, getElementById: () => null },
    configurable: true,
  })
  Object.defineProperty(globalThis, "HTMLElement", { value: class {}, configurable: true })
  t.after(() => {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc)
    else Reflect.deleteProperty(globalThis, "document")
    if (origHtmlEl) Object.defineProperty(globalThis, "HTMLElement", origHtmlEl)
    else Reflect.deleteProperty(globalThis, "HTMLElement")
  })

  const source = readApp("components/Workspace.vue")
  const descriptor = parse(source, { filename: "Workspace.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "Workspace.vue", inlineTemplate: true })
  const prelude = `import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })

  const route = vue.reactive<{ path: string; query: Record<string, string | undefined> }>({ path: "/dashboard", query: {} })
  let catalogLoads = 0
  const catalogStatus = vue.ref<"idle" | "pending" | "success" | "error">("idle")
  const catalogData = vue.shallowRef<unknown[] | undefined>(undefined)
  let keydownHandler: ((event: Record<string, unknown>) => void) | undefined
  let paletteEmit: ((event: string) => void) | undefined
  const stubComponent = { render: () => null }
  const commandPaletteStub = {
    props: ["open", "workspace", "pages", "actions", "rows", "catalog", "catalogStatus"],
    emits: ["update:open", "select", "loadCatalog", "restoreFocus"],
    setup(_props: Record<string, unknown>, ctx: { emit: (e: string) => void }) {
      paletteEmit = ctx.emit
      return () => null
    },
  }

  const workspaceDetail = {
    id: "ws-1",
    name: "Personal",
    logo: null,
    personal: true,
    revision: 1,
    primaryMachineId: null,
    agentAccess: "off",
    shareSessions: false,
    machines: [],
    items: [
      { id: "c1", kind: "connection", name: "Linear", body: "https://mcp.linear.app/sse", source: "", version: 1, updatedAt: 0 },
    ],
    inventory: { version: 1, apps: [{ slug: "linear", accounts: ["saved"] }] },
    modelRules: [],
  }

  const modules: Record<string, unknown> = {
    vue,
    "../../shared/workspace": workspaceShared,
    "../../shared/workspace-routes": workspaceRoutes,
    "../utils/action-prompt": actionPrompt,
    "../utils/releases": releases,
    "../utils/workspace-navigation": workspaceNav,
    "../utils/connection-catalog": connectionCatalog,
    "../utils/connection-migration": connectionMigration,
    "vite-hub/ui/motion/core": {
      installMotion: () => () => {},
      panelEffect: {},
    },
    "vite-hub/ui/primitive-rail": {
      PrimitiveRail: { render() { return null } },
      PrimitiveRailGroup: stubComponent,
      PrimitiveRailItem: stubComponent,
    },
    "@vueuse/core": {
      useDocumentVisibility: () => vue.ref("visible"),
      useEventListener(event: string, fn: (e: Record<string, unknown>) => void) {
        if (event === "keydown") keydownHandler = fn
      },
      useIntervalFn() {},
      useMediaQuery: () => vue.ref(true),
    },
    "./everyplace/workspace.css": {},
    "./everyplace/CommandPalette.vue": commandPaletteStub,
  }
  const load = (name: string) => modules[name] ?? (name.endsWith(".vue") ? stubComponent : {})

  const globals: Record<string, unknown> = {
    useRequestFetch: () => async () => null,
    useColorMode: () => vue.reactive({ value: "light", preference: "system" }),
    useRoute: () => route,
    useRouter: () => ({
      resolve: (loc: { path?: string }) => ({ href: loc.path ?? "/" }),
      replace: async () => {},
      push: async () => {},
    }),
    useCookie: (_name: string, opts?: { default?: () => unknown }) => vue.ref(opts?.default ? opts.default() : null),
    useState: () => vue.ref(false),
    useNuxtData: () => ({ data: vue.ref(null) }),
    useAsyncData: (key: string) => {
      if (key.startsWith("everyplace-workspaces-")) {
        return Promise.resolve({
          data: vue.ref({ workspaces: [{ id: "ws-1", name: "Personal", logo: null, personal: true }], organizations: [], invitations: [] }),
          refresh: async () => {},
          error: vue.ref(null),
        })
      }
      return Promise.resolve({
        data: vue.shallowRef(workspaceDetail),
        refresh: async () => {},
        error: vue.ref(null),
      })
    },
    useFetch: (url: string) => {
      if (url === "/executor-catalog.json") {
        return {
          data: catalogData,
          status: catalogStatus,
          execute: async () => {
            catalogLoads++
            catalogStatus.value = "success"
            catalogData.value = []
          },
        }
      }
      return { data: vue.ref(null), status: vue.ref("idle"), execute: async () => {} }
    },
    provideComputerScope: () => vue.ref(null),
    navigateTo: () => {},
    reloadNuxtApp: () => {},
  }

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const WorkspaceComp = mod.exports.default!

  const renderer = makeRenderer()
  const Wrapper = vue.defineComponent({
    setup() {
      const user = {
        id: "u1", name: "Maxi", email: "m@example.test", image: null, emailVerified: true,
        views: ["home", "skills", "connections", "plugins", "computers", "teleproxy", "usage", "doctor", "workflows", "instructions", "scripts", "models", "tasks", "webhooks", "history", "guide", "feedback", "add-skill"],
      }
      return () => vue.h(vue.Suspense, null, { default: () => vue.h(WorkspaceComp, { user, providers: null }) })
    },
  })
  const app = renderer.createApp(Wrapper)
  app.config.warnHandler = () => {}
  for (const name of ["UiDropdownMenu", "UiIcon", "UiAvatar", "UiButton", "UiTooltip", "UiModal", "ClientOnly"]) {
    app.component(name, stubComponent)
  }
  app.mount({ tag: "root", props: {}, children: [], parent: null, focus() {}, scrollTo() {} })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Even with inventory.length > 0 and connections.length > 0, non-connection views must NOT fetch catalog.
  assert.equal(catalogLoads, 0, "/dashboard must not eagerly fetch /executor-catalog.json")
  for (const path of ["/skills", "/computers", "/teleproxy", "/usage", "/doctor"]) {
    route.path = path
    await vue.nextTick()
    assert.equal(catalogLoads, 0, `${path} must not eagerly fetch /executor-catalog.json`)
  }

  // Switching to /connections loads catalog immediately.
  route.path = "/connections"
  await vue.nextTick()
  assert.equal(catalogLoads, 1, "/connections should fetch /executor-catalog.json")

  // Reset to idle on /dashboard, then verify /plugins loads catalog too.
  route.path = "/dashboard"
  await vue.nextTick()
  catalogStatus.value = "idle"
  catalogData.value = undefined
  route.path = "/plugins"
  await vue.nextTick()
  assert.equal(catalogLoads, 2, "/plugins should fetch /executor-catalog.json")

  // Reset to idle on /dashboard, open CommandPalette (Cmd/Ctrl+K) and emit loadCatalog -> triggers loadCatalog().
  route.path = "/dashboard"
  await vue.nextTick()
  catalogStatus.value = "idle"
  catalogData.value = undefined
  assert.equal(catalogLoads, 2)
  assert.equal(paletteEmit, undefined, "CommandPalette is not mounted until opened")
  keydownHandler?.({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.ok(paletteEmit, "CommandPalette mounts when search opens")
  paletteEmit("loadCatalog")
  await vue.nextTick()
  assert.equal(catalogLoads, 3, "CommandPalette @load-catalog must still trigger catalog fetch")
})

test("HomeView.vue polls teleproxy every 60s when visible, refreshes on stale visibilitychange, and tracks teleproxy/workspace changes", async (t) => {
  const source = readApp("components/everyplace/HomeView.vue")
  const descriptor = parse(source, { filename: "HomeView.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "HomeView.vue", inlineTemplate: false })
  const prelude = `import { computed, defineAsyncComponent, ref, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })

  let hidden = false
  let nowMs = 1_000_000
  const origDateNow = Date.now
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  Date.now = () => nowMs
  const docTarget = { get hidden() { return hidden } }
  Object.defineProperty(globalThis, "document", { value: docTarget, configurable: true })
  t.after(() => {
    Date.now = origDateNow
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc)
    else Reflect.deleteProperty(globalThis, "document")
  })

  const clock15 = vue.ref(new Date(nowMs))
  const intervals: Array<{ fn: () => void; ms: number }> = []
  const listeners = new Map<string, Set<() => void>>()
  let lazyImmediate: boolean | undefined
  let lazyWatch: unknown
  let refreshCount = 0
  let fetchedUrl: (() => string) | undefined

  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      formatTimeAgo: () => "",
      useIntervalFn(fn: () => void, ms: number) {
        intervals.push({ fn, ms })
      },
      useEventListener(_target: unknown, event: string, fn: () => void) {
        let set = listeners.get(event)
        if (!set) {
          set = new Set()
          listeners.set(event, set)
        }
        set.add(fn)
      },
    },
    "../../../shared/doctor": doctor,
    "../../utils/computer": computer,
    "../../utils/computer-sessions": computerSessions,
    "../../utils/quota-window": quotaWindow,
    "../../../shared/teleproxy": teleproxyShared,
  }
  const stub = { render: () => null }
  const load = (name: string) => modules[name] ?? (name.endsWith(".vue") ? stub : {})

  const globals: Record<string, unknown> = {
    useRuntimeConfig: () => ({ public: { everyplaceBuilt: 0 } }),
    useClock: () => clock15,
    useComputerScope: () => vue.ref(""),
    useComputerSessions: () => ({ sessions: vue.ref([]), links: vue.ref(new Map()) }),
    useLazyFetch: (url: () => string, opts: { immediate?: boolean; watch?: unknown }) => {
      fetchedUrl = url
      lazyImmediate = opts.immediate
      lazyWatch = opts.watch
      return {
        data: vue.ref(null),
        refresh: async () => { refreshCount++ },
      }
    },
  }

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const HomeViewComp = mod.exports.default!

  const workspace = vue.ref({
    id: "ws-1", name: "Personal", logo: null, personal: true, revision: 1, primaryMachineId: "m1",
    agentAccess: "off", shareSessions: false, machines: [], items: [], modelRules: [],
  })
  const views = vue.ref<string[]>(["home"])

  const renderer = makeRenderer()
  const app = renderer.createApp({
    render: () => vue.h(HomeViewComp, { workspace: workspace.value, views: views.value }),
  })
  app.config.warnHandler = () => {}
  app.mount({ tag: "root", props: {}, children: [], parent: null, focus() {}, scrollTo() {} })
  t.after(() => app.unmount())
  await vue.nextTick()

  // Initial mount without teleproxy view: immediate=false, watch=false, 60s interval registered.
  assert.equal(lazyImmediate, false)
  assert.equal(lazyWatch, false)
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0]!.ms, 60_000)
  assert.equal(refreshCount, 0)

  // Changing workspace.id while teleproxy is disabled must NOT refresh.
  workspace.value = { ...workspace.value, id: "ws-2" }
  await vue.nextTick()
  assert.equal(refreshCount, 0)

  // Enabling teleproxy triggers immediate load.
  views.value = ["home", "teleproxy"]
  await vue.nextTick()
  assert.equal(refreshCount, 1)
  assert.equal(fetchedUrl?.(), "/api/workspaces/ws-2/teleproxy")

  // 15s clock ticks must NOT poll /teleproxy.
  for (let i = 0; i < 6; i++) {
    nowMs += 15_000
    clock15.value = new Date(nowMs)
    await vue.nextTick()
  }
  assert.equal(refreshCount, 1, "15s now clock ticks must not poll /teleproxy")

  // 60s interval skips while document.hidden is true.
  hidden = true
  intervals[0]!.fn()
  assert.equal(refreshCount, 1, "hidden tab must not poll /teleproxy")

  // Returning visible when stale (>= 60s) refreshes immediately.
  hidden = false
  for (const fn of listeners.get("visibilitychange") ?? []) fn()
  assert.equal(refreshCount, 2, "stale return to visible must refresh immediately")

  // Returning visible again after only 10s must NOT spam another refresh.
  nowMs += 10_000
  hidden = true
  for (const fn of listeners.get("visibilitychange") ?? []) fn()
  hidden = false
  for (const fn of listeners.get("visibilitychange") ?? []) fn()
  assert.equal(refreshCount, 2, "fresh return to visible must skip redundant refresh")

  // 60s interval fires while visible -> refreshes.
  nowMs += 60_000
  intervals[0]!.fn()
  assert.equal(refreshCount, 3)

  // Changing workspace.id while teleproxy is enabled refreshes immediately with new URL.
  workspace.value = { ...workspace.value, id: "ws-3" }
  await vue.nextTick()
  assert.equal(refreshCount, 4)
  assert.equal(fetchedUrl?.(), "/api/workspaces/ws-3/teleproxy")
})
