import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import type { Span } from "fleetlink/trace"
import * as computer from "../app/utils/computer.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import * as deliveries from "../app/utils/deliveries.ts"
import * as linkActivity from "../app/utils/link-activity.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import * as linkTrace from "../app/utils/link-trace.ts"
import * as quotaWindow from "../app/utils/quota-window.ts"
import * as accountSelection from "../shared/account-selection.ts"
import * as doctor from "../shared/doctor.ts"
import * as historyTypes from "../shared/history/types.ts"
import * as schedule from "../shared/schedule.ts"
import * as teleproxyShared from "../shared/teleproxy.ts"
import * as usageView from "../shared/usage-view.ts"
import * as workspaceShared from "../shared/workspace.ts"
import type { ComputerSession } from "../shared/computer-activity.ts"
import type { MachineJobs } from "../shared/jobs.ts"
import type { ProxyAccount } from "../shared/teleproxy.ts"
import type { Machine, WorkspaceDetail } from "../shared/workspace.ts"

const readApp = (rel: string) => readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")

function compileSfc(rel: string, prelude: string, inlineTemplate = false) {
  const source = readApp(rel)
  const filename = rel.split("/").pop() ?? "Component.vue"
  const descriptor = parse(source, { filename }).descriptor
  const compiled = compileScript(descriptor, { id: filename, inlineTemplate })
  return transformSync(`${prelude}${compiled.content}`, {
    loader: "ts",
    format: "cjs",
    supported: { "dynamic-import": false },
  }).code
}

function makeMachine(id: string, extra: Partial<Machine> = {}): Machine {
  return {
    id,
    name: `Machine ${id}`,
    icon: null,
    lastSeen: 1_000_000,
    revision: 5,
    skillsOnly: false,
    skillFiles: true,
    skillTargets: true,
    connectionTargets: true,
    conflict: false,
    diskFree: 50 * 1024 ** 3,
    memoryFree: 8 * 1024 ** 3,
    sharesJobs: false,
    exclusions: [],
    overrides: [],
    ...extra,
  }
}

function makeWorkspace(extra: Partial<WorkspaceDetail> = {}): WorkspaceDetail {
  return {
    id: "ws_1",
    name: "Personal",
    logo: null,
    personal: true,
    revision: 5,
    primaryMachineId: "mc_1",
    agentAccess: "off",
    shareSessions: false,
    machines: [makeMachine("mc_1")],
    items: [],
    modelRules: [],
    ...extra,
  }
}

function makeAccount(id: string, name: string, left = 80, at = 1_766_000_000_000): ProxyAccount {
  return {
    id,
    name,
    provider: "codex",
    state: "ready",
    checkedAt: at,
    session: { left, renews: at + 3_600_000 },
    week: { left, renews: at + 86_400_000 },
    models: [],
    plan: "plus",
    credits: 2,
    creditKind: "Weekly",
    creditExpiries: [at + 86_400_000],
    eligible: true,
    activity: [],
  }
}

function makeSpan(extra: Partial<Span> & Pick<Span, "spanId" | "startMs" | "endMs">): Span {
  return {
    traceId: "tr_1",
    parentId: null,
    name: `op.${extra.spanId}`,
    hop: "client",
    code: "ok",
    ...extra,
  }
}

