import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { register } from "node:module"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as linkActivity from "../app/utils/link-activity.ts"
import * as linkSessions from "../app/utils/link-sessions.ts"
import * as linkStatus from "../app/utils/link-status.ts"

// The composable leans on Nuxt auto-imports and browser packages, so the test supplies small stand-ins.
const stubs: Record<string, string> = {
  fleetlink: "export const isHostError = () => false",
  "fleetlink/identity": "export const createKeyPair = async () => ({})",
  "fleetlink/pairing": "export const readPairingLink = () => null; export const redeemPairing = async () => ({})",
  "fleetlink/routes": "export const loopbackRoute = () => ({}); export const tailscaleRoute = () => ({}); export const tunnelRoute = () => ({}); export const networkPermission = async () => null",
  "fleetlink/stream": "export const connect = (...a) => globalThis.__connect(...a)",
  "fleetlink/trace": "export const startSpan = () => ({ context: { traceId: 't1' }, end() {} })",
}
const local: Record<string, string> = {
  "../utils/link-store": "export const machineStore = { all: (...a) => globalThis.__store.all(...a), put: (...a) => globalThis.__store.put(...a), remove: (...a) => globalThis.__store.remove(...a) }",
  "../utils/link-pairing": "export const onPairing = () => {}",
  "../utils/link-status": "export const routeName = String",
  "../utils/link-trace": "export const formatMs = String",
  "./useLinkTraces": "export const useLinkTraces = () => ({ recorder: () => ({}), assign() {} })",
}
const source = (map: Record<string, string>) => `const map = ${JSON.stringify(map)}
let offline = true
export async function resolve(specifier, context, next) {
  if (offline && context.parentURL?.includes("useLinkMachines.ts?retry") && specifier === "fleetlink/stream") {
    offline = false
    throw new Error("FleetLink chunk unavailable")
  }
  if (map[specifier]) return { url: "data:text/javascript," + encodeURIComponent(map[specifier]), shortCircuit: true }
  if (specifier.startsWith(".") && !/\\.\\w+$/.test(specifier)) return next(specifier + ".ts", context)
  return next(specifier, context)
}`
register(`data:text/javascript,${encodeURIComponent(source({ ...stubs, ...local }))}`)

Object.assign(globalThis, {
  ref: vue.ref,
  shallowRef: vue.shallowRef,
  reactive: vue.reactive,
  shallowReactive: vue.shallowReactive,
  computed: vue.computed,
  watch: vue.watch,
})

test("a remount retries a failed FleetLink chunk download", async () => {
  Object.assign(globalThis, { __store: { all: async () => [] } })
  const { useLinkMachines } = await import("../app/composables/useLinkMachines.ts?retry")
  const link = useLinkMachines()
  await assert.rejects(link.load(), /FleetLink chunk unavailable/)
  assert.equal(link.ready.value, false)
  const remounted = useLinkMachines()
  await remounted.load()
  assert.equal(remounted.ready.value, true)
})

test("a forget that lands while a reconnect reads the store does not bring the machine back", async () => {
  const record = { id: "m1", credential: { label: "box", machine: { thumbprint: "abcdefgh" }, scopes: [], expiresAt: 0, endpoints: [] }, key: {}, pairedAt: 0 }
  let rows = [record]
  let releaseRead!: () => void
  let hold = false
  const opened: { closed: boolean }[] = []
  Object.assign(globalThis, {
    __store: {
      all: async () => {
        const snapshot = [...rows]
        if (hold) { hold = false; await new Promise<void>((resolve) => { releaseRead = resolve }) }
        return snapshot
      },
      put: async () => {},
      remove: async (id: string) => { rows = rows.filter(row => row.id !== id) },
    },
    __connect: () => {
      const connection = { closed: false, status: { state: "open" }, onState() {}, onEndpoints() {}, close() { connection.closed = true } }
      opened.push(connection)
      return connection
    },
  })
  const { useLinkMachines } = await import("../app/composables/useLinkMachines.ts")
  const link = useLinkMachines()
  await link.load()
  assert.equal(opened.length, 1)

  hold = true
  const reconnecting = link.reconnect("m1")
  await new Promise(resolve => setImmediate(resolve))
  await link.forget("m1")
  releaseRead()
  await reconnecting

  assert.deepEqual(link.machines.value, [])
  assert.equal(link.connection("m1"), undefined)
  assert.ok(opened.every(connection => connection.closed), "no connection is left open for the forgotten machine")
})

