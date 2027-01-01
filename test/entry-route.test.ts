import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { signInTarget } from "../shared/workspace-routes.ts"
import { entryRoute, staticPublicRoute } from "../app/utils/entry-route.ts"
import * as linkEmbed from "../shared/link-embed.ts"
import * as devicePairing from "../shared/device-pairing.ts"
import * as dropConnect from "../app/utils/drop-connect.ts"

const url = (path: string) => new URL(path, "https://everyplace.example")

test("the public root redirects signed-in visitors and shows the landing to guests", () => {
  for (const path of ["/", "/?utm_source=guide"]) {
    assert.equal(entryRoute(url(path), true), "redirect", path)
    assert.equal(entryRoute(url(path), false), "landing", path)
  }
})

test("the landing stays accessible with or without a session", () => {
  for (const path of ["/landing", "/landing/", "/landing?workspace=work"]) {
    assert.equal(entryRoute(url(path), true), "landing", path)
    assert.equal(entryRoute(url(path), false), "landing", path)
  }
})

test("privacy and terms stay public even with a session or app query", () => {
  for (const page of ["privacy", "terms"]) {
    for (const suffix of ["", "/", "?account=1"]) {
      for (const signedIn of [true, false]) assert.equal(entryRoute(url("/" + page + suffix), signedIn), page)
    }
    assert.equal(entryRoute(url("/" + page + "/other"), true), "app")
  }
})

test("the dashboard, OAuth and workspace links bypass the public root", () => {
  for (const path of ["/dashboard", "/oauth?state=123", "/skills/new", "/connections?workspace=work", "/?pair=1", "/?account=1", "/?auth_error=1", "/?changelog=1", "/?workspace=work", "/?item=checkout", "/?view=skills"]) {
    assert.equal(entryRoute(url(path), true), "app", path)
    assert.equal(entryRoute(url(path), false), "app", path)
  }
})

test("guide and workspace links enter sign-in and survive social sign-in or a retry", () => {
  for (const target of ["/?view=add-skill", "/?view=computers", "/?view=connections", "/?view=skills&workspace=team%2Fwork&item=checkout%26review"]) {
    assert.equal(entryRoute(url(target), false), "app", target)
    const errorCallbackURL = signInTarget(url(target), true)
    assert.equal(signInTarget(url(target)), target)
    assert.equal(url(errorCallbackURL).searchParams.get("auth_error"), "1")
    assert.equal(signInTarget(url(errorCallbackURL)), target)
  }
})

test("dashboard sign-in returns to the workspace root", () => {
  assert.equal(signInTarget(url("/dashboard")), "/")
  assert.equal(signInTarget(url("/dashboard"), true), "/?auth_error=1")
})

test("the web chats guide links to a workspace view instead of the public homepage", () => {
  const guide = readFileSync(new URL("../docs/guide.md", import.meta.url), "utf8")
  const target = guide.match(/## Web chats\s+1\..*?\[[^\]]+\]\(([^)]+)\)/)?.[1]
  assert.equal(target, "/plugins")
  assert.equal(staticPublicRoute(url(target)), undefined)
})

test("static public routes skip session checks while root and app routes still check", () => {
  for (const page of ["docs", "privacy", "terms", "landing", "catalog", "shared-skill"]) {
    for (const suffix of ["", "/", "/?account=1"]) {
      const request = url("/" + page + suffix)
      assert.equal(staticPublicRoute(request), page)
      assert.equal(entryRoute(request, true), page)
    }
  }
  for (const path of ["/", "/?utm_source=guide", "/dashboard", "/oauth", "/skills", "/privacy/other"]) {
    assert.equal(staticPublicRoute(url(path)), undefined, path)
  }
})

test("public asset misses never enter signed-in workspace rendering", () => {
  for (const path of ["/guide", "/guide/missing.webp", "/table/missing.webp", "/guides/migrate-from-executor/missing", "/everyplace-cli/missing.tgz", "/executor-logos-99.webp", "/executor-catalog.json/", "/executor-catalog.v2.json/", "/plugin-catalog.json/"]) {
    assert.equal(staticPublicRoute(url(path)), "missing-asset", path)
    assert.equal(entryRoute(url(path), true), "missing-asset", path)
  }
})

function compileApp(
  requestUrl: URL,
  sessionRef: vue.Ref<{ user: { id: string; email: string }; providers: null } | null>,
  options: { onAuthImport?: () => void; onSignOut?: () => void } = {},
) {
  const source = readFileSync(new URL("../app/app.vue", import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename: "app.vue" }).descriptor, { id: "app.vue", inlineTemplate: true })
  const { code } = transformSync(
    `import { computed, defineAsyncComponent, onMounted, ref, watch } from "vue";\n${script.content}`,
    { loader: "ts", format: "cjs", supported: { "dynamic-import": false } },
  )
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "./utils/entry-route") return { entryRoute, staticPublicRoute }
    if (name === "../shared/link-embed") return linkEmbed
    if (name === "../shared/device-pairing") return devicePairing
    if (name === "./utils/drop-connect") return dropConnect
    if (name === "vite-hub/auth/vue") {
      options.onAuthImport?.()
      return {
        useAuthClient: () => ({
          signOut: async () => {
            options.onSignOut?.()
          },
        }),
      }
    }
    return {}
  }
  const globals: Record<string, unknown> = {
    useHead() {},
    useRequestURL: () => requestUrl,
    useRouter: () => ({ replace: async () => {} }),
    useResponseHeader: () => vue.ref(""),
    useEveryplaceSession: async () => ({ data: sessionRef, error: vue.ref(null), refresh: async () => { sessionRef.value = null } }),
    useToast: () => ({ add() {} }),
    createError: (e: unknown) => new Error(String(e)),
    navigateTo: async () => {},
  }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  return mod.exports.default!
}

