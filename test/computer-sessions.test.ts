import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import type { ComputerSession } from "../shared/computer-activity.ts"
import * as usageView from "../shared/usage-view.ts"
import * as computerSessions from "../app/utils/computer-sessions.ts"
import { sessionDay, sessionHistory, sessionTrack, startsSessionDay } from "../app/utils/computer-sessions.ts"

const now = Date.parse("2026-03-01T01:00Z")
const hour = 3_600_000
function session(start: number, end: number, agent = "codex"): ComputerSession {
  return { id: String(start), machineId: "mc_a", agent, status: "done", startedAt: now - start * hour, updatedAt: now - end * hour }
}

test("weekly counts use the last activity day in UTC, including empty days and agents across midnight", () => {
  const rows = [session(1, 0), session(3, 0, "claude"), session(4, 2), session(7 * 24, 7 * 24)]
  const { count, days, agents, peak } = sessionHistory(rows, 7, now)
  assert.equal(count, 3)
  assert.equal(peak, 2)
  assert.equal(agents.get("codex"), 2)
  assert.deepEqual(days.map(d => d.count), [0, 0, 0, 0, 0, 1, 2])
  assert.equal(days[6]!.agents.get("claude"), 1)
  assert.equal(days[6]!.day, "2026-03-01")
  assert.equal(sessionHistory(rows, 30, now).count, 4)
})

test("a session resumed today counts once even when it started over 30 days ago", () => {
  const resumed = session(31 * 24, 0)
  const { count, days } = sessionHistory([resumed, session(32 * 24, 31 * 24)], 30, now)
  assert.equal(count, 1)
  assert.equal(days.at(-1)!.count, 1)
  assert.equal(days.at(-1)!.agents.get("codex"), 1)
})

test("timeline clips at 24 hours, separates overlaps and reuses a free lane", () => {
  const running = { ...session(18, 12), status: "running" as const }
  const { bars, lanes } = sessionTrack([session(0, 0), running, session(26, 12), session(60, 25), session(12, 6)], now)
  assert.equal(lanes, 2)
  assert.deepEqual(bars.map(({ left, width, lane }) => [left, width, lane]), [
    [0, 50, 0], [25, 75, 1], [50, 25, 0], [99, 1, 0],
  ])
})

test("session starts use Monday-first UTC hours and shares count resumed sessions on each computer", () => {
  const rows = [session(1, 0), session(3, 0), { ...session(1, 0), machineId: "mc_b" }, session(8 * 24, 0, "claude")]
  const { computers, starts, busiest } = sessionHistory(rows, 7, now)
  assert.deepEqual([...computers.get("codex")!], [["mc_a", 2], ["mc_b", 1]])
  assert.equal(computers.get("claude")?.get("mc_a"), 1)
  assert.equal(starts[5]![22], 1)
  assert.equal(starts[6]![0], 2)
  assert.equal(busiest, 2)
  assert.equal(starts.flat().reduce((sum, n) => sum + n), 3)
})