test("answered and request update lastAnsweredAt reactively without recomputing machine lists or open-id watches", async (t) => {
  const records = Array.from({ length: 20 }, (_, i) => ({
    id: `m_${i}`,
    credential: { label: `Mac-${i}`, machine: { thumbprint: `thumb_${i}____` }, scopes: ["read"], expiresAt: 0, endpoints: [] },
    key: {},
    pairedAt: 0,
  }))
  const stateHandlers = new Map<string, (status: { state: string }) => void>()
  Object.assign(globalThis, {
    __store: {
      all: async () => [...records],
      put: async () => {},
      remove: async () => {},
    },
    __connect: ({ credential }: { credential: { label: string } }) => {
      const id = records.find(r => r.credential.label === credential.label)!.id
      return {
        status: { state: "open" },
        onState(cb: (status: { state: string }) => void) { stateHandlers.set(id, cb) },
        onEndpoints() {},
        async request() { return { ok: true } },
        close() {},
      }
    },
  })
  const { useLinkMachines } = await import("../app/composables/useLinkMachines.ts?reactivity")
  const link = useLinkMachines()
  await link.load()
  assert.equal(link.machines.value.length, 20)

  const scope = vue.effectScope()
  t.after(() => scope.stop())

  let hostsRuns = 0
  let openIdsWatchRuns = 0
  let selectedLastAnsweredRuns = 0
  let otherMachineAnsweredRuns = 0
  let selectedLastAnswered!: vue.ComputedRef<number | null>
  let otherMachineAnswered!: vue.ComputedRef<number | null>

  scope.run(() => {
    const hosts = vue.computed(() => {
      hostsRuns++
      return link.machines.value.filter(m => m.status.state === "open" && m.scopes.includes("read"))
    })
    vue.watch(
      () => link.machines.value.filter(m => m.status.state === "open").map(m => m.id),
      () => { openIdsWatchRuns++ },
      { flush: "sync" },
    )
    vue.watchEffect(() => { void hosts.value }, { flush: "sync" })
    selectedLastAnswered = vue.computed(() => {
      selectedLastAnsweredRuns++
      return link.selected.value?.lastAnsweredAt ?? null
    })
    otherMachineAnswered = vue.computed(() => {
      otherMachineAnsweredRuns++
      return link.machines.value[1]?.lastAnsweredAt ?? null
    })
    vue.watchEffect(() => { void selectedLastAnswered.value; void otherMachineAnswered.value }, { flush: "sync" })
  })

  hostsRuns = 0
  openIdsWatchRuns = 0
  selectedLastAnsweredRuns = 0
  otherMachineAnsweredRuns = 0

  for (let i = 0; i < 100; i++) {
    link.answered(`m_${i % 20}`)
  }
  await link.request("m_0", "activity.list", {})

  assert.equal(hostsRuns, 0, "answered/request must not invalidate downstream hosts computeds")
  assert.equal(openIdsWatchRuns, 0, "answered/request must not trigger usePrimaryMachine open-id watches")
  assert.ok(selectedLastAnswered.value !== null && selectedLastAnswered.value > 0, "selected machine lastAnsweredAt updates")
  assert.ok(selectedLastAnsweredRuns >= 1, "LinkEmbed-style lastAnsweredAt computed reacts to updates")
  assert.ok(otherMachineAnswered.value !== null && otherMachineAnswered.value > 0, "LinkMachines-style per-machine lastAnsweredAt updates")
  assert.ok(otherMachineAnsweredRuns >= 1, "LinkMachines-style per-machine lastAnsweredAt computed reacts to updates")

  // Updating m_1 alone does not trigger m_0's lastAnsweredAt computed.
  const prevSelectedRuns = selectedLastAnsweredRuns
  const prevOther = otherMachineAnswered.value
  const now = Date.now()
  while (Date.now() === now) {}
  link.answered("m_1")
  assert.equal(selectedLastAnsweredRuns, prevSelectedRuns, "updating another machine does not trigger m_0 lastAnsweredAt")
  assert.ok(otherMachineAnswered.value! > prevOther!)

  // A status transition preserves the reactive lastAnsweredAt getter.
  stateHandlers.get("m_0")?.({ state: "connecting" })
  stateHandlers.get("m_0")?.({ state: "open" })
  const afterReconnect = selectedLastAnswered.value!
  const beforeTick = Date.now()
  while (Date.now() === beforeTick) {}
  link.answered("m_0")
  assert.ok(selectedLastAnswered.value! > afterReconnect, "lastAnsweredAt stays reactive after status updates")

  await link.forget("m_1")
  assert.equal(link.machines.value.some(m => m.id === "m_1"), false)
})

