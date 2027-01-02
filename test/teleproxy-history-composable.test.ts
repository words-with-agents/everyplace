import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { register } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { compileScript, parse } from "vue/compiler-sfc"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { historyMethods, readers } from "../cli/src/link-history.mjs"
import { openHistory, recordReport } from "../cli/src/teleproxy-history.mjs"
import { quotaPast } from "../app/utils/quota-window.ts"
import type { HistoryRow } from "../app/composables/useTeleproxyHistory.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR

interface MockMachine {
  id: string
  label: string
  scopes: readonly string[]
  status: { state: string }
  lastAnsweredAt: number | null
  expiresAt: number
}

interface MockLink {
  machines: vue.ShallowRef<MockMachine[]>
  ready: vue.Ref<boolean>
  load: () => Promise<void>
  request: (id: string, method: string, params: unknown) => Promise<{ result: unknown, traceId: string }>
}

const linkHook = `
export function useLinkMachines() {
  return globalThis.__testLink
}
`

const resolverSource = `const hook = ${JSON.stringify(linkHook)}
export async function resolve(specifier, context, next) {
  if (specifier === "./useLinkMachines") {
    return { url: "data:text/javascript," + encodeURIComponent(hook), shortCircuit: true }
  }
  if (specifier.startsWith(".") && !/\\.\\w+$/.test(specifier)) {
    return next(specifier + ".ts", context)
  }
  return next(specifier, context)
}`

register(`data:text/javascript,${encodeURIComponent(resolverSource)}`)

const { usePrimaryMachine } = await import("../app/composables/usePrimaryMachine.ts")
const { clearTeleproxyHistoryCache, sliceTimeRange, useTeleproxyHistory } = await import("../app/composables/useTeleproxyHistory.ts")

function setCurrentLink(link: MockLink) {
  Reflect.set(globalThis, "__testLink", link)
}

function makeMachine(id: string, state = "open"): MockMachine {
  return { id, label: id, scopes: ["read"], status: { state }, lastAnsweredAt: null, expiresAt: 0 }
}