test("Workspace expires 4s Doctor polling at 90s even when applyWorkspacePoll keeps the same ref, and pauses while hidden", async (t) => {
  const code = compileSfc(
    "components/Workspace.vue",
    `import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from "vue";\n`,
  )

  let nowMs = 10_000_000
  const origDateNow = Date.now
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  Date.now = () => nowMs
  const scheduled = new Map<number, { cb: () => void; delay: number; at: number }>()
  let nextTimerId = 1
  Object.assign(globalThis, {
    setTimeout(cb: () => void, delay = 0) {
      const id = nextTimerId++
      scheduled.set(id, { cb, delay, at: nowMs + delay })
      return id
    },
    clearTimeout(id: number) {
      scheduled.delete(id)
    },
  })
  t.after(() => {
    Date.now = origDateNow
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const route = vue.reactive({ path: "/doctor", query: {} as Record<string, string | undefined> })
  let pollActive = false
  let pollCb: (() => void) | null = null
  let pollMsGetter: (() => number) | vue.Ref<number> | null = null
  const currentPollMs = () => typeof pollMsGetter === "function" ? pollMsGetter() : vue.unref(pollMsGetter) ?? 0

  const detail = vue.shallowRef<WorkspaceDetail | null>(makeWorkspace({
    machines: [
      makeMachine("mc_1", { doctor: { id: "dc_1", requestedAt: nowMs, result: null } }),
      makeMachine("mc_2", { doctor: { id: "dc_2", requestedAt: nowMs + 20_000, result: null } }),
    ],
  }))
  const detailStatus = vue.ref<"idle" | "pending" | "success" | "error">("success")
  let refreshCount = 0

  interface WorkspaceState {
    checking: vue.ComputedRef<boolean>
    pollIntervalMs: vue.ComputedRef<number>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => Promise<WorkspaceState> } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        useDocumentVisibility: () => visibility,
        useEventListener() {},
        useMediaQuery: () => vue.ref(true),
        useIntervalFn(cb: () => void, ms: vue.Ref<number> | (() => number), opts?: { immediate?: boolean }) {
          pollCb = cb
          pollMsGetter = ms
          pollActive = opts?.immediate ?? true
          return {
            pause() { pollActive = false },
            resume() { pollActive = true },
          }
        },
      }
    }
    if (name === "../../shared/workspace") return workspaceShared
    if (name === "../../shared/workspace-routes") return { workspaceView: (path: string) => path.replace(/^\//, "") || "home" }
    if (name === "vite-hub/ui/primitive-rail") return { PrimitiveRail: stub, PrimitiveRailGroup: stub, PrimitiveRailItem: stub }
    if (name === "../utils/releases") return { hasNewRelease: () => false, latestRelease: { version: "1.0.0" } }
    if (name === "../utils/action-prompt") return { resolvePromptItemId: () => undefined }
    if (name === "../utils/workspace-navigation") return { linkedTargetId: () => undefined, navigateWorkspace: async () => {}, openOrganizationRoute: async () => {}, openWorkspaceItem: async () => false, replaceWithCreatedSkill: async () => {}, workspaceDestination: () => ({ path: "/" }) }
    if (name === "../utils/connection-catalog") return { connectionCatalog: (x: unknown) => x }
    if (name === "../utils/connection-migration") return { connectionRows: () => [], indexCatalog: () => [], inventoryDisplay: () => [] }
    return stub
  }

  new Function(
    "require", "module", "useNuxtApp", "useRequestFetch", "useColorMode", "useRoute", "useRouter", "useCookie",
    "useState", "useNuxtData", "useAsyncData", "provideComputerScope", "useFetch", "navigateTo", "reloadNuxtApp",
    "useEveryplaceSession", code,
  )(
    load,
    mod,
    () => ({}),
    () => async () => ({}),
    () => vue.ref("light"),
    () => route,
    () => ({ replace: async () => {}, resolve: () => ({ href: "/" }) }),
    (_name: string, opts?: { default?: () => unknown }) => vue.ref(opts?.default ? opts.default() : null),
    () => vue.ref(false),
    () => ({ data: detail }),
    async (key: string) => {
      if (key.startsWith("everyplace-workspaces-")) {
        return {
          data: vue.ref({ workspaces: [{ id: "ws_1", name: "Personal", logo: null, personal: true }], organizations: [], invitations: [] }),
          refresh: async () => {},
        }
      }
      return {
        data: detail,
        status: detailStatus,
        error: vue.ref(null),
        refresh: async () => {
          refreshCount++
          // Simulate applyWorkspacePoll keeping the exact same WorkspaceDetail reference on an offline computer.
          detail.value = workspaceShared.applyWorkspacePoll(detail.value!, {
            ...detail.value!,
            items: null,
            machines: detail.value!.machines.map(m => ({ ...m, icon: undefined, setup: undefined, doctor: undefined, modelReport: undefined, agentFiles: undefined, tailscale: undefined, exclusions: undefined, overrides: undefined })),
          })
        },
      }
    },
    () => vue.ref(""),
    () => ({ data: vue.ref(null), status: vue.ref("idle"), execute: async () => {} }),
    () => {},
    () => {},
    () => ({ data: vue.ref(null) }),
  )

  const Comp = mod.exports.default!
  const child = vue.ref<{ $?: { setupState?: WorkspaceState } } | null>(null)
  const renderer = vue.createRenderer({
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    setText() {},
    setElementText() {},
    patchProp() {},
    insert() {},
    remove() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const app = renderer.createApp({
    setup() {
      return () => vue.h(vue.Suspense, null, {
        default: () => vue.h(Comp, {
          ref: child,
          user: { id: "u1", name: "Maxi", email: "m@x.test", emailVerified: true, views: ["home", "doctor"] },
          providers: null,
        }),
      })
    },
  })
  app.config.warnHandler = () => {}
  app.mount({})
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    app.unmount()
  }
  t.after(unmount)
  await new Promise(resolve => origSetTimeout(resolve, 0))
  await vue.nextTick()
  const state = child.value!.$!.setupState!

  assert.equal(vue.unref(state.checking), true)
  assert.equal(currentPollMs(), 4000)
  assert.equal(pollActive, true)
  assert.equal(scheduled.size, 1, "schedules one-shot timer for earliest 90s expiry")
  const [firstId, firstTimer] = [...scheduled.entries()][0]!
  assert.equal(firstTimer.delay, 90_000)

  // Simulate an unchanged poll tick — detail ref stays identical, checking stays true until expiry.
  const detailRefBefore = detail.value
  pollCb?.()
  assert.equal(refreshCount, 1)
  assert.equal(detail.value, detailRefBefore, "applyWorkspacePoll preserves identical ref")

  // Simulate 1ms early setTimeout jitter: timer fires at 89,999ms, reschedules for 1ms instead of sticking!
  nowMs += 89_999
  scheduled.delete(firstId)
  firstTimer.cb()
  await vue.nextTick()
  assert.equal(vue.unref(state.checking), true)
  assert.equal(scheduled.size, 1, "early timer jitter reschedules remaining 1ms")
  const [retryId, retryTimer] = [...scheduled.entries()][0]!
  assert.equal(retryTimer.delay, 1)

  // At 90,000ms mc_1 expires, mc_2 still has 20,000ms left -> checking stays true, schedules mc_2 expiry!
  nowMs += 1
  scheduled.delete(retryId)
  retryTimer.cb()
  await vue.nextTick()
  assert.equal(vue.unref(state.checking), true, "second machine still within 90s window")
  assert.equal(scheduled.size, 1)
  const [secondId, secondTimer] = [...scheduled.entries()][0]!
  assert.equal(secondTimer.delay, 20_000)

  // At 110,000ms mc_2 expires -> checking flips to false and interval drops from 4s to 20s even with identical detail ref!
  nowMs += 20_000
  scheduled.delete(secondId)
  secondTimer.cb()
  await vue.nextTick()
  assert.equal(vue.unref(state.checking), false, "checking flips to false after 90s even when workspace ref never changed")
  assert.equal(currentPollMs(), 20_000, "polling backs off from 4s to 20s")
  assert.equal(scheduled.size, 0, "no leftover timers once expired")

  // Trigger a fresh poll right before hiding, then return within 20s -> must NOT trigger extra refresh.
  pollCb?.()
  assert.equal(refreshCount, 2)
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(pollActive, false, "pauses interval when hidden")

  nowMs += 5000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(pollActive, true)
  assert.equal(refreshCount, 2, "returning within 20s skips redundant refresh")

  // Returning after >= 20s triggers one refresh (unless status === 'pending').
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 25_000
  detailStatus.value = "pending"
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCount, 2, "guards against pending status on visible return")

  detailStatus.value = "success"
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 25_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCount, 3, "stale visible return triggers one refresh")

  // Unmounting cleans up any pending doctor timer.
  detail.value = makeWorkspace({
    machines: [makeMachine("mc_1", { doctor: { id: "dc_3", requestedAt: nowMs, result: null } })],
  })
  await vue.nextTick()
  assert.equal(scheduled.size, 1)
  unmount()
  assert.equal(scheduled.size, 0, "unmount clears doctor expiry timer")
})