test("useLinkRead skips writing paired localStorage when computers are unchanged", async (t) => {
  const source = readFileSync(new URL("../app/composables/useLinkRead.ts", import.meta.url), "utf8")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })
  let pairedWrites = 0
  const pairedInner = vue.ref<Record<string, string[]>>({})
  const paired = vue.computed({
    get: () => pairedInner.value,
    set: (next) => {
      pairedWrites++
      pairedInner.value = next
    },
  })
  let currentComputers = ["mc_1"]
  const machines = vue.shallowRef([{ id: "link_1", label: "Mac", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 }])
  const mockLink = {
    machines,
    ready: vue.ref(true),
    load: async () => {},
    request: async () => ({ result: { computers: [...currentComputers], checkedAt: Date.now() }, traceId: "t1" }),
  }
  const mod = { exports: {} as typeof import("../app/composables/useLinkRead.ts") }
  const load = (name: string) => {
    if (name === "@vueuse/core") return { useDocumentVisibility: () => vue.ref("visible"), useIntervalFn: () => {}, useLocalStorage: () => paired }
    if (name === "../utils/link-activity") return linkActivity
    if (name === "../utils/link-sessions") return linkSessions
    return {}
  }
  new Function("require", "module", "ref", "computed", "watch", "shallowReactive", "onMounted", "useLinkMachines", code)(
    load, mod, vue.ref, vue.computed, vue.watch, vue.shallowReactive, () => {}, () => mockLink,
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  let reader!: ReturnType<typeof mod.exports.useLinkRead>
  scope.run(() => {
    reader = mod.exports.useLinkRead("activity.list", () => ["mc_1", "mc_2"], { every: 5000, poll: false })
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pairedWrites, 1)
  assert.deepEqual(pairedInner.value, { link_1: ["mc_1"] })

  for (let i = 0; i < 5; i++) await reader.refresh()
  assert.equal(pairedWrites, 1, "unchanged computers must not rewrite localStorage")

  currentComputers = ["mc_1", "mc_2"]
  await reader.refresh()
  assert.equal(pairedWrites, 2, "changed computers must update localStorage")
  assert.deepEqual(pairedInner.value, { link_1: ["mc_1", "mc_2"] })
})