function flushMicrotasks(rounds = 8) {
  let chain = Promise.resolve()
  for (let i = 0; i < rounds; i++) chain = chain.then(() => new Promise<void>(resolve => setImmediate(resolve)))
  return chain
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const start = performance.now()
  while (!predicate()) {
    if (performance.now() - start > timeoutMs) throw new Error("Timed out waiting for condition")
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function makeTempDir(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-composable-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeAccount(id: string, now: number, patch: Record<string, unknown> = {}) {
  return {
    id,
    name: `acct-${id.slice(0, 6)}`,
    provider: "codex",
    state: "ready",
    checkedAt: now,
    session: { left: 80, renews: now + 3 * HOUR },
    week: { left: 55, renews: now + 3 * DAY },
    models: [],
    plan: "plus",
    credits: 1,
    creditKind: "Weekly",
    creditExpiries: [now + 5 * DAY],
    eligible: false,
    activity: [],
    ...patch,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const { "teleproxy.series": _series, ...olderReaders } = readers

/** A computer with an older CLI, without `teleproxy.series`, unless `registry` says otherwise. */
function createSqliteLink(
  where: { data: string },
  machineId = "mc_primary",
  options: {
    delayMs?: number
    registry?: Record<string, unknown>
    /** False when `history.describe` does not say which readers there are. */
    listsReaders?: boolean
    onRequest?: (id: string, method: string, params: Record<string, unknown>) => Promise<void> | void
  } = {},
) {
  const methods = historyMethods({ where, registry: options.registry ?? olderReaders })
  const machines = vue.shallowRef<MockMachine[]>([makeMachine("link_1", "open")])
  const ready = vue.ref(true)
  const calls: Array<{ id: string, method: string, params: Record<string, unknown> }> = []
  let active = 0
  let maxConcurrent = 0

  const link: MockLink = {
    machines,
    ready,
    load: async () => {},
    async request(id: string, method: string, params: unknown): Promise<{ result: unknown, traceId: string }> {
      const record = isRecord(params) ? params : {}
      calls.push({ id, method, params: record })
      active++
      if (active > maxConcurrent) maxConcurrent = active
      try {
        if (options.onRequest) await options.onRequest(id, method, record)
        if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs))
        if (method === "history.describe") {
          const listed = options.listsReaders === false ? undefined : methods["history.describe"].run().readers
          return { result: { machineId, workspaceId: "ws_1", readers: listed }, traceId: "t_desc" }
        }
        if (method === "history.read") {
          return { result: methods["history.read"].run(record), traceId: "t_read" }
        }
        throw new Error(`Unexpected method ${method}`)
      } finally {
        active--
      }
    },
  }
  return { link, calls, getMaxConcurrent: () => maxConcurrent }
}

test("sliceTimeRange produces disjoint inclusive integer-ms slices covering [from, to]", () => {
  const from = 1_700_000_000_123
  const to = from + 7 * DAY
  const slices = sliceTimeRange(from, to, DAY)
  assert.equal(slices.length, 7)
  assert.equal(slices[0]?.from, from)
  assert.equal(slices.at(-1)?.to, to)
  for (let i = 0; i < slices.length - 1; i++) {
    const curr = slices[i]!
    const next = slices[i + 1]!
    assert.ok(curr.from <= curr.to)
    assert.equal(curr.to + 1, next.from)
  }

  // Non-multiple range still ends cleanly at `to` with no empty slices.
  const odd = sliceTimeRange(from, from + Math.floor(2.5 * DAY), DAY)
  assert.equal(odd.length, 3)
  assert.equal(odd[0]?.from, from)
  assert.equal(odd.at(-1)?.to, from + Math.floor(2.5 * DAY))
  for (let i = 0; i < odd.length - 1; i++) {
    assert.equal(odd[i]!.to + 1, odd[i + 1]!.from)
  }

  // Single-span or shorter stays a single slice.
  assert.deepEqual(sliceTimeRange(from, from + DAY, DAY), [{ from, to: from + DAY }])
  assert.deepEqual(sliceTimeRange(from, from + 10, DAY), [{ from, to: from + 10 }])
})

test("usePrimaryMachine retries failed discovery once across concurrent remounts on an open link", async (t) => {
  let attempts = 0
  const { link } = createSqliteLink({ data: makeTempDir(t) }, "mc_primary", {
    onRequest() {
      if (++attempts === 1) throw new Error("temporary timeout")
    },
  })
  setCurrentLink(link)
  const first = vue.effectScope()
  const initial = first.run(() => usePrimaryMachine("mc_primary"))!
  await flushMicrotasks()
  assert.equal(initial.status.value, "wrong-machine")
  first.stop()

  const retry = usePrimaryMachine("mc_primary")
  const concurrent = usePrimaryMachine("mc_primary")
  assert.equal(retry.status.value, "connecting")
  await flushMicrotasks()
  assert.equal(retry.status.value, "ready")
  assert.equal(concurrent.status.value, "ready")
  assert.equal(usePrimaryMachine("mc_primary").status.value, "ready")
  assert.equal(attempts, 2)
})

test("usePrimaryMachine shares history.describe across mounts and invalidates on close/reopen", async (t) => {
  clearTeleproxyHistoryCache()
  const machines = vue.shallowRef<MockMachine[]>([makeMachine("link_a", "open")])
  const ready = vue.ref(true)
  let reportedMachine = "mc_1"
  let describeCalls = 0

  const link: MockLink = {
    machines,
    ready,
    load: async () => {},
    async request(id, method) {
      assert.equal(id, "link_a")
      assert.equal(method, "history.describe")
      describeCalls++
      return { result: { machineId: reportedMachine }, traceId: `t_${describeCalls}` }
    },
  }
  setCurrentLink(link)

  const scope1 = vue.effectScope()
  const scope2 = vue.effectScope()
  t.after(() => { scope1.stop(); scope2.stop() })

  const p1 = scope1.run(() => usePrimaryMachine(() => "mc_1"))!
  const p2 = scope2.run(() => usePrimaryMachine(() => "mc_1"))!
  await flushMicrotasks()

  assert.equal(describeCalls, 1, "two mounts on the same link instance share one history.describe RPC")
  assert.equal(p1.status.value, "ready")
  assert.equal(p2.status.value, "ready")
  assert.equal(p1.linkId.value, "link_a")
  assert.equal(p2.linkId.value, "link_a")

  // Unmount both consumers, then close and reopen the connection as a different machine.
  scope1.stop()
  scope2.stop()
  reportedMachine = "mc_2"
  machines.value = [makeMachine("link_a", "connecting")]
  machines.value = [makeMachine("link_a", "open")]
  await flushMicrotasks()

  assert.equal(describeCalls, 2, "reopening a closed connection re-runs history.describe")
  const scope3 = vue.effectScope()
  t.after(() => scope3.stop())
  const pOld = scope3.run(() => usePrimaryMachine(() => "mc_1"))!
  const pNew = scope3.run(() => usePrimaryMachine(() => "mc_2"))!
  assert.equal(pOld.status.value, "wrong-machine")
  assert.equal(pNew.status.value, "ready")
  assert.equal(pNew.linkId.value, "link_a")
  assert.equal(describeCalls, 2, "additional mounts after reopen reuse the refreshed describe result")

  // A separate link instance (distinct machines ref) is 100% isolated.
  let otherDescribes = 0
  setCurrentLink({
    machines: vue.shallowRef([makeMachine("link_a", "open")]),
    ready: vue.ref(true),
    load: async () => {},
    async request() {
      otherDescribes++
      return { result: { machineId: "mc_other" }, traceId: "t_other" }
    },
  })
  const scope4 = vue.effectScope()
  t.after(() => scope4.stop())
  const pOther = scope4.run(() => usePrimaryMachine(() => "mc_other"))!
  await flushMicrotasks()
  assert.equal(otherDescribes, 1)
  assert.equal(pOther.status.value, "ready")
})

test("useTeleproxyHistory with events:false skips teleproxy.events and QuotaForecast passes events:false", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  const db = openHistory(dir)
  const now = Date.now()
  const baseHour = Math.floor((now - 3 * DAY) / HOUR) * HOUR
  const acct = "a".repeat(32)
  recordReport(db, [makeAccount(acct, baseHour, { credits: 2 })], { now: baseHour })
  recordReport(db, [makeAccount(acct, baseHour + HOUR, { credits: 1 })], { now: baseHour + HOUR })
  db.close()

  const { link, calls } = createSqliteLink({ data: dir })
  setCurrentLink(link)

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await flushMicrotasks()

  assert.equal(state.state.value, "ready")
  assert.equal(state.rows.value.length, 2)
  assert.deepEqual(state.events.value, [])
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.events").length, 0)

  // Verify QuotaForecast.vue passes { events: false } as the 4th argument to useTeleproxyHistory.
  const sfc = readFileSync(new URL("../app/components/everyplace/QuotaForecast.vue", import.meta.url), "utf8")
  const compiled = compileScript(parse(sfc, { filename: "QuotaForecast.vue" }).descriptor, { id: "QuotaForecast.vue", inlineTemplate: true })
  const { code } = transformSync(`import { computed, ref, watch } from "vue";\n${compiled.content}`, { loader: "ts", format: "cjs" })
  let capturedOptions: unknown
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => {
    if (name === "vue") return vue
    if (name === "vite-hub/ui") return { LineChart: vue.defineComponent({ render: () => null }) }
    if (name === "../../../shared/teleproxy" || name === "../../../shared/teleproxy-quota") return { remainingTime: () => "" }
    if (name === "../../utils/quota-window") return { providers: {}, quotaColor: () => "", quotaForecast: () => ({ left: 0, perDay: 0, points: [], gaps: [], resets: [] }), quotaOutlook: () => ({ out: false, text: "" }), quotaPast: () => [], weeklyQuota: () => ({ a: {}, limit: null, message: "", models: [] }) }
    return {}
  }
  new Function("require", "module", "useTeleproxyHistory", code)(
    load,
    mod,
    (_primary: unknown, _days: unknown, _account: unknown, opts: unknown) => {
      capturedOptions = opts
      return { rows: vue.shallowRef([]) }
    },
  )
  const renderer = vue.createRenderer({
    createElement: (tag: string) => ({ tag }),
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
  const app = renderer.createApp({ render: () => vue.h(mod.exports.default!, { accounts: [], now, primary: "mc_primary" }) })
  app.config.warnHandler = () => {}
  app.component("UiIcon", { render: () => null })
  app.mount({ tag: "root" })
  app.unmount()
  assert.deepEqual(capturedOptions, { events: false })
})

test("parallel day-sliced reads match serial readHistory bit-for-bit including slice boundaries and nextCursor", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  const fixedNow = Date.UTC(2026, 11, 20, 12, 34, 56, 789)
  const originalNow = Date.now
  Date.now = () => fixedNow
  t.after(() => { Date.now = originalNow })

  const db = openHistory(dir)
  const accounts = Array.from({ length: 15 }, (_, i) => i.toString(16).padStart(32, "0"))
  const from = fixedNow - 7 * DAY
  const startHour = Math.ceil(from / HOUR) * HOUR
  const insSnap = db.prepare(`INSERT OR REPLACE INTO snapshots VALUES (?, ?, 'codex', ?, 'ready', ?, NULL, ?, NULL, NULL, 'plus', 1, 'Weekly', NULL)`)
  db.exec("BEGIN IMMEDIATE")
  for (let h = 0; h < 7 * 24; h++) {
    const hour = startHour + h * HOUR
    if (hour > fixedNow) break
    for (let a = 0; a < accounts.length; a++) {
      insSnap.run(accounts[a]!, hour, `acct-${a}`, 90 - (h % 50), 80 - ((h + a) % 60))
    }
  }
  // Insert rows sitting directly on exact integer-ms slice edges (s - 1, s, s + 1) plus exact `from` and `to`.
  const edge = from + DAY
  for (const ts of [from, edge - 1, edge, edge + 1, from + 3 * DAY - 1, from + 3 * DAY, fixedNow]) {
    insSnap.run(accounts[0]!, ts, "edge-0", 77, 66)
    insSnap.run(accounts[1]!, ts, "edge-1", 55, 44)
  }
  db.exec("COMMIT")
  db.close()

  // Compute reference serial result using the exact original pagination loop.
  const methods = historyMethods({ where: { data: dir } })
  const serialRead = (params: Record<string, unknown>) => {
    const all: HistoryRow[] = []
    let cursor: { after: number, afterAccount: string } | undefined
    do {
      const page = methods["history.read"].run({ reader: "teleproxy.history", ...params, ...cursor })
      all.push(...page.rows)
      cursor = page.nextCursor
    } while (cursor)
    return all
  }
  const expectedAll7d = serialRead({ from, to: fixedNow, resolution: "hour" })
  assert.ok(expectedAll7d.length > 2500, `expected >2500 rows, got ${expectedAll7d.length}`)

  const { link, calls, getMaxConcurrent } = createSqliteLink({ data: dir }, "mc_primary", { delayMs: 10 })
  setCurrentLink(link)

  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const res = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await waitFor(() => res.error.value !== null || res.rows.value.length === expectedAll7d.length)

  assert.equal(res.error.value, null)
  assert.deepStrictEqual(res.rows.value, expectedAll7d)
  assert.ok(getMaxConcurrent() >= 2 && getMaxConcurrent() <= 4, `expected bounded concurrency 2..4, got ${getMaxConcurrent()}`)

  // Single-account 7d fits in 1 RPC and matches serial output bit-for-bit.
  calls.length = 0
  const expectedSingle7d = serialRead({ account: accounts[0]!, from, to: fixedNow, resolution: "hour" })
  const single7 = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[0]!), { events: false }))!
  await waitFor(() => single7.error.value !== null || single7.rows.value.length === expectedSingle7d.length)
  assert.deepStrictEqual(single7.rows.value, expectedSingle7d)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 1)

  // Single-account 30d slices into 4 parallel 8-day chunks and matches serial output bit-for-bit.
  calls.length = 0
  const from30 = fixedNow - 30 * DAY
  const expectedSingle30d = serialRead({ account: accounts[0]!, from: from30, to: fixedNow, resolution: "hour" })
  const single30 = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(30), vue.ref(accounts[0]!), { events: false }))!
  await waitFor(() => single30.error.value !== null || single30.rows.value.length === expectedSingle30d.length)
  assert.deepStrictEqual(single30.rows.value, expectedSingle30d)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 4)
})