test("HomeView pauses 60s poll when hidden or !teleproxy, refreshes when stale, and stabilizes accounts by (machineId, snapshot)", async (t) => {
  const code = compileSfc(
    "components/everyplace/HomeView.vue",
    `import { computed, defineAsyncComponent, ref, watch } from "vue";\n`,
  )

  let nowMs = 1_766_000_100_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const teleproxyStatus = vue.ref<"idle" | "pending" | "success" | "error">("success")
  let pollActive = false
  let pollMs = 0
  let refreshCalls = 0
  const teleproxyData = vue.shallowRef<{ report?: { machineId: string; snapshot: string; accounts: ProxyAccount[] } }>({
    report: { machineId: "mc_1", snapshot: "snap-1", accounts: [makeAccount("a".repeat(32), "Alpha", 80, nowMs)] },
  })

  interface HomeState {
    accounts: vue.ComputedRef<ProxyAccount[]>
    quotaRows: vue.ComputedRef<unknown[]>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => HomeState } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        formatTimeAgo: () => "",
        useDocumentVisibility: () => visibility,
        useIntervalFn(_cb: () => void, ms: number, opts?: { immediate?: boolean }) {
          pollMs = ms
          pollActive = opts?.immediate ?? true
          return {
            pause() { pollActive = false },
            resume() { pollActive = true },
          }
        },
      }
    }
    if (name === "../../../shared/doctor") return doctor
    if (name === "../../utils/computer") return computer
    if (name === "../../utils/computer-sessions") return computerSessions
    if (name === "../../utils/quota-window") return quotaWindow
    if (name === "../../../shared/teleproxy" || name === "../../../shared/teleproxy-quota") return teleproxyShared
    return stub
  }

  new Function(
    "require", "module", "useRuntimeConfig", "useClock", "useComputerScope", "useComputerSessions", "useLazyFetch",
    code,
  )(
    load,
    mod,
    () => ({ public: { everyplaceBuilt: 0 } }),
    () => vue.ref(new Date(nowMs)),
    () => vue.ref(""),
    () => ({ sessions: vue.ref([]), links: vue.ref(new Map()) }),
    () => ({ data: teleproxyData, status: teleproxyStatus, refresh: async () => { refreshCalls++ } }),
  )

  const props = vue.reactive({ workspace: makeWorkspace(), views: ["home", "teleproxy"] as const })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup(props, { emit() {}, expose() {} }))!
  await vue.nextTick()

  assert.equal(pollMs, 60_000)
  assert.equal(pollActive, true)

  // Unchanged snapshot returns the exact same accounts and quotaRows refs!
  const accountsBefore = state.accounts.value
  const quotaRowsBefore = state.quotaRows.value
  teleproxyData.value = {
    report: { machineId: "mc_1", snapshot: "snap-1", accounts: [makeAccount("a".repeat(32), "Alpha", 80, nowMs)] },
  }
  await vue.nextTick()
  assert.equal(state.accounts.value, accountsBefore, "unchanged (machineId, snapshot) keeps accounts ref")
  assert.equal(state.quotaRows.value, quotaRowsBefore, "quotaRows stays stable on unchanged snapshot")

  // New snapshot updates accounts ref immediately.
  teleproxyData.value = {
    report: { machineId: "mc_1", snapshot: "snap-2", accounts: [makeAccount("a".repeat(32), "Alpha", 70, nowMs)] },
  }
  await vue.nextTick()
  assert.notEqual(state.accounts.value, accountsBefore, "new snapshot produces new accounts ref")

  // Hidden tab pauses; fresh return skips; stale return refreshes unless pending.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(pollActive, false)

  nowMs += 10_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(pollActive, true)
  assert.equal(refreshCalls, 0)

  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 65_000
  teleproxyStatus.value = "pending"
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCalls, 0, "pending status blocks duplicate refresh")

  teleproxyStatus.value = "success"
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 65_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCalls, 1, "stale return refreshes once")

  // Disabling teleproxy view pauses polling immediately.
  props.views = ["home"] as unknown as readonly ["home", "teleproxy"]
  await vue.nextTick()
  assert.equal(pollActive, false, "pauses poll when !teleproxy")
})

