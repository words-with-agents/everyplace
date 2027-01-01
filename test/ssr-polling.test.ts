import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { test } from "node:test"
import * as vue from "vue"
import { renderToString } from "vue/server-renderer"
import { load } from "./vue-setup.ts"

const machine = { id: "m1", name: "Studio", revision: 1, conflict: false, lastSeen: Date.now(), exclusions: [], overrides: [] }
const workspace = { id: "ws", name: "Personal", primaryMachineId: "m1", revision: 2, machines: [machine], items: [] }
const fetched = () => ({ data: vue.shallowRef(), error: vue.ref(null), status: vue.ref("success"), refresh: async () => {} })
const link = (status: object) => {
  const view = { id: "p1", label: "Studio", scopes: ["read", "drop"], status }
  return { useLinkMachines: () => ({
    machines: vue.ref([view]), ready: vue.ref(true), selectedId: vue.ref(), pairing: vue.ref(null), offer: vue.ref(null), networkAccess: vue.ref(null),
    load: async () => {}, request: async () => ({ result: { apps: [], computers: [] } }),
  }) }
}
const open = link({ state: "open" })
const nuxt = {
  useNuxtApp: () => ({ isHydrating: false }), useState: (_: string, init: () => Date) => vue.ref(init()),
  useLazyFetch: fetched, useFetch: fetched,
  useClock: () => vue.shallowRef(new Date()),
  useToast: () => ({ add() {} }),
  useComputerScope: () => vue.ref(""),
  useRuntimeConfig: () => ({ public: {} }),
  useRequestURL: () => new URL("https://everyplace.test"),
  injectHead: () => ({}), prioritizeText() {},
}

interface Poller {
  /** How often it runs in a browser, in ms. */
  every: number
  props?: object
  globals?: object
  /** Calls a composable, from a component's setup. */
  use?: (module: Record<string, (...args: unknown[]) => unknown>) => unknown
}
const view = { id: "p1", scopes: ["drop"], status: { state: "open" } }
const now = Date.now()
// Each one is in the state that makes it poll, so the browser case shows that the server case has something to stop.
const pollers: Record<string, Poller> = {
  "components/everyplace/TasksView.vue": { every: 30_000, props: { workspace } },
  "components/everyplace/HistoryView.vue": { every: 30_000, props: { workspace, teleproxy: true } },
  "components/everyplace/HomeView.vue": { every: 60_000, props: { workspace, views: ["teleproxy"] }, globals: { useComputerSessions: () => ({ recent: vue.ref([]), sessions: vue.ref([]), links: vue.ref(new Map()), loaded: vue.ref(true) }) } },
  "components/everyplace/TeleproxyView.vue": { every: 30_000, props: { workspace, refresh: async () => {} } },
  "components/everyplace/PairModal.vue": { every: 3000, props: { workspace, open: true } },
  "components/everyplace/FleetJobs.vue": { every: 1000, props: { workspace }, globals: { useComputerJobs: () => ({
    reports: vue.ref([{ machineId: "m1", reportedAt: now, liveCount: 1, queue: [{ submittedAt: now, startedAt: now }], recent: [], projects: [] }]),
    history: vue.ref([]), links: vue.ref(new Map()), loaded: vue.ref(true), status: vue.ref("success"), refresh() {},
  }) } },
  "components/everyplace/link/LinkMachines.vue": { every: 1000, globals: link({ state: "backoff", retryAt: now + 60_000 }) },
  "composables/useLinkRead.ts": { every: 5000, globals: open, use: module => module.useLinkRead!("jobs.read", () => ["m1"], { every: 5000 }) },
  "composables/useConnectedApps.ts": { every: 30_000, globals: open, use: module => module.useConnectedApps!(() => view) },
  "composables/useAgentTargets.ts": { every: 2500, use: module => module.useAgentTargets!(() => workspace, () => {}) },
  "composables/useClock.ts": { every: 15_000, use: module => module.useClock!(15_000) },
}

/** Server-renders the poller and returns the delay of every interval that it started. */
async function intervals(t: import("node:test").TestContext, path: string, { props = {}, globals, use }: Poller, server: boolean) {
  const module = await load<Record<string, never>>(path, { ...nuxt, ...globals }, server)
  const started = t.mock.method(globalThis, "setInterval", () => 0)
  try {
    const app = vue.createSSRApp(use ? { setup: () => { use(module) }, render: () => null } : { ...module.default as vue.ComponentOptions, render: () => null }, { ...props })
    app.config.warnHandler = () => {}
    await renderToString(app)
    return started.mock.calls.map(call => (call.arguments as unknown[])[1])
  } finally {
    started.mock.restore()
  }
}

for (const [path, poller] of Object.entries(pollers)) {
  test(`${path} polls in a browser and never on the server`, async (t) => {
    assert.deepEqual(await intervals(t, path, poller, false), [poller.every], "in a browser")
    assert.deepEqual(await intervals(t, path, poller, true), [], "on the server, where nothing stops it")
  })
}

test("every file that polls is covered here or in workspace-ssr.test.ts", () => {
  const app = new URL("../app/", import.meta.url)
  const polling = globSync("**/*.{ts,vue}", { cwd: app }).filter(path => /\b(?:useIntervalFn|setInterval|useTimeoutPoll)\(/.test(readFileSync(new URL(path, app), "utf8")))
  assert.deepEqual(polling.sort(), ["components/Workspace.vue", ...Object.keys(pollers)].sort())
})
