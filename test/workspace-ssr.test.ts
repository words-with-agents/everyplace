import assert from "node:assert/strict"
import { mock, test } from "node:test"
import * as vueuse from "@vueuse/core"
import * as vue from "vue"
import * as actionPrompt from "../app/utils/action-prompt.ts"
import * as connectionCatalog from "../app/utils/connection-catalog.ts"
import * as connectionMigration from "../app/utils/connection-migration.ts"
import * as releases from "../app/utils/releases.ts"
import * as workspaceNavigation from "../app/utils/workspace-navigation.ts"
import * as chat from "../shared/chat.ts"
import * as connectionUrl from "../shared/connection-url.ts"
import * as skillFields from "../shared/skill-fields.ts"
import * as workspaceShared from "../shared/workspace.ts"
import type { Item } from "../shared/workspace.ts"
import * as workspaceRoutes from "../shared/workspace-routes.ts"
import { component, render } from "./vue-sfc.ts"

const connection = (index: number): Item => ({ id: `c${index}`, kind: "connection", name: `Service ${index}`, body: `https://service-${index}.example.test/mcp`, source: "", version: 1, updatedAt: 0 })
const slots = { render(this: vue.ComponentPublicInstance) { return this.$slots.default?.({ expanded: true, trigger: {} }) } }
const matrix = { props: ["rows"], render(this: vue.ComponentPublicInstance & { rows: unknown[] }) { return this.rows.map(row => this.$slots["row-head"]!({ row })) } }

/**
 * The page that the server sends for `path`, before any script runs in the browser. Nothing stops an interval on the
 * server, so one that started would keep the whole page in memory. With `polls`, the page is built for a browser.
 */
async function page(path: string, items: Item[], apps: { slug: string, accounts: string[] }[] = [], polls: number[] = []) {
  const route = { path, query: {} }
  const globals = {
    defineAsyncComponent: vue.defineAsyncComponent, nextTick: vue.nextTick, onBeforeUnmount: vue.onBeforeUnmount, onScopeDispose: vue.onScopeDispose, shallowRef: vue.shallowRef,
    useNuxtApp: () => ({}),
    useRoute: () => route,
    useRouter: () => ({ replace() {}, resolve: (to: { path: string }) => ({ href: to.path }) }),
    useRequestFetch: () => () => assert.fail("the page already has its data"),
    useColorMode: () => ({ value: "light", preference: "system" }),
    useEveryplaceSession: () => ({ data: vue.ref(null) }),
    useCookie: (_: string, options?: { default?: () => unknown }) => vue.ref(options?.default?.() ?? null),
    useState: () => vue.ref(false),
    useToast: () => ({ add() {} }),
    useNuxtData: () => ({ data: vue.ref(null) }),
    useAsyncData: async (key: string) => ({
      data: vue.shallowRef(key.startsWith("everyplace-workspaces-")
        ? { workspaces: [{ id: "ws", name: "Personal", logo: null, personal: true }], organizations: [], invitations: [] }
        : { id: "ws", name: "Personal", logo: null, personal: true, revision: 1, machines: [], modelRules: [], items, inventory: { version: 1, apps } }),
      refresh: async () => {}, error: vue.ref(null), status: vue.ref("success"),
    }),
    provideComputerScope: () => vue.ref(null),
  }
  const shared = { "~/utils/connection-catalog": connectionCatalog, "~/utils/connection-migration": connectionMigration, "~~/shared/chat": chat, "~~/shared/connection-url": connectionUrl }
  const Workspace = component("../Workspace.vue", globals, {
    "../../shared/workspace": workspaceShared,
    "../../shared/workspace-routes": workspaceRoutes,
    "../utils/action-prompt": actionPrompt,
    "../utils/releases": releases,
    "../utils/workspace-navigation": workspaceNavigation,
    "../utils/connection-catalog": connectionCatalog,
    "../utils/connection-migration": connectionMigration,
    "@vueuse/core": vueuse,
    "vite-hub/ui/primitive-rail": { PrimitiveRail: slots, PrimitiveRailGroup: slots, PrimitiveRailItem: slots },
    "./everyplace/ConnectionsView.vue": component("ConnectionsView.vue", globals, { ...shared, "./AgentMatrix.vue": matrix }),
    "./everyplace/PluginsView.vue": component("PluginsView.vue", globals, {
      ...shared,
      "../../../shared/workspace-routes": workspaceRoutes,
      "../../../shared/skill-fields": skillFields,
      "../../utils/connection-catalog": connectionCatalog,
      "../../utils/connection-migration": connectionMigration,
    }),
  }, true, !polls.length) as vue.Component
  const user = { id: "u", name: "Ada", email: "ada@example.test", image: null, emailVerified: true, views: ["home", "connections", "plugins", "skills", "instructions"] }
  const interval = mock.method(globalThis, "setInterval", () => 0)
  const html = await render({ render: () => vue.h(vue.Suspense, null, { default: () => vue.h(Workspace, { user, providers: null }) }) },
    Object.fromEntries(["NuxtLink", "UiTooltip", "UiDeferredMenu"].map(name => [name, slots]))).finally(() => interval.mock.restore())
  assert.deepEqual(interval.mock.calls.map(call => (call.arguments as unknown[])[1]), polls, `intervals started by ${path}`)
  return html.replace(/<!--.*?-->/g, "")
}

test("the server sends a profile's connections, with no empty state in their place", async () => {
  const html = await page("/connections", [connection(1), connection(2)], [{ slug: "sentry", accounts: [] }])
  assert.doesNotMatch(html, /No connections yet/)
  assert.match(html, /All connections<span class="everyplace-count">3<\/span>/)
  for (const name of ["Service 1", "Service 2", "Sentry"]) assert.ok(html.includes(`>${name}</span>`), name)
  assert.ok(html.includes("service-1.example.test"))
})

test("the server still says so when a profile has no connections", async () => {
  assert.match(await page("/connections", []), /No connections yet/)
  assert.match(await page("/plugins", []), /No connections yet/)
})

test("the library's connection count is right in the page that the server sends", async () => {
  const html = await page("/plugins", Array.from({ length: 300 }, (_, index) => connection(index)))
  assert.doesNotMatch(html, /No connections yet/)
  assert.match(html, /Connections<span class="everyplace-count max-sm:hidden">300<\/span>/)
  assert.equal(html.match(/>Service \d+<\/span>/g)?.length, 24, "the first page of cards")
})

test("the page asks for changes again in a browser, and starts no timer on the server", async () => {
  await page("/connections", [connection(1)], [], [20_000])
  for (const path of ["/connections", "/plugins", "/", "/doctor"]) await page(path, [connection(1)])
})