test("TeleproxyView pauses dynamic 30s/3s poll when hidden or !primary and stabilizes accounts while keeping reset/updatedAt reactive", async (t) => {
  const code = compileSfc(
    "components/everyplace/TeleproxyView.vue",
    `import { computed, defineAsyncComponent, ref, watch } from "vue";\n`,
  )

  let nowMs = 1_766_000_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const fetchStatus = vue.ref<"idle" | "pending" | "success" | "error">("success")
  let pollActive = false
  let pollMsRef: vue.Ref<number> | null = null
  let reloadCalls = 0

  type ResetState = { id: string; account: string; requestedAt: number; state: "queued" | "running" | "applied" | "not_applied" | "unconfirmed" }
  const fetchData = vue.shallowRef<{
    report?: { machineId: string; snapshot: string; updatedAt: number; reset: ResetState | null; accounts: ProxyAccount[] }
    hasReader?: boolean
  }>({
    report: {
      machineId: "mc_1",
      snapshot: "snap-1",
      updatedAt: nowMs - 10_000,
      reset: null,
      accounts: [makeAccount("a".repeat(32), "Alpha", 60, nowMs)],
    },
    hasReader: false,
  })

  interface TeleproxyState {
    accounts: vue.ComputedRef<ProxyAccount[]>
    groups: vue.ComputedRef<{ rows: { quota: ProxyAccount["session"] }[] }[]>
    reset: vue.ComputedRef<ResetState | null | undefined>
    checked: vue.ComputedRef<string>
    pending: vue.ComputedRef<boolean | undefined>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => TeleproxyState } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        formatTimeAgo: (d: Date) => `at:${d.getTime()}`,
        useDocumentVisibility: () => visibility,
        useIntervalFn(_cb: () => void, ms: vue.Ref<number>, opts?: { immediate?: boolean }) {
          pollMsRef = ms
          pollActive = opts?.immediate ?? true
          return {
            pause() { pollActive = false },
            resume() { pollActive = true },
          }
        },
      }
    }
    if (name === "../../../shared/account-selection") return accountSelection
    if (name === "../../../shared/teleproxy" || name === "../../../shared/teleproxy-quota") return teleproxyShared
    if (name === "../../../shared/usage-view") return usageView
    if (name === "../../utils/quota-window") return quotaWindow
    return stub
  }

  new Function("require", "module", "useFetch", "useClock", "useToast", "$fetch", code)(
    load,
    mod,
    () => ({ data: fetchData, error: vue.ref(null), status: fetchStatus, refresh: async () => { reloadCalls++ } }),
    () => vue.ref(new Date(nowMs)),
    () => ({ add() {} }),
    async () => ({}),
  )

  const props = vue.reactive({ workspace: makeWorkspace(), refresh: async () => {} })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup(props, { emit() {}, expose() {} }))!
  await vue.nextTick()

  assert.equal(pollActive, true)
  assert.equal(pollMsRef!.value, 30_000)

  const initialAccounts = state.accounts.value
  const initialGroups = state.groups.value
  const left = vue.computed(() => initialGroups[0]!.rows[0]!.quota?.left)
  assert.equal(left.value, 60)

  // Unchanged (machineId, snapshot) with updated reset and updatedAt keeps accounts & groups refs stable while reset/checked react!
  nowMs += 5000
  fetchData.value = {
    report: {
      machineId: "mc_1",
      snapshot: "snap-1",
      updatedAt: nowMs,
      reset: { id: "r1", account: "a".repeat(32), requestedAt: nowMs, state: "queued" },
      accounts: [makeAccount("a".repeat(32), "Alpha", 60, nowMs)],
    },
    hasReader: false,
  }
  await vue.nextTick()

  assert.equal(state.accounts.value, initialAccounts, "same (machineId, snapshot) preserves accounts ref")
  assert.equal(state.groups.value, initialGroups, "downstream groups does not rebuild on unchanged snapshot")
  assert.equal(state.reset.value?.state, "queued", "reset updates reactively despite stable accounts")
  assert.equal(state.checked.value, `at:${nowMs}`, "updatedAt/checked updates reactively")
  assert.equal(pollMsRef!.value, 3000, "pending reset switches interval to 3s")

  // Hiding pauses; returning after >= 3s refreshes once (unless pending status).
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(pollActive, false)

  nowMs += 4000
  fetchStatus.value = "pending"
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(reloadCalls, 0, "pending fetch blocks duplicate reload")

  fetchStatus.value = "success"
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 4000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(reloadCalls, 1)

  // The same snapshot can become stale while polling.
  nowMs += 360_000
  fetchData.value = { ...fetchData.value }
  await vue.nextTick()
  assert.equal(state.groups.value, initialGroups)
  assert.equal(left.value, undefined)

  // Clearing primary computer pauses polling immediately.
  props.workspace = makeWorkspace({ primaryMachineId: null })
  await vue.nextTick()
  assert.equal(pollActive, false, "pauses polling when !primary")
})

test("TasksView pauses 30s poll when hidden or editing and refreshes when stale on return", async (t) => {
  const code = compileSfc(
    "components/everyplace/TasksView.vue",
    `import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from "vue";\n`,
  )

  let nowMs = 2_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const fetchStatus = vue.ref<"idle" | "pending" | "success" | "error">("success")
  let pollActive = false
  let pollMs = 0
  let refreshCalls = 0

  interface TasksState {
    editing: vue.Ref<{ mode: string } | undefined>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => TasksState } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        formatTimeAgo: () => "",
        useDocumentVisibility: () => visibility,
        useIntervalFn(_cb: () => void, ms: number, opts?: { immediate?: boolean }) {
          pollMs = ms
          pollActive = opts?.immediate ?? true
          return {
            pause() { pollActive = false },
            resume() { pollActive = true },
          }
        },
      }
    }
    if (name === "../../../shared/schedule") return schedule
    if (name === "../../../shared/usage-view") return usageView
    if (name === "../../utils/deliveries") return deliveries
    return stub
  }

  new Function("require", "module", "useLazyFetch", "useToast", "useClock", "$fetch", code)(
    load,
    mod,
    () => ({ data: vue.ref({ tasks: [] }), error: vue.ref(null), status: fetchStatus, refresh: async () => { refreshCalls++ } }),
    () => ({ add() {} }),
    () => vue.ref(new Date(nowMs)),
    async () => ({}),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup({ workspace: makeWorkspace() }, { expose() {} }))!
  await vue.nextTick()

  assert.equal(pollMs, 30_000)
  assert.equal(pollActive, true)

  // Opening editor pauses poll.
  state.editing.value = { mode: "new" }
  await vue.nextTick()
  assert.equal(pollActive, false, "pauses poll while editing")

  // Hidden -> visible while editing stays paused and does not refresh.
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 40_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(pollActive, false)
  assert.equal(refreshCalls, 0)

  // Closing editor resumes poll; hidden -> visible after 30s refreshes once (guarded by status).
  state.editing.value = undefined
  await vue.nextTick()
  assert.equal(pollActive, true)

  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(pollActive, false)
  nowMs += 35_000
  fetchStatus.value = "pending"
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCalls, 0, "pending status blocks refresh")

  fetchStatus.value = "success"
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 35_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(refreshCalls, 1)
})