test("warm cache serves remounts with 0 RPCs, QuotaForecast->TeleproxyHistory shares rows, coalesces in-flight, and refresh bypasses cache", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  const now = Date.now()
  const baseHour = Math.floor((now - 2 * DAY) / HOUR) * HOUR
  const acct = "b".repeat(32)
  const db = openHistory(dir)
  recordReport(db, [makeAccount(acct, baseHour, { credits: 2 })], { now: baseHour })
  recordReport(db, [makeAccount(acct, baseHour + HOUR, { credits: 1 })], { now: baseHour + HOUR })
  db.close()

  const { link, calls } = createSqliteLink({ data: dir })
  setCurrentLink(link)

  // 1. QuotaForecast mounts (events: false) -> fetches history rows, 0 events RPCs.
  const s1 = vue.effectScope()
  const forecast = s1.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await flushMicrotasks()
  assert.equal(forecast.rows.value.length, 2)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.events").length, 0)
  const historyCallsAfterForecast = calls.filter(c => c.params.reader === "teleproxy.history").length
  assert.ok(historyCallsAfterForecast > 0)
  s1.stop()

  // 2. TeleproxyHistory mounts (events: true) -> reuses cached rows (0 history RPCs) and fetches ONLY events (1 RPC).
  calls.length = 0
  const s2 = vue.effectScope()
  const hist = s2.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined)))!
  assert.equal(hist.rows.value.length, 2, "cached rows are served synchronously without flicker")
  await flushMicrotasks()
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 0)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.events").length, 1)
  assert.equal(hist.events.value.length, 1)
  s2.stop()

  // 3. Remounting TeleproxyHistory hits both caches with 0 RPCs.
  calls.length = 0
  const s3 = vue.effectScope()
  const hist2 = s3.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined)))!
  assert.equal(hist2.rows.value.length, 2)
  assert.equal(hist2.events.value.length, 1)
  await flushMicrotasks()
  assert.equal(calls.length, 0)

  // 4. Add a new row in SQLite, then manual refresh() bypasses cache and updates cache for future mounts.
  const db2 = openHistory(dir)
  recordReport(db2, [makeAccount(acct, baseHour + 2 * HOUR, { credits: 0, creditExpiries: [] })], { now: baseHour + 2 * HOUR })
  db2.close()

  await hist2.refresh()
  assert.equal(hist2.rows.value.length, 3)
  assert.equal(hist2.events.value.length, 2)
  assert.ok(calls.filter(c => c.params.reader === "teleproxy.history").length > 0)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.events").length, 1)
  s3.stop()

  calls.length = 0
  const s4 = vue.effectScope()
  const hist3 = s4.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined)))!
  assert.equal(hist3.rows.value.length, 3)
  assert.equal(hist3.events.value.length, 2)
  await flushMicrotasks()
  assert.equal(calls.length, 0)
  s4.stop()

  // 5. Simultaneous mounts coalesce in-flight rows request even if the first mount unmounts mid-flight.
  clearTeleproxyHistoryCache()
  let releaseHistory!: () => void
  const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve })
  const gated = createSqliteLink({ data: dir }, "mc_primary", {
    async onRequest(_id, method, params) {
      if (method === "history.read" && params.reader === "teleproxy.history") await historyGate
    },
  })
  setCurrentLink(gated.link)

  const sa = vue.effectScope()
  const sb = vue.effectScope()
  t.after(() => { sa.stop(); sb.stop() })
  sa.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))
  const b = sb.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined)))!
  await flushMicrotasks()

  // Unmount A while history is still in flight; B must still finish cleanly with 1 set of slice RPCs.
  sa.stop()
  releaseHistory()
  await flushMicrotasks()

  assert.equal(b.rows.value.length, 3)
  assert.equal(b.events.value.length, 2)
  assert.equal(gated.calls.filter(c => c.params.reader === "teleproxy.history").length, 7, "only one 7-day slice set ran for both simultaneous mounts")
  assert.equal(gated.calls.filter(c => c.params.reader === "teleproxy.events").length, 1)
})