test("useLinkRead coalesces concurrent mounts and visibility returns, respects TTL, bypasses on { force: true }, and reads only a computer that opens", async (t) => {
  const source = readFileSync(new URL("../app/composables/useLinkRead.ts", import.meta.url), "utf8")
  const { code } = transformSync(source, { loader: "ts", format: "cjs" })

  let nowMs = 1_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const paired = vue.ref<Record<string, string[]>>({})
  const intervals: Array<{ paused: boolean; cb: () => void; ms: number }> = []
  let requestCalls = 0
  let releasePending: (() => void) | null = null
  let holdNext = false

  const machines = vue.shallowRef([
    { id: "link_1", label: "Mac", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 },
  ])
  const mockLink = {
    machines,
    ready: vue.ref(true),
    load: async () => {},
    request: async (id: string) => {
      requestCalls++
      if (holdNext && id === "link_1") {
        await new Promise<void>(resolve => { releasePending = resolve })
      }
      return { result: { computers: [`mc_${id}`], checkedAt: nowMs }, traceId: "t1" }
    },
  }

  const mod: { exports: Partial<typeof import("../app/composables/useLinkRead.ts")> } = { exports: {} }
  const load = (name: string) => {
    if (name === "@vueuse/core") {
      return {
        useDocumentVisibility: () => visibility,
        useIntervalFn: (cb: () => void, ms: number) => {
          const entry = { paused: true, cb, ms }
          intervals.push(entry)
          return {
            pause() { entry.paused = true },
            resume() { entry.paused = false },
          }
        },
        useLocalStorage: () => paired,
      }
    }
    if (name === "../utils/link-activity") return linkActivity
    if (name === "../utils/link-sessions") return linkSessions
    return {}
  }
  new Function("require", "module", "ref", "computed", "watch", "shallowReactive", "onMounted", "useLinkMachines", code)(
    load, mod, vue.ref, vue.computed, vue.watch, vue.shallowReactive, () => {}, () => mockLink,
  )

  const useLinkRead = mod.exports.useLinkRead!
  const scope = vue.effectScope()
  t.after(() => scope.stop())

  // 1. Two components mounting concurrently coalesce onto a single in-flight RPC.
  holdNext = true
  let r1!: ReturnType<typeof useLinkRead>
  let r2!: ReturnType<typeof useLinkRead>
  scope.run(() => {
    r1 = useLinkRead("activity.list", () => ["mc_link_1"], { every: 5000 })
    r2 = useLinkRead("activity.list", () => ["mc_link_1"], { every: 5000 })
  })
  assert.equal(requestCalls, 1, "concurrent mounts share one in-flight RPC")
  holdNext = false
  releasePending?.()
  await new Promise(resolve => setImmediate(resolve))
  await vue.nextTick()
  assert.equal(r1.loaded.value, true)
  assert.equal(r2.loaded.value, true)
  assert.equal(r1.status.value, "success")
  assert.equal(r2.status.value, "success")

  // 2. A third component mounting within TTL (2000ms) skips redundant RPC.
  nowMs += 500
  let r3!: ReturnType<typeof useLinkRead>
  scope.run(() => {
    r3 = useLinkRead("activity.list", () => ["mc_link_1"], { every: 5000 })
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requestCalls, 1, "mount within TTL reuses fresh read")
  assert.equal(r3.loaded.value, true)

  // 3. Hiding pauses all intervals; returning within TTL skips RPC; returning after TTL coalesces all 3 readers into 1 RPC.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.ok(intervals.every(i => i.paused), "all polling intervals pause while hidden")

  nowMs += 500 // 1000ms since last fetch (< 2000ms TTL)
  visibility.value = "visible"
  await vue.nextTick()
  assert.ok(intervals.every(i => !i.paused), "all polling intervals resume when visible")
  assert.equal(requestCalls, 1, "visibility return within TTL skips redundant RPC")

  visibility.value = "hidden"
  await vue.nextTick()
  nowMs += 2500 // past 2000ms TTL
  holdNext = true
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(requestCalls, 2, "all 3 readers coalesce visibility return into 1 RPC")
  holdNext = false
  releasePending?.()
  await new Promise(resolve => setImmediate(resolve))

  // 4. Explicit refresh({ force: true }) bypasses TTL immediately.
  nowMs += 100
  await r1.refresh({ force: true })
  assert.equal(requestCalls, 3, "refresh({ force: true }) bypasses TTL")

  // 5. A computer that opens is read at once, and the one already read is left alone.
  nowMs += 100
  machines.value = [
    ...machines.value,
    { id: "link_2", label: "Linux", scopes: ["read"], status: { state: "open" }, lastAnsweredAt: null, expiresAt: 0 },
  ]
  await vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requestCalls, 4, "only the computer that opened is read")

  holdNext = true
  const poll = r1.refresh()
  holdNext = false
  const replies = [r1.refresh(), r2.refresh()]
  releasePending?.()
  await Promise.all([poll, ...replies])
  assert.equal(requestCalls, 8, "forced refreshes share one trailing read of both hosts")

  machines.value = machines.value.slice(0, 1)
  await vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  holdNext = true
  const old = r1.refresh()
  holdNext = false
  const [link1] = machines.value
  machines.value = []
  await vue.nextTick()
  machines.value = [link1!, { ...link1!, id: "link_2" }]
  await vue.nextTick()
  await new Promise(resolve => setImmediate(resolve))
  const latest = r1.live.value[0]!.answer
  releasePending?.()
  await old
  assert.equal(r1.live.value[0]!.answer, latest, "superseded host read cannot replace a newer answer")

  const limit = vue.ref(50)
  const actions = scope.run(() => useLinkRead("actions.list", () => [], { every: 30000, params: () => ({ limit: limit.value }) }))!
  await actions.refresh({ force: false })
  const first = actions.live.value[0]!.answer
  limit.value = 100
  await actions.refresh()
  assert.notEqual(actions.live.value[0]!.answer, first)
  limit.value = 50
  await actions.refresh({ force: false })
  assert.equal(actions.live.value[0]!.answer, first, "TTL hits retain the requested page")
})