test("HistoryView pauses 30s poll when hidden or !live and refreshes on visible return when stale", async (t) => {
  const code = compileSfc(
    "components/everyplace/HistoryView.vue",
    `import { computed, ref, useTemplateRef, watch } from "vue";\n`,
  )

  let nowMs = 3_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  let pollActive = false
  let pollMs = 0
  let historyRefreshCalls = 0
  const historyListRef = vue.ref({
    paged: false,
    status: "success" as "pending" | "success" | "error",
    entries: [],
    refresh: async () => { historyRefreshCalls++ },
  })

  interface HistoryState {
    paused: vue.Ref<boolean>
    to: vue.Ref<string>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => HistoryState } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return { ...vue, useTemplateRef: () => historyListRef }
    if (name === "@vueuse/core") {
      return {
        refDebounced: (r: vue.Ref<string>) => r,
        useDocumentVisibility: () => visibility,
        useIntervalFn(_cb: () => void, ms: number, opts?: { immediate?: boolean }) {
          pollMs = ms
          pollActive = opts?.immediate ?? true
          return {
            pause() { pollActive = false },
            resume() { pollActive = true },
          }
        },
      }
    }
    if (name === "../../../shared/history/types") return historyTypes
    return stub
  }

  new Function("require", "module", "useComputerScope", code)(load, mod, () => vue.ref(""))

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup({ workspace: makeWorkspace(), teleproxy: true }, { emit() {}, expose() {} }))!
  await vue.nextTick()

  assert.equal(pollMs, 30_000)
  assert.equal(pollActive, true)

  // Pausing live mode stops interval.
  state.paused.value = true
  await vue.nextTick()
  assert.equal(pollActive, false)

  state.paused.value = false
  await vue.nextTick()
  assert.equal(pollActive, true)

  // Setting a `to` date stops interval.
  state.to.value = "2026-12-01"
  await vue.nextTick()
  assert.equal(pollActive, false)

  state.to.value = ""
  await vue.nextTick()
  assert.equal(pollActive, true)

  // Hidden pauses; fresh return skips; stale return refreshes once unless pending.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(pollActive, false)

  nowMs += 10_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(historyRefreshCalls, 0)

  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 35_000
  historyListRef.value = { ...historyListRef.value, status: "pending" }
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(historyRefreshCalls, 0, "pending status blocks refresh")

  historyListRef.value = { ...historyListRef.value, status: "success" }
  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 35_000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(historyRefreshCalls, 1)
})

test("useComputerSessions preserves ref on unchanged 5s polls and updates on scalar or question mutations", async (t) => {
  const source = readApp("composables/useComputerSessions.ts")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })

  const baseSession = (): Omit<ComputerSession, "machineId"> => ({
    id: "s1",
    agent: "claude",
    project: "everyplace",
    title: "Optimize web",
    branch: "main",
    startedAt: 1000,
    updatedAt: 2000,
    status: "waiting",
    question: { text: "Proceed?", choices: ["Yes", "No"], expiresAt: 90_000 },
  })
  const live = vue.shallowRef([{ id: "link_1", answer: { computers: ["mc_1"], sessions: [baseSession()], checkedAt: 2000 } }])
  const mod: { exports: { useComputerSessions?: (ids: () => string[]) => { sessions: vue.ComputedRef<ComputerSession[]> } } } = { exports: {} }
  const load = (name: string) => {
    if (name === "../utils/link-sessions") return linkSessions
    if (name === "../utils/link-activity") return linkActivity
    return {}
  }

  new Function("require", "module", "computed", "useLinkRead", code)(
    load,
    mod,
    vue.computed,
    () => ({
      link: { request: async () => ({ result: {} }) },
      hosts: vue.ref([]),
      live,
      links: vue.ref(new Map()),
      loaded: vue.ref(true),
      failures: vue.ref([]),
      refresh: async () => {},
    }),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const { sessions } = scope.run(() => mod.exports.useComputerSessions!(() => ["mc_1"]))!
  const initial = sessions.value
  assert.equal(initial.length, 1)

  // Unchanged poll with brand-new objects keeps identical array ref!
  live.value = [{ id: "link_1", answer: { computers: ["mc_1"], sessions: [baseSession()], checkedAt: 7000 } }]
  assert.equal(sessions.value, initial, "unchanged poll preserves exact sessions ref")

  // Mutating question.text produces a new ref.
  live.value = [{
    id: "link_1",
    answer: {
      computers: ["mc_1"],
      sessions: [{ ...baseSession(), question: { text: "Really proceed?", choices: ["Yes", "No"], expiresAt: 90_000 } }],
      checkedAt: 12_000,
    },
  }]
  const afterText = sessions.value
  assert.notEqual(afterText, initial, "question.text mutation updates ref")

  // Mutating question.choices produces a new ref.
  live.value = [{
    id: "link_1",
    answer: {
      computers: ["mc_1"],
      sessions: [{ ...baseSession(), question: { text: "Really proceed?", choices: ["Yes", "Cancel"], expiresAt: 90_000 } }],
      checkedAt: 17_000,
    },
  }]
  const afterChoices = sessions.value
  assert.notEqual(afterChoices, afterText, "question.choices mutation updates ref")

  // Mutating question.expiresAt produces a new ref.
  live.value = [{
    id: "link_1",
    answer: {
      computers: ["mc_1"],
      sessions: [{ ...baseSession(), question: { text: "Really proceed?", choices: ["Yes", "Cancel"], expiresAt: 120_000 } }],
      checkedAt: 22_000,
    },
  }]
  const afterExpires = sessions.value
  assert.notEqual(afterExpires, afterChoices, "question.expiresAt mutation updates ref")

  // Removing question produces a new ref.
  const { question: _q, ...noQuestion } = baseSession()
  live.value = [{ id: "link_1", answer: { computers: ["mc_1"], sessions: [noQuestion], checkedAt: 27_000 } }]
  assert.notEqual(sessions.value, afterExpires, "removing question updates ref")
})