test("cache invalidates on disconnect, expires after TTL, and enforces max 32 entries", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  let fakeNow = Date.UTC(2026, 11, 20, 12, 0, 0)
  const originalNow = Date.now
  Date.now = () => fakeNow
  t.after(() => { Date.now = originalNow })

  const db = openHistory(dir)
  const accounts = Array.from({ length: 35 }, (_, i) => i.toString(16).padStart(32, "0"))
  for (const id of accounts) {
    recordReport(db, [makeAccount(id, fakeNow - HOUR)], { now: fakeNow - HOUR })
  }
  db.close()

  const { link, calls } = createSqliteLink({ data: dir })
  setCurrentLink(link)

  // Warm cache for account[0].
  const s1 = vue.effectScope()
  const h1 = s1.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[0]!), { events: false }))!
  await flushMicrotasks()
  assert.equal(h1.rows.value.length, 1)
  s1.stop()

  // Disconnect and reconnect -> cache invalidated -> must re-fetch.
  calls.length = 0
  link.machines.value = [makeMachine("link_1", "connecting")]
  link.machines.value = [makeMachine("link_1", "open")]
  await flushMicrotasks()
  const s2 = vue.effectScope()
  const h2 = s2.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[0]!), { events: false }))!
  await flushMicrotasks()
  assert.equal(h2.rows.value.length, 1)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 1)
  s2.stop()

  // Advance clock past 60s TTL -> cache expires -> must re-fetch.
  calls.length = 0
  fakeNow += 61_000
  const s3 = vue.effectScope()
  const h3 = s3.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[0]!), { events: false }))!
  await flushMicrotasks()
  assert.equal(h3.rows.value.length, 1)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 1)
  s3.stop()

  // Populate 35 distinct single-account keys (cap is 32) -> oldest 3 evicted, newest 32 cached.
  clearTeleproxyHistoryCache()
  for (const id of accounts) {
    const sc = vue.effectScope()
    sc.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(id), { events: false }))
    await flushMicrotasks()
    sc.stop()
  }

  calls.length = 0
  const sNew = vue.effectScope()
  const hNew = sNew.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[34]!), { events: false }))!
  await flushMicrotasks()
  assert.equal(hNew.rows.value.length, 1)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 0, "newest entry stays in cache")
  sNew.stop()

  calls.length = 0
  const sOld = vue.effectScope()
  const hOld = sOld.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(accounts[0]!), { events: false }))!
  await flushMicrotasks()
  assert.equal(hOld.rows.value.length, 1)
  assert.equal(calls.filter(c => c.params.reader === "teleproxy.history").length, 1, "oldest entry was evicted past max 32")
  sOld.stop()
})