interface Node {
  tag?: string
  text?: string
  parent: Node | null
  children: Node[]
}

function createNodeRenderer() {
  const make = (extra: Partial<Node> = {}): Node => ({ parent: null, children: [], ...extra })
  return vue.createRenderer<Node, Node>({
    createElement: (tag: string) => make({ tag }),
    createText: (text: string) => make({ text }),
    createComment: () => make(),
    setText(node, text) { node.text = text },
    setElementText(node, text) { node.children = []; node.text = text },
    patchProp() {},
    insert(child, parent, anchor) {
      if (child.parent) {
        const i = child.parent.children.indexOf(child)
        if (i >= 0) child.parent.children.splice(i, 1)
      }
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove(child) {
      if (!child.parent) return
      const i = child.parent.children.indexOf(child)
      if (i >= 0) child.parent.children.splice(i, 1)
      child.parent = null
    },
    parentNode: node => node.parent,
    nextSibling(node) {
      if (!node.parent) return null
      const i = node.parent.children.indexOf(node)
      return i >= 0 ? (node.parent.children[i + 1] ?? null) : null
    },
  })
}

test("app.vue defers mounting LazyAccountSettings until opened and keeps it mounted across close", async (t) => {
  const prevLocation = (globalThis as { location?: unknown }).location
  ;(globalThis as { location?: unknown }).location = { href: "https://everyplace.example/dashboard" }
  t.after(() => { (globalThis as { location?: unknown }).location = prevLocation })

  const session = vue.ref<{ user: { id: string; email: string }; providers: null } | null>({
    user: { id: "u1", email: "user@example.test" },
    providers: null,
  })
  const AppComp = compileApp(url("/dashboard"), session)

  let settingsMounts = 0
  let settingsUnmounts = 0
  let latestSettingsProps: { open?: boolean; initialSection?: string } = {}
  let emitAccount!: (section?: "Account" | "Profile") => void
  let emitClose!: () => void

  const app = createNodeRenderer().createApp({
    render: () => vue.h(vue.Suspense, null, { default: () => vue.h(AppComp) }),
  })
  app.config.warnHandler = () => {}
  app.component("UiApp", { render(this: { $slots: { default?: () => unknown } }) { return this.$slots.default?.() ?? null } })
  app.component("ClientOnly", { render() { return null } })
  app.component("LazyAccountSignIn", { render() { return null } })
  app.component("LazyWorkspace", {
    emits: ["account", "logout"],
    setup(_, { emit, expose }) {
      emitAccount = section => emit("account", section)
      expose({ finishEditing: async () => true })
      return () => null
    },
  })
  app.component("LazyAccountSettings", {
    props: ["open", "initialSection", "user", "providers"],
    emits: ["update:open", "logout"],
    setup(props, { emit }) {
      settingsMounts++
      emitClose = () => emit("update:open", false)
      vue.onUnmounted(() => { settingsUnmounts++ })
      return () => {
        latestSettingsProps = { open: props.open, initialSection: props.initialSection }
        return null
      }
    },
  })
  app.mount({ tag: "root", parent: null, children: [] })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  assert.equal(settingsMounts, 0, "LazyAccountSettings must not mount on initial signed-in visit")

  emitAccount("Profile")
  await vue.nextTick()
  assert.equal(settingsMounts, 1, "LazyAccountSettings mounts on first open")
  assert.deepEqual(latestSettingsProps, { open: true, initialSection: "Profile" })

  emitClose()
  await vue.nextTick()
  assert.equal(settingsUnmounts, 0, "LazyAccountSettings stays mounted on close so modal transitions complete")
  assert.equal(latestSettingsProps.open, false)

  emitAccount("Account")
  await vue.nextTick()
  assert.equal(settingsMounts, 1, "reopening reuses the mounted LazyAccountSettings instance")
  assert.deepEqual(latestSettingsProps, { open: true, initialSection: "Account" })
})

test("app.vue mounts LazyAccountSettings immediately when returning with ?account=1", async (t) => {
  const prevLocation = (globalThis as { location?: unknown }).location
  ;(globalThis as { location?: unknown }).location = { href: "https://everyplace.example/?account=1" }
  t.after(() => { (globalThis as { location?: unknown }).location = prevLocation })

  const session = vue.ref<{ user: { id: string; email: string }; providers: null } | null>({
    user: { id: "u1", email: "user@example.test" },
    providers: null,
  })
  const AppComp = compileApp(url("/?account=1"), session)

  let settingsMounts = 0
  let latestSettingsProps: { open?: boolean; initialSection?: string } = {}

  const app = createNodeRenderer().createApp({
    render: () => vue.h(vue.Suspense, null, { default: () => vue.h(AppComp) }),
  })
  app.config.warnHandler = () => {}
  app.component("UiApp", { render(this: { $slots: { default?: () => unknown } }) { return this.$slots.default?.() ?? null } })
  app.component("ClientOnly", { render() { return null } })
  app.component("LazyAccountSignIn", { render() { return null } })
  app.component("LazyWorkspace", { render: () => null })
  app.component("LazyAccountSettings", {
    props: ["open", "initialSection", "user", "providers"],
    setup(props) {
      settingsMounts++
      return () => {
        latestSettingsProps = { open: props.open, initialSection: props.initialSection }
        return null
      }
    },
  })
  app.mount({ tag: "root", parent: null, children: [] })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  assert.equal(settingsMounts, 1)
  assert.deepEqual(latestSettingsProps, { open: true, initialSection: "Account" })
})

test("app.vue uses LazyAccountSignIn and loads auth client only on logout", async (t) => {
  const prevLocation = Reflect.get(globalThis, "location")
  Reflect.set(globalThis, "location", { href: "https://everyplace.example/dashboard" })
  t.after(() => { Reflect.set(globalThis, "location", prevLocation) })

  let authImports = 0
  let signOuts = 0
  let emitLogout!: () => void
  let signInMounts = 0

  const session = vue.ref<{ user: { id: string; email: string }; providers: null } | null>({
    user: { id: "u1", email: "user@example.test" },
    providers: null,
  })
  const AppComp = compileApp(url("/dashboard"), session, {
    onAuthImport: () => { authImports++ },
    onSignOut: () => { signOuts++ },
  })

  const app = createNodeRenderer().createApp({
    render: () => vue.h(vue.Suspense, null, { default: () => vue.h(AppComp) }),
  })
  app.config.warnHandler = () => {}
  app.component("UiApp", { render(this: { $slots: { default?: () => unknown } }) { return this.$slots.default?.() ?? null } })
  app.component("ClientOnly", { render() { return null } })
  app.component("LazyAccountSignIn", {
    setup() {
      signInMounts++
      return () => null
    },
  })
  app.component("LazyWorkspace", {
    emits: ["account", "logout"],
    setup(_, { emit, expose }) {
      emitLogout = () => emit("logout")
      expose({ finishEditing: async () => true })
      return () => null
    },
  })
  app.component("LazyAccountSettings", { render: () => null })
  app.mount({ tag: "root", parent: null, children: [] })
  t.after(() => app.unmount())
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  assert.equal(authImports, 0, "auth client must not be imported during initial setup")
  assert.equal(signInMounts, 0, "LazyAccountSignIn must not mount when signed in")

  emitLogout()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()

  assert.equal(authImports, 1, "logout dynamically imports auth client on demand")
  assert.equal(signOuts, 1, "logout invokes signOut()")
  assert.equal(signInMounts, 1, "signing out reveals LazyAccountSignIn")
})
