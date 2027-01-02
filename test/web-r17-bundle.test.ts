import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { skillSlug as slugDirect } from "../shared/skill-slug.ts"
import { skillSlug as slugReExport } from "../shared/skill-import.ts"
import * as workspaceShared from "../shared/workspace.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import * as actionPrompt from "../app/utils/action-prompt.ts"
import * as releases from "../app/utils/releases.ts"
import * as workspaceNav from "../app/utils/workspace-navigation.ts"
import * as connectionCatalog from "../app/utils/connection-catalog.ts"
import * as connectionMigration from "../app/utils/connection-migration.ts"

const readRepo = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")

interface FakeNode {
  tag: string
  props: Record<string, unknown>
  children: FakeNode[]
  parent: FakeNode | null
  focus: () => void
  scrollTo: () => void
}

function makeRenderer() {
  const create = (tag: string): FakeNode => ({ tag, props: {}, children: [], parent: null, focus() {}, scrollTo() {} })
  return vue.createRenderer<FakeNode, FakeNode>({
    createElement: create,
    createText: () => create("#text"),
    createComment: () => create("#comment"),
    setText() {},
    setElementText() {},
    patchProp(el, key, _prev, next) { el.props[key] = next },
    insert(child, parent, anchor) {
      if (child.parent) {
        const prev = child.parent.children.indexOf(child)
        if (prev >= 0) child.parent.children.splice(prev, 1)
      }
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove(child) {
      if (!child.parent) return
      const idx = child.parent.children.indexOf(child)
      if (idx >= 0) child.parent.children.splice(idx, 1)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null
      const idx = node.parent.children.indexOf(node)
      return idx >= 0 ? (node.parent.children[idx + 1] ?? null) : null
    },
  })
}

function findNodes(root: FakeNode, predicate: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (predicate(root)) out.push(root)
  for (const child of root.children) findNodes(child, predicate, out)
  return out
}

test("skillSlug is extracted to shared/skill-slug.ts and re-exported without pulling valibot or skill-import into dashboard workflows", () => {
  assert.equal(slugDirect, slugReExport)
  assert.equal(slugDirect("Café & Review Notes!"), "cafe-review-notes")

  const workflowsSrc = readRepo("app/utils/workflows.ts")
  assert.equal(workflowsSrc.includes('from "valibot"'), false, "workflows.ts must not import valibot")
  assert.equal(workflowsSrc.includes("skill-import"), false, "workflows.ts must import skillSlug from skill-slug.ts")
  assert.ok(workflowsSrc.includes("skill-slug"))

  for (const rel of ["app/components/everyplace/WorkflowsView.vue", "app/components/everyplace/GuidedSkill.vue"]) {
    const src = readRepo(rel)
    assert.equal(src.includes("skill-import"), false, `${rel} must import skillSlug from skill-slug`)
    assert.ok(src.includes("skill-slug"), `${rel} should import skillSlug from skill-slug`)
  }
})

test("standalone and workspace views defer closed modals, LinkApps, LinkLiveComposer, and ModelEditor", () => {
  const closedModalFiles = [
    "app/components/everyplace/link/LinkMachines.vue",
    "app/components/everyplace/TeleproxyView.vue",
    "app/components/everyplace/WebhooksView.vue",
    "app/components/everyplace/TasksView.vue",
    "app/components/everyplace/UsageView.vue",
    "app/components/everyplace/UsageQuota.vue",
    "app/components/everyplace/UsagePrices.vue",
    "app/components/everyplace/ComputersView.vue",
    "app/components/everyplace/ComputerSettings.vue",
    "app/components/everyplace/ComputerActivity.vue",
    "app/components/everyplace/ReadPreference.vue",
    "app/components/everyplace/ChatSetup.vue",
    "app/components/everyplace/SkillLibraryControls.vue",
    "app/components/everyplace/SkillGitHub.vue",
    "app/components/everyplace/PairModal.vue",
  ]
  for (const rel of closedModalFiles) {
    const src = readRepo(rel)
    assert.equal(src.includes("<UiModal"), false, `${rel} must not render eager <UiModal>`)
    assert.ok(src.includes("<LazyUiModal"), `${rel} must render <LazyUiModal>`)
  }

  const linkMachines = readRepo("app/components/everyplace/link/LinkMachines.vue")
  assert.equal(/^\s*import\s+LinkApps\s+from\b/m.test(linkMachines), false)
  assert.ok(linkMachines.includes('defineAsyncComponent(() => import("./LinkApps.vue"))'))

  const linkLive = readRepo("app/components/everyplace/link/LinkLive.vue")
  assert.equal(/^\s*import\s+LinkLiveComposer\s+from\b/m.test(linkLive), false)
  assert.ok(linkLive.includes('defineAsyncComponent(() => import("./LinkLiveComposer.vue"))'))

  const modelsView = readRepo("app/components/everyplace/ModelsView.vue")
  assert.equal(/^\s*import\s+ModelEditor\s+from\b/m.test(modelsView), false)
  assert.ok(modelsView.includes('defineAsyncComponent(() => import("./ModelEditor.vue"))'))

  const dropdownSrc = readRepo("app/components/ui/DropdownMenu.vue")
  assert.ok(dropdownSrc.includes("defaultOpen?: boolean"), "DropdownMenu.vue must accept defaultOpen prop")
  assert.ok(dropdownSrc.includes(':default-open="defaultOpen"'), "DropdownMenu.vue must forward defaultOpen to Menu")

  const workspaceSrc = readRepo("app/components/Workspace.vue")
  assert.equal(workspaceSrc.includes("<UiDropdownMenu"), false, "Workspace.vue must not render eager UiDropdownMenu")
  assert.ok(workspaceSrc.includes("<LazyUiDropdownMenu"), "Workspace.vue must render LazyUiDropdownMenu")
  assert.equal(workspaceSrc.includes("<UiTooltip"), false, "Workspace.vue must not render eager UiTooltip")
  assert.ok(workspaceSrc.includes("<LazyUiTooltip"), "Workspace.vue must render LazyUiTooltip")
  assert.equal(/^\s*import\s+\{[^}]*\}\s+from\s+["']\.\.\/utils\/connection-catalog["']/m.test(workspaceSrc), false)
  assert.equal(/^\s*import\s+\{[^}]*\}\s+from\s+["']\.\.\/utils\/connection-migration["']/m.test(workspaceSrc), false)
})

function mountWorkspace(
  t: { after: (fn: () => void) => void },
  options: {
    path?: string
    reducedMotion?: boolean
    holdDropdownImport?: boolean
    /** Holds each cookie by name, and shows the sidebar's links and buttons. */
    cookies?: Map<string, vue.Ref<unknown>>
  } = {},
) {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document")
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window")
  const origHtmlEl = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement")
  Object.defineProperty(globalThis, "document", {
    value: { activeElement: null, body: {}, querySelector: () => null, getElementById: () => null },
    configurable: true,
  })
  Object.defineProperty(globalThis, "window", {
    value: {
      matchMedia: (query: string) => ({
        matches: query.includes("prefers-reduced-motion") ? Boolean(options.reducedMotion) : false,
      }),
      confirm: () => true,
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, "HTMLElement", { value: class {}, configurable: true })
  t.after(() => {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc)
    else Reflect.deleteProperty(globalThis, "document")
    if (origWin) Object.defineProperty(globalThis, "window", origWin)
    else Reflect.deleteProperty(globalThis, "window")
    if (origHtmlEl) Object.defineProperty(globalThis, "HTMLElement", origHtmlEl)
    else Reflect.deleteProperty(globalThis, "HTMLElement")
  })

  const source = readRepo("app/components/Workspace.vue")
  const compiled = compileScript(parse(source, { filename: "Workspace.vue" }).descriptor, { id: "Workspace.vue", inlineTemplate: true })
  const prelude = `import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";\n`
  const { code } = transformSync(prelude + compiled.content, { loader: "ts", format: "cjs", supported: { "dynamic-import": false } })

  const route = vue.reactive<{ path: string; query: Record<string, string | undefined> }>({ path: options.path ?? "/dashboard", query: {} })
  let motionImports = 0
  let motionInstalls = 0
  let motionStops = 0
  let migrationImports = 0
  let catalogModImports = 0
  let catalogFetches = 0
  let refreshListCalls = 0
  let dropdownMounts = 0
  const dropdownProps: Array<Record<string, unknown>> = []
  let keydownHandler: ((event: Record<string, unknown>) => void) | undefined
  let paletteProps: Record<string, unknown> = {}
  let paletteEmit: ((event: string) => void) | undefined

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

  const stubComponent = { render: () => null }
  const railStub = vue.defineComponent({
    props: ["open", "drawer", "label", "closeLabel"],
    emits: ["update:open"],
    setup(_props, { slots, attrs }) {
      return () => vue.h("aside", attrs, [
        slots.header?.({ expanded: true }),
        slots.default?.(),
        slots.footer?.({ expanded: true }),
      ])
    },
  })
  const railGroupStub = vue.defineComponent({ setup: (_, { slots }) => () => [slots.default?.()] })
  const buttonStub = vue.defineComponent({ setup: (_, { attrs }) => () => vue.h("button", attrs) })
  const railItemStub = vue.defineComponent({
    props: ["label", "current"],
    setup(props, { attrs }) {
      return () => vue.h("button", { ...attrs, "data-rail-item": props.label })
    },
  })
  const commandPaletteStub = vue.defineComponent({
    props: ["open", "workspace", "pages", "actions", "rows", "catalog", "catalogStatus"],
    emits: ["update:open", "select", "loadCatalog", "restoreFocus"],
    setup(props, { emit }) {
      paletteEmit = emit
      return () => {
        paletteProps = { rows: props.rows, catalog: props.catalog, catalogStatus: props.catalogStatus }
        return null
      }
    },
  })

  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "../../shared/workspace") return workspaceShared
    if (name === "../../shared/workspace-routes") return workspaceRoutes
    if (name === "../utils/action-prompt") return actionPrompt
    if (name === "../utils/releases") return releases
    if (name === "../utils/workspace-navigation") return workspaceNav
    if (name === "../utils/connection-migration") {
      migrationImports++
      return connectionMigration
    }
    if (name === "../utils/connection-catalog") {
      catalogModImports++
      return connectionCatalog
    }
    if (name === "./ui/DropdownMenu.vue") {
      return { default: stubComponent }
    }
    if (name === "vite-hub/ui/motion/core") {
      motionImports++
      return {
        installMotion: () => {
          motionInstalls++
          return () => { motionStops++ }
        },
        panelEffect: {},
      }
    }
    if (name === "vite-hub/ui/primitive-rail") {
      return { PrimitiveRail: railStub, PrimitiveRailGroup: options.cookies ? railGroupStub : { render() { return null } }, PrimitiveRailItem: railItemStub }
    }
    if (name === "@vueuse/core") {
      return {
        useDocumentVisibility: () => vue.ref("visible"),
        useEventListener(event: string, fn: (e: Record<string, unknown>) => void) {
          if (event === "keydown") keydownHandler = fn
        },
        useIntervalFn: () => ({ pause() {}, resume() {} }),
        useMediaQuery: () => vue.ref(true),
      }
    }
    if (name === "./everyplace/workspace.css") return {}
    if (name === "./everyplace/CommandPalette.vue") return commandPaletteStub
    return stubComponent
  }

  const dropdownGate = options.holdDropdownImport ? Promise.withResolvers<void>() : null
  const execCode = dropdownGate
    ? code.replace(
      'Promise.resolve().then(() => __toESM(require("./ui/DropdownMenu.vue")))',
      '__dropdownGate.then(() => __toESM(require("./ui/DropdownMenu.vue")))',
    )
    : code
  const globals: Record<string, unknown> = {
    __dropdownGate: dropdownGate?.promise,
    $fetch: async (url: string) => {
      if (url === `/executor-catalog.v2.json?v=${connectionCatalog.logoSpriteVersion}`) {
        catalogFetches++
        return [{ id: "linear", name: "Linear", category: "Productivity" }]
      }
      return null
    },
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
    useCookie: (name: string, opts?: { default?: () => unknown }) => {
      const cookie = options.cookies?.get(name) ?? vue.ref(opts?.default ? opts.default() : null)
      options.cookies?.set(name, cookie)
      return cookie
    },
    useState: () => vue.ref(false),
    useNuxtData: () => ({ data: vue.ref(null) }),
    useAsyncData: (key: string) => {
      if (key.startsWith("everyplace-workspaces-")) {
        return Promise.resolve({
          data: vue.ref({ workspaces: [{ id: "ws-1", name: "Personal", logo: null, personal: true }], organizations: [], invitations: [] }),
          refresh: async () => { refreshListCalls++ },
          error: vue.ref(null),
        })
      }
      return Promise.resolve({
        data: vue.shallowRef(workspaceDetail),
        refresh: async () => {},
        error: vue.ref(null),
      })
    },
    provideComputerScope: () => vue.ref(null),
    navigateTo: () => {},
    reloadNuxtApp: () => {},
  }

  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), execCode)(load, mod, ...Object.values(globals))
  const WorkspaceComp = mod.exports.default!

  const renderer = makeRenderer()
  const root: FakeNode = { tag: "root", props: {}, children: [], parent: null, focus() {}, scrollTo() {} }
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
  app.component("LazyUiDropdownMenu", vue.defineComponent({
    props: ["items", "content", "defaultOpen"],
    emits: ["update:open"],
    setup(props) {
      dropdownMounts++
      dropdownProps.push({ defaultOpen: props.defaultOpen, content: props.content })
      return () => vue.h("div", { "data-lazy-dropdown": "1" })
    },
  }))
  for (const name of ["LazyUiTooltip", "LazyUiModal", "UiIcon", "UiAvatar", "UiButton", "ClientOnly"]) {
    app.component(name, name === "UiButton" && options.cookies ? buttonStub : stubComponent)
  }
  app.mount(root)
  t.after(() => app.unmount())

  return {
    root,
    route,
    app,
    get counts() {
      return { motionImports, motionInstalls, motionStops, migrationImports, catalogModImports, catalogFetches, refreshListCalls, dropdownMounts }
    },
    dropdownProps,
    releaseDropdown: () => dropdownGate?.resolve(),
    openPalette: () => keydownHandler?.({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: false, preventDefault() {} }),
    get palette() { return { props: paletteProps, emit: paletteEmit } },
  }
}