test("stale generation cancels remaining slices on switch and slice failure stores no corrupt cache entry", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  const now = Date.now()
  const acctA = "a".repeat(32)
  const acctB = "b".repeat(32)
  const db = openHistory(dir)
  recordReport(db, [makeAccount(acctA, now - HOUR), makeAccount(acctB, now - HOUR)], { now: now - HOUR })
  db.close()

  // Part 1: switch account mid-flight -> cancels remaining slices for the first request.
  const resolvers: Array<() => void> = []
  let allAccountHistoryCalls = 0
  const switchLink = createSqliteLink({ data: dir }, "mc_primary", {
    async onRequest(_id, method, params) {
      if (method === "history.read" && params.reader === "teleproxy.history" && params.account === undefined) {
        allAccountHistoryCalls++
        await new Promise<void>(resolve => resolvers.push(resolve))
      }
    },
  })
  setCurrentLink(switchLink.link)

  const accountRef = vue.ref<string | undefined>(undefined)
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), accountRef, { events: false }))!
  await flushMicrotasks()

  // First wave (concurrency 4) is in flight; switch to acctB before the remaining 3 slices even start.
  assert.equal(allAccountHistoryCalls, 4)
  accountRef.value = acctB
  await flushMicrotasks()

  for (const resolve of resolvers) resolve()
  await flushMicrotasks()

  assert.equal(allAccountHistoryCalls, 4, "aborted request did not launch the remaining 3 slices")
  assert.equal(state.rows.value.length, 1)
  assert.equal(state.rows.value[0]?.account, acctB)

  // Part 2: slice failure sets LinkFailure, aborts remaining slices, and stores no corrupt cache entry.
  clearTeleproxyHistoryCache()
  let failOnce = true
  let failHistoryCalls = 0
  const failingLink = createSqliteLink({ data: dir }, "mc_primary", {
    delayMs: 10,
    async onRequest(_id, method, params) {
      if (method === "history.read" && params.reader === "teleproxy.history") {
        failHistoryCalls++
        if (failOnce && failHistoryCalls === 2) {
          failOnce = false
          throw { code: "connection_closed", message: "Connection dropped mid-read", traceId: "tr_drop", host: false }
        }
      }
    },
  })
  setCurrentLink(failingLink.link)

  const sFail = vue.effectScope()
  t.after(() => sFail.stop())
  const failed = sFail.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await waitFor(() => failed.error.value !== null)

  assert.equal(failed.error.value?.code, "connection_closed")
  assert.equal(failed.error.value?.traceId, "tr_drop")
  assert.deepEqual(failed.rows.value, [])
  assert.ok(failHistoryCalls <= 4, `aborted promptly after slice failure (saw ${failHistoryCalls} calls)`)

  // Subsequent mount must NOT hit any corrupt cache entry and must succeed cleanly.
  const sRecover = vue.effectScope()
  t.after(() => sRecover.stop())
  const recovered = sRecover.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await waitFor(() => recovered.error.value !== null || recovered.rows.value.length === 2)

  assert.equal(recovered.error.value, null)
  assert.equal(recovered.rows.value.length, 2)
})