test("sessionHistory matches reference UTC day, weekday, and hour bucketing across boundaries", () => {
  function referenceHistory(rows: ComputerSession[], range: usageView.UsageRange, at: number) {
    const days = usageView.windowDays(range, at).map(day => ({ day, count: 0, agents: new Map<string, number>() }))
    const byDay = new Map(days.map(day => [day.day, day]))
    const agents = new Map<string, number>()
    const starts = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
    const computers = new Map<string, Map<string, number>>()
    let count = 0
    for (const row of rows) {
      if (byDay.has(usageView.utcDay(row.startedAt))) {
        const start = new Date(row.startedAt)
        const hours = starts[(start.getUTCDay() + 6) % 7]!
        hours[start.getUTCHours()]!++
      }
      const day = byDay.get(usageView.utcDay(row.updatedAt))
      if (!day) continue
      const { agent } = row
      let byMachine = computers.get(agent)
      if (!byMachine) computers.set(agent, byMachine = new Map())
      byMachine.set(row.machineId, (byMachine.get(row.machineId) ?? 0) + 1)
      day.count++
      day.agents.set(agent, (day.agents.get(agent) ?? 0) + 1)
      agents.set(agent, (agents.get(agent) ?? 0) + 1)
      count++
    }
    return { days, agents, computers, starts, busiest: Math.max(...starts.flat()), count, peak: Math.max(1, ...days.map(day => day.count)) }
  }

  const DAY = 86_400_000
  // Test leap day (2024-02-29), year rollover (2026-01-01), DST week (2026-03-29), and epoch boundary (1970-01-02).
  for (const anchor of [
    Date.parse("2024-02-29T23:59:59.999Z"),
    Date.parse("2026-01-01T00:00:00.000Z"),
    Date.parse("2026-03-29T01:30:00.000Z"),
    Date.parse("1970-01-02T12:00:00.000Z"),
  ]) {
    const endMidnight = Math.floor(anchor / DAY) * DAY
    const start7 = endMidnight - 6 * DAY
    const nextMidnight = endMidnight + DAY
    const edgeRows: ComputerSession[] = [
      // Exact window edges: 1ms before start, at start, 1ms before end, at end
      { id: "before", machineId: "mc_a", agent: "claude", status: "done", startedAt: start7 - 1, updatedAt: start7 - 1 },
      { id: "start", machineId: "mc_a", agent: "claude", status: "done", startedAt: start7, updatedAt: start7 },
      { id: "end-1", machineId: "mc_b", agent: "codex", status: "done", startedAt: nextMidnight - 1, updatedAt: nextMidnight - 1 },
      { id: "after", machineId: "mc_b", agent: "codex", status: "done", startedAt: nextMidnight, updatedAt: nextMidnight },
      // Started before window, updated inside window
      { id: "resumed", machineId: "mc_a", agent: "cursor", status: "done", startedAt: start7 - 5 * DAY, updatedAt: endMidnight + 15 * hour + 59_999 },
      // All 7 weekdays and 24 hours across a 30-day span
      ...Array.from({ length: 7 * 24 }, (_, i) => ({
        id: `grid_${i}`,
        machineId: `mc_${i % 3}`,
        agent: i % 2 === 0 ? "claude" : "codex",
        status: "done" as const,
        startedAt: endMidnight - (i % 29) * DAY + (i % 24) * hour + 1234,
        updatedAt: endMidnight - (i % 29) * DAY + (i % 24) * hour + 5678,
      })),
    ]
    for (const range of [7, 30] as const) {
      assert.deepEqual(sessionHistory(edgeRows, range, anchor), referenceHistory(edgeRows, range, anchor))
    }
  }
})

test("sessionTrack filters to the 24h window before sorting and preserves exact bar parity", () => {
  const DAY = 86_400_000
  const anchor = Date.parse("2026-12-26T14:00:00Z")
  // 2,000 old sessions outside 24h + 20 recent sessions (including ties on startedAt and instant events)
  const rows: ComputerSession[] = [
    ...Array.from({ length: 2_000 }, (_, i) => ({
      id: `old_${i}`,
      machineId: "mc_a",
      agent: "claude",
      status: "done" as const,
      startedAt: anchor - (2 + (i % 28)) * DAY - i * 1000,
      updatedAt: anchor - (2 + (i % 28)) * DAY,
    })),
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `recent_${i}`,
      machineId: "mc_a",
      agent: "codex",
      status: i === 0 ? "running" as const : i === 1 ? "waiting" as const : "done" as const,
      startedAt: anchor - (i % 10) * hour,
      updatedAt: anchor - Math.max(0, (i % 10) - 1) * hour,
    })),
  ]

  let toSortedCalls = 0
  let oldRowStartReads = 0
  const trackedRows = rows.map((r, idx) => idx < 2_000
    ? new Proxy(r, {
        get(target, prop, receiver) {
          if (prop === "startedAt") oldRowStartReads++
          return Reflect.get(target, prop, receiver)
        },
      })
    : r)
  const proxyArray = new Proxy(trackedRows, {
    get(target, prop, receiver) {
      if (prop === "toSorted") toSortedCalls++
      return Reflect.get(target, prop, receiver)
    },
  })

  const actual = sessionTrack(proxyArray, anchor)
  // Reference: sort all then filter
  const ends: number[] = []
  const expectedBars = []
  const first = anchor - DAY
  for (const row of rows.toSorted((a, b) => a.startedAt - b.startedAt)) {
    const end = row.status === "running" || row.status === "waiting" ? anchor : Math.min(row.updatedAt, anchor)
    if (end < first || row.startedAt > anchor) continue
    const left = Math.min(99, Math.max(0, (row.startedAt - first) / DAY * 100))
    const width = Math.max(1, (end - first) / DAY * 100 - left)
    let lane = ends.findIndex(right => right <= left)
    if (lane < 0) lane = ends.length
    ends[lane] = left + width
    expectedBars.push({ rowId: row.id, left, width, lane })
  }

  assert.equal(actual.lanes, Math.max(1, ends.length))
  assert.deepEqual(
    actual.bars.map(({ row, left, width, lane }) => ({ rowId: row.id, left, width, lane })),
    expectedBars,
  )
  assert.equal(toSortedCalls, 0, "sessionTrack must filter before sorting instead of calling rows.toSorted on all 30d rows")
  assert.equal(oldRowStartReads, 0, `old rows with end < first must not be sorted (saw ${oldRowStartReads} startedAt reads)`)
})