test("useComputerJobs preserves ref on unchanged 15s polls and updates on report changes", async (t) => {
  const source = readApp("composables/useComputerJobs.ts")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })

  const baseReport = (): Omit<MachineJobs, "machineId"> => ({
    reportedAt: 5000,
    liveCount: 1,
    queue: [{ project: "everyplace", lane: "heavy", submittedAt: 4000, startedAt: 4100, remote: false, estimateMs: 10_000 }],
    recent: [{ project: "everyplace", lane: "light", submittedAt: 1000, startedAt: 1100, endedAt: 2000, runMs: 900, remote: false, failed: false, retried: false }],
    days: [{ day: "2026-12-27", lane: "heavy", count: 3, waitMs: 500, runMs: 3000, waitedLonger: 0, failed: 0, retried: 0, remote: 0, neverStarted: 0 }],
    projects: [{ project: "everyplace", count: 3, waitMs: 500, runMs: 3000 }],
  })
  const live = vue.shallowRef([{ id: "link_1", answer: { computers: ["mc_1"], report: baseReport() } }])
  const mod: { exports: { useComputerJobs?: (ids: () => string[]) => { reports: vue.ComputedRef<MachineJobs[]>; history: vue.ComputedRef<Pick<MachineJobs, "recent" | "days" | "projects" | "machineId">[]> } } } = { exports: {} }

  new Function("require", "module", "computed", "useLinkRead", code)(
    (name: string) => name === "../utils/link-sessions" ? linkSessions : {},
    mod,
    vue.computed,
    () => ({
      live,
      links: vue.ref(new Map()),
      loaded: vue.ref(true),
      status: vue.ref("success"),
      refresh: async () => {},
    }),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const { reports, history } = scope.run(() => mod.exports.useComputerJobs!(() => ["mc_1"]))!
  const initial = reports.value
  assert.equal(initial.length, 1)

  // Identical payload with fresh object references keeps exact reports array ref.
  live.value = [{ id: "link_1", answer: { computers: ["mc_1"], report: baseReport() } }]
  assert.equal(reports.value, initial, "unchanged jobs.report preserves exact reports ref")

  const aggregate = vue.computed(() => history.value.flatMap(report => report.projects))
  const projects = aggregate.value
  // Each successful poll advances reportedAt, even when no jobs changed.
  live.value = [{ id: "link_1", answer: { computers: ["mc_1"], report: { ...baseReport(), reportedAt: 20_000 } } }]
  const afterTime = reports.value
  assert.notEqual(afterTime, initial)
  assert.equal(afterTime[0]!.reportedAt, 20_000)
  assert.equal(aggregate.value, projects)

  live.value = [{
    id: "link_1",
    answer: {
      computers: ["mc_1"],
      report: { ...baseReport(), reportedAt: 20_000, queue: [] },
    },
  }]
  assert.notEqual(reports.value, afterTime)
  assert.equal(aggregate.value, projects)

  const changed = baseReport()
  changed.projects[0]!.count++
  live.value = [{ id: "link_1", answer: { computers: ["mc_1"], report: changed } }]
  assert.equal(aggregate.value[0]!.count, 4)
})

test("ComputerActions stabilizes unchanged polls and computes single-pass cards in exact order", async (t) => {
  const code = compileSfc("components/everyplace/ComputerActions.vue", `import { computed, nextTick, ref, useTemplateRef, watch } from "vue";\n`)
  const makeActions = (outcome = "ok") => ({
    answer: {
      computers: ["mc_1"],
      more: false,
      checkedAt: 10_000,
      actions: [
        { id: "a3", at: 300, kind: "revive", actor: "system", subjectKind: "session", subject: "s3", outcome: "failed" },
        { id: "a2", at: 200, kind: "park", actor: "system", subjectKind: "session", subject: "s2", outcome },
        { id: "a1", at: 100, kind: "revive", actor: "system", subjectKind: "session", subject: "s1", outcome: "ok" },
      ],
    },
  })

  const live = vue.shallowRef([makeActions()])
  interface ActionsState {
    rows: vue.ComputedRef<linkSessions.ComputerAction[]>
    cards: vue.ComputedRef<{ id: string; count: number; failed: number }[]>
    kinds: vue.ComputedRef<string[]>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => ActionsState } } } = { exports: {} }
  new Function("require", "module", "useLinkRead", code)(
    (name: string) => name === "vue" ? vue : name === "../../utils/link-sessions" ? linkSessions : {},
    mod,
    () => ({ live, links: vue.ref(new Map()), loaded: vue.ref(true), status: vue.ref("success"), refresh: async () => {} }),
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup({ workspace: makeWorkspace() }, { expose() {} }))!

  const initialRows = state.rows.value
  const initialCards = state.cards.value
  assert.deepEqual(initialCards, [
    { id: "revive", count: 2, failed: 1 },
    { id: "park", count: 1, failed: 0 },
  ])
  assert.deepEqual(state.kinds.value, ["revive", "park"])

  // Unchanged poll keeps exact rows and cards refs!
  live.value = [makeActions()]
  assert.equal(state.rows.value, initialRows, "unchanged actions poll preserves rows ref")
  assert.equal(state.cards.value, initialCards, "cards stays stable on unchanged actions poll")

  // Outcome change updates rows and card failed count.
  live.value = [makeActions("failed")]
  assert.notEqual(state.rows.value, initialRows)
  assert.deepEqual(state.cards.value, [
    { id: "revive", count: 2, failed: 1 },
    { id: "park", count: 1, failed: 1 },
  ])
})