const readerCalls = (calls: Array<{ params: Record<string, unknown> }>, reader: string) => calls.filter(c => c.params.reader === reader)

/** What QuotaForecast and TeleproxyHistory draw from the rows, in the order that picks each account's color. */
function charted(rows: HistoryRow[], accounts: string[], now: number) {
  return {
    past: quotaPast(rows, accounts, now),
    lines: [...Map.groupBy(rows.filter(r => (r.week ?? r.limit) !== null), r => r.account)].map(([id, list]) => [id, list.map(r => [r.at, r.week ?? r.limit])]),
    starts: rows.reduce((from, row) => Math.min(from, row.at), Infinity),
    empty: !rows.length,
  }
}

function fillHistory(dir: string, accounts: string[], now: number, days: number, reading: (account: number, hour: number) => [week: number | null, limit: number | null] | null) {
  const db = openHistory(dir)
  const insert = db.prepare(`INSERT INTO snapshots VALUES (?, ?, 'codex', 'x', 'ready', 80, NULL, ?, NULL, ?, 'plus', 1, 'Weekly', NULL)`)
  const last = Math.floor(now / HOUR)
  db.exec("BEGIN")
  for (let h = days * 24; h >= 0; h--) {
    for (const [a, id] of accounts.entries()) {
      const values = reading(a, h)
      if (values) insert.run(id, (last - h) * HOUR, ...values)
    }
  }
  db.exec("COMMIT")
  db.close()
}