test("Workspace defers motion/core, dropdown menus, and connection helpers on /dashboard, then loads each on interaction", async (t) => {
  const ctx = mountWorkspace(t, { path: "/dashboard" })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  // Initial /dashboard mount loads ZERO motion/core, ZERO dropdowns, ZERO connection helpers, ZERO catalog fetches.
  assert.equal(ctx.counts.motionImports, 0, "motion/core must not load on initial mount")
  assert.equal(ctx.counts.motionInstalls, 0)
  assert.equal(ctx.counts.dropdownMounts, 0, "LazyUiDropdownMenu must not mount before interaction")
  assert.equal(ctx.counts.migrationImports, 0, "connection-migration must not load on /dashboard")
  assert.equal(ctx.counts.catalogModImports, 0, "connection-catalog must not load on /dashboard")
  assert.equal(ctx.counts.catalogFetches, 0)

  // Rail pointerenter loads and installs motion/core once.
  const rail = findNodes(ctx.root, n => n.tag === "aside")[0]!
  const onEnter = rail.props.onPointerenter
  assert.equal(typeof onEnter, "function")
  if (typeof onEnter === "function") onEnter()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.motionImports, 1)
  assert.equal(ctx.counts.motionInstalls, 1)
  if (typeof onEnter === "function") onEnter()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.counts.motionInstalls, 1, "subsequent rail interactions must not reinstall motion")

  // First click on workspace switcher fires refreshList() and mounts LazyUiDropdownMenu with defaultOpen=true.
  const switcher = findNodes(ctx.root, n => n.props["data-rail-item"] === "Personal")[0]!
  assert.equal(switcher.props["aria-haspopup"], "menu")
  const onSwitcherClick = switcher.props.onClick
  assert.equal(typeof onSwitcherClick, "function")
  if (typeof onSwitcherClick === "function") onSwitcherClick()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.refreshListCalls, 1)
  assert.equal(ctx.counts.dropdownMounts, 1)
  assert.equal(ctx.dropdownProps[0]?.defaultOpen, true)

  // Keyboard ArrowDown on account trigger mounts second LazyUiDropdownMenu with defaultOpen=true.
  const account = findNodes(ctx.root, n => n.props["data-rail-item"] === "Account and settings, Maxi")[0]!
  const onAccountKeydown = account.props.onKeydown
  assert.equal(typeof onAccountKeydown, "function")
  let prevented = false
  if (typeof onAccountKeydown === "function") onAccountKeydown({ key: "ArrowDown", preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.dropdownMounts, 2)
  assert.equal(ctx.dropdownProps[1]?.defaultOpen, true)

  // Opening CommandPalette (Ctrl+K) dynamically imports connection-migration and populates rows, then @load-catalog loads catalog.
  ctx.openPalette()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.migrationImports, 1, "CommandPalette loads connection-migration on demand")
  assert.ok(Array.isArray(ctx.palette.props.rows) && ctx.palette.props.rows.length > 0, "CommandPalette receives connection rows")
  assert.equal(ctx.counts.catalogFetches, 0, "CommandPalette does not fetch catalog until @load-catalog")
  ctx.palette.emit?.("loadCatalog")
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.catalogModImports, 1)
  assert.equal(ctx.counts.catalogFetches, 1)

  // Unmounting stops rail motion cleanly.
  ctx.app.unmount()
  assert.equal(ctx.counts.motionStops, 1)
})