test("ComputerActivity pre-builds lowercase search index lazily and matches all fields", async (t) => {
  const code = compileSfc("components/everyplace/ComputerActivity.vue", `import { computed, ref, watch } from "vue";\n`)
  const nowMs = Date.parse("2026-12-27T12:00:00Z")
  const sessions: ComputerSession[] = [
    { id: "1", machineId: "mc_1", agent: "claude", project: "Everyplace", title: "Fix Doctor Poll", branch: "perf/web", startedAt: nowMs - 60_000, updatedAt: nowMs - 10_000, status: "running" },
    { id: "2", machineId: "mc_2", agent: "codex", project: "Drop", title: "Canvas Export", branch: "feat/svg", startedAt: nowMs - 120_000, updatedAt: nowMs - 20_000, status: "done" },
  ]
  const ws = makeWorkspace({
    machines: [makeMachine("mc_1", { name: "Slimbook" }), makeMachine("mc_2", { name: "MacMini" })],
  })

  interface ActivityState {
    query: vue.Ref<string>
    matches: vue.ComputedRef<ComputerSession[]>
    searchText: vue.ComputedRef<Map<ComputerSession, string>>
  }
  const mod: { exports: { default?: { setup: (props: object, ctx: object) => ActivityState } } } = { exports: {} }
  const stub = { render: () => null }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "../../../shared/usage-view") return usageView
    if (name === "../../utils/computer-sessions") return computerSessions
    return stub
  }
  new Function("require", "module", "useToast", "useClock", "useComputerColor", code)(
    load,
    mod,
    () => ({ add() {} }),
    () => vue.ref(new Date(nowMs)),
    () => () => "#000",
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup({
    workspace: ws,
    machine: null,
    sessions,
    links: new Map([["mc_1", "live"], ["mc_2", "live"]]),
    canSend: () => true,
    answer: async () => {},
    tab: "sessions",
    needsInput: false,
  }, { emit() {}, expose() {} }))!

  assert.equal(state.matches.value.length, 2)
  state.query.value = "doctor"
  const indexRef = state.searchText.value
  assert.deepEqual(state.matches.value.map(s => s.id), ["1"])

  // Typing more queries reuses the exact same pre-built Map without rebuilding it.
  for (const [q, expected] of [
    ["drop", ["2"]],
    ["feat/svg", ["2"]],
    ["slimbook", ["1"]],
    ["claude code", ["1"]],
    ["codex", ["2"]],
  ] as const) {
    state.query.value = q
    assert.deepEqual(state.matches.value.map(s => s.id), expected, `query="${q}"`)
    assert.equal(state.searchText.value, indexRef, "searchText Map stays cached across keystrokes")
  }
})

// Original O(S^2) reference functions for link-trace parity checks.
function refTimeline(spans: readonly linkTrace.SidedSpan[]) {
  if (!spans.length) return { start: 0, total: 0, rows: [] as linkTrace.TimelineRow[] }
  let start = spans[0]!.startMs
  let end = spans[0]!.endMs
  for (const s of spans) {
    if (s.startMs < start) start = s.startMs
    if (s.endMs > end) end = s.endMs
  }
  const ids = new Set(spans.map(s => s.spanId))
  const children = Map.groupBy(spans, s => s.parentId && ids.has(s.parentId) ? s.parentId : null)
  const rows: linkTrace.TimelineRow[] = []
  let reached = start
  const walk = (span: linkTrace.SidedSpan, depth: number) => {
    const gap = Math.max(0, span.startMs - reached)
    reached = Math.max(reached, span.endMs)
    rows.push({ span, depth, offset: span.startMs - start, duration: span.endMs - span.startMs, gap })
    for (const child of children.get(span.spanId) ?? []) walk(child, depth + 1)
  }
  for (const root of children.get(null) ?? []) walk(root, 0)
  return { start, total: end - start, rows }
}

function refSlowestHop(spans: readonly linkTrace.SidedSpan[]) {
  let slowest: { span: linkTrace.SidedSpan; ms: number } | null = null
  for (const span of spans) {
    const children = spans
      .filter(child => child.parentId === span.spanId)
      .map(child => [Math.max(child.startMs, span.startMs), Math.min(child.endMs, span.endMs)] as const)
      .filter(([from, to]) => to > from)
      .toSorted((a, b) => a[0] - b[0])
    let covered = 0
    let until = span.startMs
    for (const [from, to] of children) {
      if (to <= until) continue
      covered += to - Math.max(from, until)
      until = to
    }
    const ms = span.endMs - span.startMs - covered
    if (!slowest || ms > slowest.ms) slowest = { span, ms }
  }
  return slowest
}

function refRootSpan(spans: readonly Span[]) {
  return spans.find(span => !span.parentId || !spans.some(other => other.spanId === span.parentId))
}

test("link-trace matches O(S^2) reference on nested/overlapping/out-of-order traces and handles 2,000-span traces without stack overflow", () => {
  assert.deepEqual(linkTrace.timeline([]), { start: 0, total: 0, rows: [] })
  assert.equal(linkTrace.slowestHop([]), null)
  assert.equal(linkTrace.slowestLine([]), "")
  assert.equal(linkTrace.rootSpan([]), undefined)

  // Complex trace with overlapping children, out-of-order arrival, gap, and failed root.
  const complex: linkTrace.SidedSpan[] = [
    { ...makeSpan({ spanId: "c2", parentId: "r1", startMs: 120, endMs: 160, name: "child.overlap" }), side: "machine" },
    { ...makeSpan({ spanId: "r1", parentId: null, startMs: 100, endMs: 300, name: "client.request", code: "timeout" }), side: "device" },
    { ...makeSpan({ spanId: "c1", parentId: "r1", startMs: 110, endMs: 140, name: "child.first" }), side: "device" },
    { ...makeSpan({ spanId: "gc1", parentId: "c1", startMs: 115, endMs: 135, name: "grandchild" }), side: "machine" },
    { ...makeSpan({ spanId: "c3", parentId: "r1", startMs: 200, endMs: 220, name: "child.gap" }), side: "machine" },
    { ...makeSpan({ spanId: "orphan", parentId: "missing", startMs: 350, endMs: 400, name: "orphan.hop" }), side: "machine" },
  ]
  const axis = linkTrace.timeline(complex)
  assert.deepEqual(axis, refTimeline(complex))
  assert.deepEqual(linkTrace.slowestHop(complex), refSlowestHop(complex))
  assert.equal(linkTrace.rootSpan(complex), refRootSpan(complex))
  assert.equal(linkTrace.slowestLine(complex, axis.total), linkTrace.slowestLine(complex))
  assert.ok(linkTrace.slowestLine(complex, axis.total).includes("failed with timeout"))

  // 2,000-span deep linear chain + 2,000-span wide fan-out: no stack overflow and exact parity.
  const deepChain: linkTrace.SidedSpan[] = Array.from({ length: 2000 }, (_, i) => ({
    ...makeSpan({
      spanId: `s_${i}`,
      parentId: i === 0 ? null : `s_${i - 1}`,
      startMs: i * 10,
      endMs: 50_000 - i * 5,
    }),
    side: i % 2 === 0 ? "device" : "machine",
  }))
  const deepAxis = linkTrace.timeline(deepChain)
  assert.equal(deepAxis.rows.length, 2000)
  assert.equal(deepAxis.rows[1999]!.depth, 1999)
  assert.equal(deepAxis.total, 50_000)
  assert.equal(linkTrace.rootSpan(deepChain)?.spanId, "s_0")
  assert.equal(linkTrace.slowestHop(deepChain)?.span.spanId, "s_1999")
  assert.equal(linkTrace.slowestLine(deepChain, deepAxis.total), linkTrace.slowestLine(deepChain))

  const wideTree: linkTrace.SidedSpan[] = [
    { ...makeSpan({ spanId: "root", parentId: null, startMs: 0, endMs: 10_000 }), side: "device" },
    ...Array.from({ length: 1999 }, (_, i) => ({
      ...makeSpan({
        spanId: `w_${i}`,
        parentId: "root",
        startMs: i * 4,
        endMs: i * 4 + (i === 1234 ? 90 : 3),
      }),
      side: "machine" as const,
    })),
  ]
  const wideAxis = linkTrace.timeline(wideTree)
  assert.equal(wideAxis.rows.length, 2000)
  assert.equal(linkTrace.slowestHop(wideTree)?.span.spanId, "root")
  assert.equal(linkTrace.slowestLine(wideTree, wideAxis.total), linkTrace.slowestLine(wideTree))
})