async function loadRows(t: { after: (fn: () => void) => void }, link: MockLink, days: 7 | 30, account?: string) {
  clearTeleproxyHistoryCache()
  setCurrentLink(link)
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(days), vue.ref(account), { events: false }))!
  await flushMicrotasks()
  await history.refresh()
  assert.equal(history.error.value, null)
  return history.rows.value
}

test("the series reader draws the same charts as the full rows, dense, with gaps and with empty readings", async (t) => {
  const fixedNow = Date.UTC(2026, 11, 20, 12, 34, 56, 789)
  const originalNow = Date.now
  Date.now = () => fixedNow
  t.after(() => { Date.now = originalNow })
  const mixed = (a: number, h: number) => (a * 7919 + h * 104_729) % 100
  const week = (a: number, h: number) => ((h * 7 + a * 13) % 1000) / 10
  const shapes: Record<string, (a: number, h: number) => [number | null, number | null] | null> = {
    "dense": (a, h) => [week(a, h), null],
    "30% gaps": (a, h) => mixed(a, h) < 30 ? null : [week(a, h), null],
    // Accounts with only a credit limit, and signed-out hours with neither value, also at the start.
    "gaps and nulls": (a, h) => mixed(a, h) < 35 ? null : h > 600 || mixed(a, h) < 50 ? [null, null] : a % 3 === 0 ? [null, week(a, h)] : [week(a, h), a % 2 ? 20 : null],
    "only empty readings": () => [null, null],
  }
  for (const count of [5, 10, 50]) {
    const accounts = Array.from({ length: count }, (_, i) => ((i * 37) % 251).toString(16).padStart(32, "0"))
    for (const [shape, reading] of Object.entries(shapes)) {
      const dir = makeTempDir(t)
      fillHistory(dir, accounts, fixedNow, 30, reading)
      for (const days of [7, 30] as const) {
        const older = createSqliteLink({ data: dir })
        const newer = createSqliteLink({ data: dir }, "mc_primary", { registry: readers })
        const expected = charted(await loadRows(t, older.link, days), accounts, fixedNow)
        const actual = charted(await loadRows(t, newer.link, days), accounts, fixedNow)
        const label = `${count} accounts, ${days} days, ${shape}`
        assert.deepEqual(actual, expected, label)
        assert.equal(expected.empty, false, label)
        assert.equal(expected.past.length > 0, shape !== "only empty readings", label)
        assert.equal(readerCalls(newer.calls, "teleproxy.history").length, 0, label)
        assert.equal(readerCalls(older.calls, "teleproxy.series").length, 0, label)
        assert.ok(readerCalls(newer.calls, "teleproxy.series").length <= readerCalls(older.calls, "teleproxy.history").length, label)
      }
    }
  }
})