test("Workspace skips motion/core completely when prefers-reduced-motion: reduce matches", async (t) => {
  const ctx = mountWorkspace(t, { path: "/dashboard", reducedMotion: true })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  const rail = findNodes(ctx.root, n => n.tag === "aside")[0]!
  const onEnter = rail.props.onPointerenter
  if (typeof onEnter === "function") onEnter()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.motionImports, 0, "reduced motion must never import motion/core")
  assert.equal(ctx.counts.motionInstalls, 0)
})

test("Workspace deduplicates slow-network clicks on deferred dropdown trigger", async (t) => {
  const ctx = mountWorkspace(t, { path: "/dashboard", holdDropdownImport: true })
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  const switcher = findNodes(ctx.root, n => n.props["data-rail-item"] === "Personal")[0]!
  const onClick = switcher.props.onClick
  assert.equal(typeof onClick, "function")
  if (typeof onClick === "function") {
    onClick()
    await new Promise(resolve => setImmediate(resolve))
    onClick()
  }
  assert.equal(ctx.counts.refreshListCalls, 1, "second click while loading must not re-fire refreshList")
  assert.equal(ctx.counts.dropdownMounts, 0)
  const accountClick = findNodes(ctx.root, n => n.props["data-rail-item"] === "Account and settings, Maxi")[0]!.props.onClick
  assert.equal(typeof accountClick, "function")
  if (typeof accountClick === "function") accountClick()
  ctx.releaseDropdown()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(ctx.counts.dropdownMounts, 1, "dropdown mounts once after slow chunk resolves")
  assert.equal(findNodes(ctx.root, n => n.props["data-rail-item"] === "Personal").length, 1, "the workspace trigger remains available")
})