test("useLinkTraces handles out-of-order parent spans, incremental startMs, assign, and LIMIT=50 eviction with exact parity", async () => {
  const source = readApp("composables/useLinkTraces.ts")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })

  let emitSpan: ((span: Span) => void) | null = null
  const mod: { exports: { useLinkTraces?: typeof import("../app/composables/useLinkTraces.ts").useLinkTraces } } = { exports: {} }
  const load = (name: string) => {
    if (name === "fleetlink/trace") {
      return {
        TRACE_GET_METHOD: "trace.get",
        createSpanRecorder({ sink }: { sink: (span: Span) => void }) {
          emitSpan = sink
          return {}
        },
      }
    }
    if (name === "../utils/link-trace") return linkTrace
    return {}
  }

  new Function("require", "module", "shallowRef", "ref", "computed", code)(
    load,
    mod,
    vue.shallowRef,
    vue.ref,
    vue.computed,
  )

  const traces = mod.exports.useLinkTraces!()
  traces.recorder("mc_1")
  assert.ok(emitSpan)

  // Out-of-order parent spans: grandchild -> child -> root (failed).
  emitSpan!(makeSpan({ traceId: "tr_ooo", spanId: "gc", parentId: "ch", startMs: 120, endMs: 130, name: "gc.hop" }))
  assert.equal(traces.items.value[0]!.label, "gc.hop")
  assert.equal(traces.items.value[0]!.startMs, 120)
  assert.equal(traces.items.value[0]!.error, null)

  emitSpan!(makeSpan({ traceId: "tr_ooo", spanId: "ch", parentId: "rt", startMs: 110, endMs: 140, name: "ch.hop" }))
  assert.equal(traces.items.value[0]!.label, "ch.hop")
  assert.equal(traces.items.value[0]!.startMs, 110)

  emitSpan!(makeSpan({
    traceId: "tr_ooo",
    spanId: "rt",
    parentId: null,
    startMs: 100,
    endMs: 150,
    name: "client.connect",
    code: "no_route",
    attributes: { attempt: 2, route: "tailscale" },
  }))
  assert.equal(traces.items.value[0]!.kind, "connect")
  assert.equal(traces.items.value[0]!.label, "Connect, attempt 2 via tailscale")
  assert.equal(traces.items.value[0]!.startMs, 100)
  assert.equal(traces.items.value[0]!.error, "no_route")

  // Subsequent child span keeps root in O(1) without changing label/error.
  emitSpan!(makeSpan({ traceId: "tr_ooo", spanId: "ch2", parentId: "rt", startMs: 105, endMs: 125, name: "ch2.hop", code: "ok" }))
  assert.equal(traces.items.value[0]!.label, "Connect, attempt 2 via tailscale")
  assert.equal(traces.items.value[0]!.error, "no_route")
  assert.equal(traces.items.value[0]!.spans.length, 4)

  // assign updates machineId and keeps selected reactive.
  traces.selectedId.value = "tr_ooo"
  assert.equal(traces.selected.value?.machineId, "mc_1")
  traces.assign("tr_ooo", "mc_2")
  assert.equal(traces.selected.value?.machineId, "mc_2")

  // Equal startMs tie-breaking puts the newly updated trace first (matching `[item, ...rest].toSorted`).
  emitSpan!(makeSpan({ traceId: "tr_tie_a", spanId: "ta", parentId: null, startMs: 500, endMs: 510 }))
  emitSpan!(makeSpan({ traceId: "tr_tie_b", spanId: "tb", parentId: null, startMs: 500, endMs: 520 }))
  assert.equal(traces.items.value[0]!.id, "tr_tie_b")
  emitSpan!(makeSpan({ traceId: "tr_tie_a", spanId: "ta2", parentId: "ta", startMs: 505, endMs: 515 }))
  assert.equal(traces.items.value[0]!.id, "tr_tie_a")

  // Eviction past LIMIT=50 removes oldest traces cleanly from both items and internal Map.
  for (let i = 0; i < 60; i++) {
    emitSpan!(makeSpan({ traceId: `tr_bulk_${i}`, spanId: `b_${i}`, parentId: null, startMs: 1000 + i, endMs: 1010 + i }))
  }
  assert.equal(traces.items.value.length, 50)
  assert.equal(traces.items.value[0]!.id, "tr_bulk_59")
  assert.equal(traces.items.value[49]!.id, "tr_bulk_10")
  assert.equal(traces.selected.value, null, "evicted trace is no longer selected")

  // Re-recording a span for an evicted traceId starts fresh (matching original list.find behavior).
  emitSpan!(makeSpan({ traceId: "tr_ooo", spanId: "fresh", parentId: null, startMs: 9999, endMs: 10_005, name: "fresh.op" }))
  assert.equal(traces.items.value[0]!.id, "tr_ooo")
  assert.equal(traces.items.value[0]!.spans.length, 1)
  assert.equal(traces.items.value[0]!.label, "fresh.op")
})