test("all accounts use the series reader when listed, and one account keeps the full rows", async (t) => {
  const dir = makeTempDir(t)
  const now = Date.now()
  const accounts = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(32, "0"))
  fillHistory(dir, accounts, now, 1, (a, h) => h < 3 ? [a % 100, null] : null)
  const { link, calls } = createSqliteLink({ data: dir }, "mc_primary", { registry: readers })
  const rows = await loadRows(t, link, 7)
  assert.equal(rows.length, 3 * 205)
  assert.deepEqual(rows.slice(0, 205).map(r => r.account), accounts)
  // One load on mount and one refresh, each with a second page for the accounts past the row cap.
  assert.deepEqual(readerCalls(calls, "teleproxy.series").map(c => c.params.afterAccount), [undefined, accounts[199], undefined, accounts[199]])

  calls.length = 0
  const [row] = await loadRows(t, link, 7, accounts[3])
  assert.deepEqual([row?.session, row?.credits, row?.creditKind], [80, 1, "Weekly"])
  assert.equal(readerCalls(calls, "teleproxy.series").length, 0)
  assert.ok(readerCalls(calls, "teleproxy.history").length > 0)
})

test("an older computer that lists its readers is never asked for a series, and one that does not falls back", async (t) => {
  const dir = makeTempDir(t)
  const now = Date.now()
  const accounts = ["a".repeat(32), "b".repeat(32)]
  fillHistory(dir, accounts, now, 2, (a, h) => [h + a, null])
  for (const listsReaders of [true, false]) {
    const { link, calls } = createSqliteLink({ data: dir }, "mc_primary", { listsReaders })
    const rows = await loadRows(t, link, 7)
    assert.equal(rows.length, 2 * 49)
    assert.equal(rows[0]?.session, 80)
    // Two loads: the mount and the refresh.
    assert.equal(readerCalls(calls, "teleproxy.series").length, listsReaders ? 0 : 2)
    assert.equal(readerCalls(calls, "teleproxy.history").length, 2 * 7)
  }
})

test("a series load stops at its next page after a switch or a disconnect, and an error neither falls back nor caches", async (t) => {
  clearTeleproxyHistoryCache()
  const dir = makeTempDir(t)
  const accounts = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(32, "0"))
  fillHistory(dir, accounts, Date.now(), 1, (_a, h) => h === 1 ? [50, null] : null)

  for (const interrupt of ["switch", "disconnect"]) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { link, calls } = createSqliteLink({ data: dir }, "mc_primary", {
      registry: readers,
      async onRequest(_id, _method, params) {
        if (params.reader === "teleproxy.series") await gate
      },
    })
    setCurrentLink(link)
    const account = vue.ref<string | undefined>()
    const scope = vue.effectScope()
    t.after(() => scope.stop())
    const history = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), account, { events: false }))!
    await flushMicrotasks()
    assert.equal(readerCalls(calls, "teleproxy.series").length, 1)
    if (interrupt === "switch") account.value = accounts[7]
    else link.machines.value = [makeMachine("link_1", "connecting")]
    await flushMicrotasks()
    release()
    await flushMicrotasks()
    assert.equal(readerCalls(calls, "teleproxy.series").length, 1, `${interrupt} asks for no second page`)
    assert.deepEqual(history.rows.value.map(r => r.account), interrupt === "switch" ? [accounts[7]] : [])
    assert.equal(history.error.value, null)
  }

  clearTeleproxyHistoryCache()
  let pages = 0
  const failing = createSqliteLink({ data: dir }, "mc_primary", {
    registry: readers,
    onRequest(_id, _method, params) {
      if (params.reader === "teleproxy.series" && ++pages === 2) throw { code: "connection_closed", message: "Connection dropped mid-read", traceId: "tr_drop", host: false }
    },
  })
  setCurrentLink(failing.link)
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const history = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await waitFor(() => history.error.value !== null)
  assert.deepEqual([history.error.value?.code, history.error.value?.traceId], ["connection_closed", "tr_drop"])
  assert.deepEqual(history.rows.value, [])
  assert.equal(readerCalls(failing.calls, "teleproxy.history").length, 0)

  const again = scope.run(() => useTeleproxyHistory(vue.ref("mc_primary"), vue.ref(7), vue.ref(undefined), { events: false }))!
  await waitFor(() => again.error.value !== null || again.rows.value.length === 205)
  assert.equal(again.error.value, null)
  assert.equal(pages, 4)
})