test("LinkMachines uses 15s clock for ago and activates 1s backoff timer only during visible backoff", async (t) => {
  const sfc = readFileSync(new URL("../app/components/everyplace/link/LinkMachines.vue", import.meta.url), "utf8")
  const descriptor = parse(sfc, { filename: "LinkMachines.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "LinkMachines.vue", inlineTemplate: false })
  const { code } = transformSync(
    `import { computed, ref, watch } from "vue";\n${compiled.content}`,
    { loader: "ts", format: "cjs" },
  )

  let nowMs = 5_000_000
  const origDateNow = Date.now
  Date.now = () => nowMs
  t.after(() => { Date.now = origDateNow })

  const visibility = vue.ref<DocumentVisibilityState>("visible")
  const clockIntervals: number[] = []
  const clock15 = vue.ref(new Date(nowMs))
  let backoffIntervalMs = 0
  let backoffActive = false
  let backoffCb: (() => void) | null = null

  const machines = vue.ref([
    {
      id: "m1",
      label: "MacBook",
      scopes: ["read"],
      lastAnsweredAt: nowMs - 60_000,
      expiresAt: 0,
      status: { state: "open", route: null, attempt: 0, retryAt: null, error: null } as {
        state: string; route: null; attempt: number; retryAt: number | null; error: null
      },
    },
  ])

  const mod: {
    exports: {
      default?: {
        setup: (props: object, ctx: object) => {
          backoffNow: vue.Ref<number>
          hasBackoff: vue.ComputedRef<boolean>
          ago: (at: number) => string
        }
      }
    }
  } = { exports: {} }

  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "@vueuse/core") {
      return {
        formatTimeAgo: (d: Date, _opts: unknown, now: Date) => `${Math.round((now.getTime() - d.getTime()) / 1000)}s ago`,
        useDocumentVisibility: () => visibility,
        useIntervalFn(cb: () => void, ms: number, opts?: { immediate?: boolean }) {
          backoffCb = cb
          backoffIntervalMs = ms
          backoffActive = opts?.immediate ?? true
          return {
            pause() { backoffActive = false },
            resume() { backoffActive = true },
          }
        },
      }
    }
    if (name === "../../../utils/link-status") return linkStatus
    return {}
  }

  new Function("require", "module", "useLinkMachines", "useClock", code)(
    load,
    mod,
    () => ({
      machines,
      selectedId: vue.ref("m1"),
      pairing: vue.ref(null),
      offer: vue.ref(null),
      answerOffer: () => {},
      networkAccess: vue.ref(null),
      forget: async () => {},
      reconnect: async () => {},
    }),
    (ms: number) => {
      clockIntervals.push(ms)
      return clock15
    },
  )

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => mod.exports.default!.setup({}, { expose() {} }))!
  await vue.nextTick()

  assert.deepEqual(clockIntervals, [15_000], "uses 15s shared clock instead of 1s clock")
  assert.equal(backoffIntervalMs, 1000)
  assert.equal(state.hasBackoff.value, false)
  assert.equal(backoffActive, false, "1s timer stays paused when all machines are open")
  assert.equal(state.ago(nowMs - 60_000), "60s ago")

  // Backoff without retryAt does NOT start 1s timer.
  machines.value = [{ ...machines.value[0]!, status: { state: "backoff", route: null, attempt: 1, retryAt: null, error: null } }]
  await vue.nextTick()
  assert.equal(state.hasBackoff.value, false)
  assert.equal(backoffActive, false, "backoff with null retryAt does not run 1s timer")

  // Entering backoff with retryAt immediately updates backoffNow and starts 1s timer.
  nowMs += 4000
  machines.value = [{ ...machines.value[0]!, status: { state: "backoff", route: null, attempt: 2, retryAt: nowMs + 5000, error: null } }]
  await vue.nextTick()
  assert.equal(state.hasBackoff.value, true)
  assert.equal(backoffActive, true, "1s timer resumes on visible backoff with retryAt")
  assert.equal(state.backoffNow.value, nowMs, "backoffNow refreshes immediately on entering backoff")

  // Tick advances countdown.
  nowMs += 1000
  backoffCb?.()
  assert.equal(state.backoffNow.value, nowMs)

  // Hiding the tab pauses the 1s timer immediately.
  visibility.value = "hidden"
  await vue.nextTick()
  assert.equal(backoffActive, false, "1s timer pauses when tab is hidden")

  // Returning to visible refreshes backoffNow immediately and resumes the 1s timer.
  nowMs += 3000
  visibility.value = "visible"
  await vue.nextTick()
  assert.equal(backoffActive, true, "1s timer resumes on visible return during backoff")
  assert.equal(state.backoffNow.value, nowMs, "backoffNow refreshes immediately on visible return")

  // Leaving backoff stops the 1s timer.
  machines.value = [{ ...machines.value[0]!, status: { state: "open", route: null, attempt: 0, retryAt: null, error: null } }]
  await vue.nextTick()
  assert.equal(state.hasBackoff.value, false)
  assert.equal(backoffActive, false, "1s timer pauses once backoff ends")
})
