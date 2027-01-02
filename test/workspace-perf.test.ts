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
    insert(child, parent, anchor) {
      if (child.parent && typeof child.parent === "object" && "children" in child.parent && Array.isArray(child.parent.children)) {
        const prev = child.parent.children.indexOf(child)
        if (prev >= 0) child.parent.children.splice(prev, 1)
      }
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove(child) {
      if (!child) return
      const parent = child.parent
      if (parent && typeof parent === "object" && "children" in parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(child)
        if (idx >= 0) parent.children.splice(idx, 1)
      }
      child.parent = null
    },
    parentNode: node => {
      if (!node) return null
      const p = node.parent
      return p && typeof p === "object" && "tag" in p ? Reflect.get(node, "parent") : null
    },
    nextSibling(node) {
      if (!node) return null
      const parent = node.parent
      if (!parent || typeof parent !== "object" || !("children" in parent) || !Array.isArray(parent.children)) return null
      const idx = parent.children.indexOf(node)
      return idx >= 0 ? (parent.children[idx + 1] ?? null) : null
    },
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

test("Workspace.vue gates /executor-catalog.v2.json fetch to connections/plugins views and CommandPalette load-catalog", async (t) => {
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
  let failNextCatalog = false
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
      useIntervalFn: () => ({ pause() {}, resume() {} }),
      useMediaQuery: () => vue.ref(true),
    },
    "./everyplace/workspace.css": {},
    "./everyplace/CommandPalette.vue": commandPaletteStub,
  }
  const load = (name: string) => modules[name] ?? (name.endsWith(".vue") ? stubComponent : {})

  const globals: Record<string, unknown> = {
    useRequestFetch: () => async () => null,
    useColorMode: () => vue.reactive({ value: "light", preference: "system" }),
    useEveryplaceSession: () => ({ data: vue.ref(null) }),
    useNuxtApp: () => ({}),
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
    $fetch: async (url: string) => {
      if (url === `/executor-catalog.v2.json?v=${connectionCatalog.logoSpriteVersion}`) {
        catalogLoads++
        if (failNextCatalog) {
          failNextCatalog = false
          throw new Error("retry")
        }
        return []
      }
      return null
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
  for (const name of ["UiDropdownMenu", "LazyUiDropdownMenu", "UiIcon", "UiAvatar", "UiButton", "UiTooltip", "LazyUiTooltip", "UiModal", "LazyUiModal", "ClientOnly"]) {
    app.component(name, stubComponent)
  }
  app.mount({ tag: "root", props: {}, children: [], parent: null, focus() {}, scrollTo() {} })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Even with inventory.length > 0 and connections.length > 0, non-connection views must NOT fetch catalog.
  assert.equal(catalogLoads, 0, "/dashboard must not eagerly fetch /executor-catalog.v2.json")
  for (const path of ["/skills", "/computers", "/teleproxy", "/usage", "/doctor"]) {
    route.path = path
    await vue.nextTick()
    assert.equal(catalogLoads, 0, `${path} must not eagerly fetch /executor-catalog.v2.json`)
  }

  // Switching to /connections loads catalog immediately.
  route.path = "/connections"
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(catalogLoads, 1, "/connections should fetch /executor-catalog.v2.json")

  // Switching to /plugins reuses the loaded catalog; CommandPalette @load-catalog can explicitly reload it.
  route.path = "/dashboard"
  await vue.nextTick()
  assert.equal(paletteEmit, undefined, "CommandPalette is not mounted until opened")
  keydownHandler?.({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.ok(paletteEmit, "CommandPalette mounts when search opens")
  paletteEmit("loadCatalog")
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(catalogLoads, 2, "CommandPalette @load-catalog must still trigger catalog fetch")
})

test("HomeView.vue polls teleproxy every 60s when visible, refreshes on stale visibilitychange, and tracks teleproxy/workspace changes", async (t) => {
  const source = readApp("components/everyplace/HomeView.vue")
  const descriptor = parse(source, { filename: "HomeView.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "HomeView.vue", inlineTemplate: false })
  const prelude = `import { computed, defineAsyncComponent, ref, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })

  const visibility = vue.ref("visible")
  let polling = false
  let nowMs = 1_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const clock15 = vue.ref(new Date(nowMs))
  const intervals: Array<{ fn: () => void; ms: number }> = []
  let lazyImmediate: boolean | undefined
  let lazyWatch: unknown
  let refreshCount = 0
  let fetchedUrl: (() => string) | undefined

  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      formatTimeAgo: () => "",
      useDocumentVisibility: () => visibility,
      useIntervalFn(fn: () => void, ms: number) {
        intervals.push({ fn, ms })
        return { pause() { polling = false }, resume() { polling = true } }
      },
    },
    "../../../shared/doctor": doctor,
    "../../utils/computer": computer,
    "../../utils/computer-sessions": computerSessions,
    "../../utils/quota-window": quotaWindow,
    "../../../shared/teleproxy": teleproxyShared,
    "../../../shared/teleproxy-quota": teleproxyShared,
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

  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(polling, false)
  intervals[0]!.fn()
  assert.equal(refreshCount, 1, "hidden tab must not poll /teleproxy")

  // Returning visible when stale (>= 60s) refreshes immediately.
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(polling, true)
  assert.equal(refreshCount, 2, "stale return to visible must refresh immediately")

  // Returning visible again after only 10s must NOT spam another refresh.
  nowMs += 10_000
  visibility.value = "hidden"
  await vue.nextTick()
  visibility.value = "visible"
  await vue.nextTick()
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

test("Workspace.vue bootstraps index and active workspace in one /api/workspaces?include=workspace request, then polls and switches normally", async (t) => {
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

  const route = vue.reactive<{ path: string; query: Record<string, string | undefined> }>({ path: "/dashboard", query: { workspace: "ws-2" } })
  const fetchCalls: Array<{ path: string; query?: Record<string, unknown> }> = []
  const asyncDataStore = new Map<string, vue.Ref<unknown>>()
  const asyncRefresh = new Map<string, () => Promise<void>>()
  let pollFailure: { statusCode?: number } | undefined
  let saveDuringPoll: (() => void) | undefined

  const ws1 = {
    id: "ws-1", name: "Personal", importProfile: "Personal", revision: 1,
    agentAccess: "off", agentUsageAccess: false, shareSessions: true, primaryMachineId: null, modelRules: null,
    machines: [], items: [], inventory: { version: 0, apps: [] }, blobTags: [], targetTags: [],
  }
  const ws2 = {
    id: "ws-2", name: "Work", importProfile: "Work", revision: 4,
    agentAccess: "off", agentUsageAccess: false, shareSessions: true, primaryMachineId: null, modelRules: null,
    machines: [], items: [], inventory: { version: 0, apps: [] }, blobTags: [], targetTags: [],
  }

  const stubComponent = { render: () => null }
  const modules: Record<string, unknown> = {
    vue,
    "../../shared/workspace": workspaceShared,
    "../../shared/workspace-routes": workspaceRoutes,
    "../utils/action-prompt": actionPrompt,
    "../utils/releases": releases,
    "../utils/workspace-navigation": workspaceNav,
    "../utils/connection-catalog": connectionCatalog,
    "../utils/connection-migration": connectionMigration,
    "vite-hub/ui/motion/core": { installMotion: () => () => {}, panelEffect: {} },
    "vite-hub/ui/primitive-rail": { PrimitiveRail: stubComponent, PrimitiveRailGroup: stubComponent, PrimitiveRailItem: stubComponent },
    "@vueuse/core": {
      useDocumentVisibility: () => vue.ref("visible"),
      useEventListener() {},
      useIntervalFn: () => ({ pause() {}, resume() {} }),
      useMediaQuery: () => vue.ref(true),
    },
    "./everyplace/workspace.css": {},
  }
  const load = (name: string) => modules[name] ?? (name.endsWith(".vue") ? stubComponent : {})

  const globals: Record<string, unknown> = {
    useRequestFetch: () => async (path: string, opts?: { query?: Record<string, unknown> }) => {
      fetchCalls.push({ path, query: opts?.query })
      if (path === "/api/workspaces") {
        const index = {
          workspaces: [
            { id: "ws-1", name: "Personal", logo: null, personal: true },
            { id: "ws-2", name: "Work", logo: null, personal: false },
          ],
          organizations: [],
          invitations: [],
        }
        return opts?.query?.include === "workspace" ? { ...index, workspace: ws2 } : index
      }
      if (path === "/api/workspaces/ws-2") {
        if (pollFailure) {
          saveDuringPoll?.()
          throw Object.assign(new Error("Refresh failed"), pollFailure)
        }
        return { ...ws2, items: null }
      }
      if (path === "/api/workspaces/ws-1") {
        return ws1
      }
      return null
    },
    useColorMode: () => vue.reactive({ value: "light", preference: "system" }),
    useEveryplaceSession: () => ({ data: vue.ref(null) }),
    useNuxtApp: () => ({}),
    useRoute: () => route,
    useRouter: () => ({ resolve: (loc: { path?: string }) => ({ href: loc.path ?? "/" }), replace: async () => {}, push: async () => {} }),
    useCookie: (_name: string, opts?: { default?: () => unknown }) => vue.ref(opts?.default ? opts.default() : null),
    useState: () => vue.ref(false),
    useNuxtData: (key: string) => {
      let cell = asyncDataStore.get(key)
      if (!cell) {
        cell = vue.shallowRef(null)
        asyncDataStore.set(key, cell)
      }
      return { data: cell }
    },
    useAsyncData: async (
      key: string,
      handler: (nuxtApp: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>,
      opts?: { watch?: Array<vue.WatchSource<unknown>> },
    ) => {
      let data = asyncDataStore.get(key)
      if (!data) {
        data = vue.shallowRef(null)
        asyncDataStore.set(key, data)
      }
      const error = vue.ref(null)
      // Nuxt drops the data it held when a refresh fails.
      const refresh = async () => {
        data.value = await handler(undefined, { signal: new AbortController().signal }).catch(() => undefined)
      }
      asyncRefresh.set(key, refresh)
      await refresh()
      if (opts?.watch) vue.watch(opts.watch, () => { void refresh() })
      return { data, refresh, error }
    },
    useFetch: () => ({ data: vue.ref(null), status: vue.ref("idle"), execute: async () => {} }),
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
        views: ["home", "skills", "connections", "plugins", "computers"],
      }
      return () => vue.h(vue.Suspense, null, { default: () => vue.h(WorkspaceComp, { user, providers: null }) })
    },
  })
  const app = renderer.createApp(Wrapper)
  app.config.warnHandler = () => {}
  for (const name of ["UiDropdownMenu", "LazyUiDropdownMenu", "UiIcon", "UiAvatar", "UiButton", "UiTooltip", "LazyUiTooltip", "UiModal", "LazyUiModal", "ClientOnly"]) {
    app.component(name, stubComponent)
  }
  app.mount({ tag: "root", props: {}, children: [], parent: null, focus() {}, scrollTo() {} })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Bootstrap requests only paths and needs no separate workspace detail request.
  assert.deepEqual(fetchCalls, [{ path: "/api/workspaces", query: { include: "workspace", files: "paths", body: "summary", workspace: "ws-2" } }])
  const detailVal = asyncDataStore.get("everyplace-workspace-u1")?.value
  const listVal = asyncDataStore.get("everyplace-workspaces-u1")?.value
  assert.equal(detailVal && typeof detailVal === "object" ? Reflect.get(detailVal, "id") : undefined, "ws-2")
  assert.equal(listVal && typeof listVal === "object" ? Reflect.has(listVal, "workspace") : true, false)

  // Subsequent refreshList() omits include=workspace so dropdown refreshes stay lightweight.
  await asyncRefresh.get("everyplace-workspaces-u1")?.()
  assert.deepEqual(fetchCalls[1], { path: "/api/workspaces", query: undefined })

  // Subsequent detail refresh() sends a normal delta poll with `have`.
  await asyncRefresh.get("everyplace-workspace-u1")?.()
  assert.deepEqual(fetchCalls[2], { path: "/api/workspaces/ws-2", query: { have: 4, files: "paths", body: "summary" } })

  // A failed refresh keeps the library on screen, unless the account no longer has it.
  const held = asyncDataStore.get("everyplace-workspace-u1")!
  const before = held.value
  for (const failure of [{}, { statusCode: 500 }]) {
    pollFailure = failure
    await asyncRefresh.get("everyplace-workspace-u1")?.()
    assert.equal(held.value, before)
  }
  const saved = { ...(before as object) }
  saveDuringPoll = () => { held.value = saved }
  await asyncRefresh.get("everyplace-workspace-u1")?.()
  assert.equal(held.value, saved)
  saveDuringPoll = undefined
  pollFailure = { statusCode: 404 }
  await asyncRefresh.get("everyplace-workspace-u1")?.()
  assert.equal(held.value, undefined)
  fetchCalls.length = 3

  // Switching workspace fetches the new workspace normally.
  route.query.workspace = "ws-1"
  await vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.deepEqual(fetchCalls[3], { path: "/api/workspaces/ws-1", query: { files: "paths", body: "summary" } })
  const switchedVal = asyncDataStore.get("everyplace-workspace-u1")?.value
  assert.equal(switchedVal && typeof switchedVal === "object" ? Reflect.get(switchedVal, "id") : undefined, "ws-1")
})