test("clearing cookies in an open tab keeps the sidebar working, and its links can be pinned again", async (t) => {
  const cookies = new Map<string, vue.Ref<unknown>>([["everyplace-shortcuts", vue.ref(["teleproxy"])]])
  const ctx = mountWorkspace(t, { path: "/dashboard", cookies })
  const errors: unknown[] = []
  ctx.app.config.errorHandler = error => errors.push(error)
  const settle = async () => {
    await new Promise(resolve => setImmediate(resolve))
    await vue.nextTick()
  }
  const label = (node: FakeNode) => String(node.props["aria-label"] ?? "")
  const buttons = (pattern: RegExp) => findNodes(ctx.root, node => node.tag === "button" && pattern.test(label(node)))
  const pinned = () => buttons(/^Unpin (?!sidebar)/).map(label)
  const click = async (name: string) => {
    const [button] = buttons(new RegExp(`^${name}$`))
    assert.ok(button, name)
    ;(button.props.onClick as (event: object) => void)({ stopPropagation() {} })
    await settle()
  }
  await settle()
  assert.deepEqual(pinned(), ["Unpin Teleproxy"])
  assert.equal(buttons(/^Unpin sidebar$/).length, 1)

  // Nuxt answers a deleted cookie with null, and does not use the default again.
  for (const cookie of cookies.values()) cookie.value = null
  await settle()
  for (const path of ["/skills", "/tasks", "/dashboard"]) {
    ctx.route.path = path
    await settle()
    assert.deepEqual(errors, [], path)
  }
  assert.deepEqual(pinned(), [])
  assert.equal(buttons(/^Pin (?!sidebar)/).length, 5)
  assert.equal(buttons(/^Unpin sidebar$/).length, 1, "the sidebar stays pinned, as it is without a cookie")

  await click("Pin Teleproxy")
  assert.deepEqual(cookies.get("everyplace-shortcuts")!.value, ["teleproxy"])
  assert.deepEqual(pinned(), ["Unpin Teleproxy"])
  await click("Unpin Teleproxy")
  assert.deepEqual(cookies.get("everyplace-shortcuts")!.value, [])

  await click("Unpin sidebar")
  assert.equal(cookies.get("everyplace-pin")!.value, false)
  await click("Pin sidebar")
  assert.equal(cookies.get("everyplace-pin")!.value, true)
  assert.deepEqual(errors, [])
})