function compileClientSfc(
  filename: string,
  globals: Record<string, unknown>,
  modules: Record<string, unknown>,
): vue.Component {
  const source = readFileSync(new URL(`../app/components/everyplace/${filename}`, import.meta.url), "utf8")
  const script = compileScript(parse(source, { filename }).descriptor, { id: filename, inlineTemplate: true })
  const { code } = transformSync(
    `import { computed, ref, watch } from "vue";\n${script.content}`,
    { loader: "ts", format: "cjs" },
  )
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const load = (name: string) => name === "vue" ? vue : modules[name] ?? { render: () => null }
  new Function("require", "module", ...Object.keys(globals), code)(load, mod, ...Object.values(globals))
  const comp = mod.exports.default
  if (!comp) throw new Error(`failed to compile ${filename}`)
  return comp
}

test("ComputerActivity and ComputerHistory skip sessionHistory on 15s ticks and skip sessionDay on search keystrokes", async (t) => {
  const DAY = 86_400_000
  const start = Date.parse("2026-12-26T23:55:00Z")
  const clock = vue.shallowRef(new Date(start))
  let historyCalls = 0
  let sessionDayCalls = 0
  const trackedSessions = {
    ...computerSessions,
    sessionHistory(rows: ComputerSession[], range: usageView.UsageRange, at: number) {
      historyCalls++
      return computerSessions.sessionHistory(rows, range, at)
    },
    sessionDay(row: ComputerSession) {
      sessionDayCalls++
      return computerSessions.sessionDay(row)
    },
  }

  const globals = {
    useClock: () => clock,
    useToast: () => ({ add() {} }),
    useComputerColor: () => () => "#000",
  }
  const ComputerHistory = compileClientSfc("ComputerHistory.vue", globals, {
    "../../../shared/usage-view": usageView,
    "../../utils/computer-sessions": trackedSessions,
  })
  const ComputerActivity = compileClientSfc("ComputerActivity.vue", globals, {
    "../../../shared/usage-view": usageView,
    "../../utils/computer-sessions": trackedSessions,
    "./ComputerHistory.vue": ComputerHistory,
    "./ComputerLinkNote.vue": { render: () => null },
    "./ComputerCapacity.vue": { render: () => null },
    "./ComputerDevice.vue": { render: () => null },
  })

  const machines = Array.from({ length: 5 }, (_, i) => ({ id: `mc_${i}`, name: `Machine ${i}`, icon: "server" }))
  const sessions: ComputerSession[] = Array.from({ length: 300 }, (_, i) => ({
    id: `s_${i}`,
    machineId: machines[i % machines.length]!.id,
    agent: i % 2 === 0 ? "claude" : "codex",
    status: i < 5 ? "running" : "done",
    startedAt: start - (i % 20) * DAY - hour,
    updatedAt: start - (i % 20) * DAY,
    project: `org/proj-${i % 15}`,
    branch: `feat/b-${i % 10}`,
    title: `Task #${i}`,
  }))

  let updateQuery: ((value: string) => void) | undefined
  interface MockNode {
    tag?: string
    text?: string
    options?: unknown[]
    addEventListener?: () => void
    removeEventListener?: () => void
    parent: MockNode | null
    children: MockNode[]
  }
  const removeNode = (child: MockNode) => {
    if (!child.parent) return
    const idx = child.parent.children.indexOf(child)
    if (idx >= 0) child.parent.children.splice(idx, 1)
    child.parent = null
  }
  const renderer = vue.createRenderer<MockNode, MockNode>({
    createElement: (tag: string) => ({ tag, options: [], addEventListener() {}, removeEventListener() {}, parent: null, children: [] }),
    createText: (text: string) => ({ text, parent: null, children: [] }),
    createComment: () => ({ parent: null, children: [] }),
    setText(node, text) { node.text = text },
    setElementText(node, text) { node.children = [{ text, parent: node, children: [] }] },
    patchProp() {},
    insert(child, parent, anchor) {
      removeNode(child)
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove: removeNode,
    parentNode: node => node.parent,
    nextSibling: node => {
      const siblings = node.parent?.children
      if (!siblings) return null
      const idx = siblings.indexOf(node)
      return idx >= 0 ? siblings[idx + 1] ?? null : null
    },
  })
  const app = renderer.createApp({
    render: () => vue.h(ComputerActivity, {
      workspace: { id: "w1", name: "Main", machines },
      machine: null,
      sessions,
      links: new Map(machines.map(m => [m.id, "live"])),
      canSend: () => false,
      answer: async () => {},
      tab: "sessions",
      needsInput: false,
    }),
  })
  app.config.warnHandler = () => {}
  app.component("UiIcon", { render: () => null })
  app.component("UiButton", { render: () => null })
  app.component("UiModal", { render: () => null })
  app.component("UiInput", {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    setup(_props: Record<string, unknown>, { emit }: { emit: (e: string, v: string) => void }) {
      updateQuery = (v: string) => emit("update:modelValue", v)
      return () => null
    },
  })
  app.mount({ tag: "root", parent: null, children: [] })
  t.after(() => app.unmount())

  assert.equal(historyCalls, 1, "initial mount should compute sessionHistory once")

  // 19 ticks (4m45s) staying within 2026-12-26 UTC must NOT recompute sessionHistory.
  for (let tick = 1; tick <= 19; tick++) {
    clock.value = new Date(start + tick * 15_000)
    await vue.nextTick()
  }
  assert.equal(historyCalls, 1, `sessionHistory must not recompute on same-day 15s ticks (got ${historyCalls})`)

  // Crossing UTC midnight (2026-12-27T00:00:00Z) must recompute sessionHistory once.
  clock.value = new Date(Date.parse("2026-12-27T00:00:00Z"))
  await vue.nextTick()
  assert.equal(historyCalls, 2, "sessionHistory must recompute once when crossing UTC midnight")

  // Search keystrokes must not call sessionDay across all 300 rows (only visible <= 12 rows in template).
  if (!updateQuery) throw new Error("UiInput search hook must be bound")
  sessionDayCalls = 0
  for (const q of ["p", "pr", "pro", "proj-1", "claude"]) {
    updateQuery(q)
    await vue.nextTick()
  }
  assert.ok(
    sessionDayCalls < sessions.length,
    `search keystrokes should not run sessionDay per session row (got ${sessionDayCalls} calls for ${sessions.length} sessions)`,
  )
})

test("a date goes above the first session of each UTC day, as the written dates say", () => {
  const at = (updatedAt: number) => ({ ...session(0, 0), updatedAt })
  const starts = (...times: number[]) => times.map((_, index) => startsSessionDay(times.map(at), index))
  const midnight = Date.parse("2027-01-01T00:00:00Z")
  assert.deepEqual(starts(midnight + 1, midnight, midnight - 1, midnight - 86_400_000, midnight - 86_400_001), [true, false, true, false, true])
  assert.deepEqual(starts(1, 0, -1, -86_400_000, -86_400_001), [true, false, true, false, true], "dates before 1970")
  assert.deepEqual(starts(midnight, midnight - 365 * 86_400_000), [true, true], "the same day of another year")

  const edges = ["1969-12-31", "1970-01-01", "2024-02-29", "2024-03-01", "2026-03-29", "2027-01-01"]
    .flatMap(day => [-1, 0, 1, 43_200_000, 86_399_999].map(offset => at(Date.parse(day) + offset)))
  for (const a of edges) {
    for (const b of edges) assert.equal(startsSessionDay([a, b], 1), sessionDay(a) !== sessionDay(b), `${a.updatedAt} ${b.updatedAt}`)
  }
  // A time that is no date reaches the heading, which refuses to write it.
  assert.equal(startsSessionDay([at(midnight), at(Number.NaN)], 1), true)
  assert.throws(() => sessionDay(at(Number.NaN)), RangeError)
})
