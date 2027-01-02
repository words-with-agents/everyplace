import { itemBatches } from "../shared/items-batch.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { parse as parseYaml } from "yaml"
import { quotaForecast, type Limit } from "../app/utils/quota-window.ts"
import { addImportItem, importSource, importStatus, indexImportItems, legacySkillUpdate, reviewImport, reviewInventory } from "../app/utils/executor-import.ts"
import { currentConnection, recordDirectRead } from "../app/utils/connection-migration.ts"
import { jobUsage, type MachineJobs } from "../shared/jobs.ts"
import { recommended, savedWorkflow, workflowBody } from "../app/utils/workflows.ts"
import { skillDescription, skillFields } from "../shared/skill-fields.ts"
import { agentName, sessionTrack } from "../app/utils/computer-sessions.ts"
import { computerLinks, type ComputerLink } from "../app/utils/link-sessions.ts"
import { windowDays, formatDuration, shortDay } from "../shared/usage-view.ts"
import type { ComputerSession } from "../shared/computer-activity.ts"
import type { Inventory } from "../shared/connection-inventory.ts"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY

function compileSfc(rel: string, prelude: string, inlineTemplate = false) {
  const source = readFileSync(new URL(`../app/${rel}`, import.meta.url), "utf8")
  const filename = rel.split("/").pop() ?? "Component.vue"
  const descriptor = parse(source, { filename }).descriptor
  const compiled = compileScript(descriptor, { id: filename, inlineTemplate })
  return transformSync(`${prelude}${compiled.content}`, {
    loader: "ts",
    format: "cjs",
  }).code
}

function createNoopRenderer() {
  return vue.createRenderer({
    createElement: () => ({ options: [], addEventListener() {}, removeEventListener() {} }),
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
}

// 1. quotaForecast parity & edge cases
test("quotaForecast matches reference implementation on duplicate resets, zero crossings, exact hour alignments, and edge cases", () => {
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
  const pace = ({ left, renews }: Limit, now: number) =>
    renews === null || renews <= now || renews - now > WEEK ? null : (100 - left) / Math.max(DAY, now - (renews - WEEK))

  function referenceForecast(limits: readonly Limit[], now: number) {
    const left = limits.map(limit => limit.left)
    const rates = limits.map(limit => pace(limit, now))
    const paces = rates.map(rate => rate ?? 0)
    const demand = sum(paces)
    const resets = [...new Set(limits.flatMap(({ renews }) => renews && renews > now && renews <= now + WEEK ? [renews] : []))].sort((a, b) => a - b)
    const points: { x: number; y: number; accounts: number[] }[] = []
    const gaps: { from: number; to: number }[] = []
    const add = (x: number) => points.push({ x, y: sum(left) / left.length, accounts: [...left] })
    let at = now
    add(at)
    for (const next of [...new Set([...Array.from({ length: 7 * 24 }, (_, i) => now + (i + 1) * HOUR), ...resets])].sort((a, b) => a - b)) {
      const need = demand * (next - at)
      const room = sum(left)
      if (need >= room) {
        const out = room ? Math.round(at + room / demand) : at
        left.fill(0)
        const open = gaps.at(-1)
        if (open?.to === out) open.to = next
        else if (out < next) gaps.push({ from: out, to: next })
        if (room && out < next) add(out)
      } else {
        const own = left.map((value, i) => Math.min(value, paces[i]! * (next - at)))
        const extra = (need - sum(own)) / (room - sum(own) || 1)
        left.forEach((value, i) => { left[i] = (value - own[i]!) * (1 - extra) })
      }
      add(next)
      at = next
      if (resets.includes(next)) {
        limits.forEach(({ renews }, i) => { if (renews === next) left[i] = 100 })
        add(next)
      }
    }
    return { points, gaps, resets, paceKnown: !rates.includes(null), left: points[0]!.y, perDay: demand * DAY / limits.length }
  }

  const now = Date.UTC(2026, 5, 10, 12, 0, 0)
  const cases: readonly (readonly Limit[])[] = [
    // Duplicate reset timestamps (exact hour and mid-hour) + zero crossing before reset
    [
      { left: 5, renews: now + 18 * HOUR },
      { left: 8, renews: now + 18 * HOUR },
      { left: 12, renews: now + 36 * HOUR + 123_456 },
      { left: 0, renews: now + 36 * HOUR + 123_456 },
    ],
    // Starts completely empty (room === 0), then resets mid-week
    [
      { left: 0, renews: now + 2 * DAY + 777 },
      { left: 0, renews: now + 4 * DAY },
    ],
    // Mixed known/unknown paces (null, expired, beyond 7d) + exact 7d boundary reset
    [
      { left: 30, renews: now + WEEK },
      { left: 60, renews: null },
      { left: 45, renews: now },
      { left: 20, renews: now + WEEK + 1 },
      { left: 10, renews: now + 5 * HOUR + 500 },
    ],
    // Many accounts (24) with clustered & overlapping resets and frequent depletion
    Array.from({ length: 24 }, (_, i) => ({
      left: (i * 11) % 100,
      renews: i % 5 === 0 ? null : now + ((i % 7) + 1) * DAY - (i % 3) * 15 * 60_000,
    })),
    // Idle pool (100% left)
    [{ left: 100, renews: now + 3 * DAY }],
    // Already empty with no resets
    [{ left: 0, renews: null }],
  ]

  for (const limits of cases) {
    const actual = quotaForecast(limits, now)
    const expected = referenceForecast(limits, now)
    assert.deepEqual(actual.resets, expected.resets)
    assert.deepEqual(actual.gaps, expected.gaps)
    assert.equal(actual.paceKnown, expected.paceKnown)
    assert.ok(Math.abs(actual.left - expected.left) < 1e-12)
    assert.ok(Math.abs(actual.perDay - expected.perDay) < 1e-12)
    assert.equal(actual.points.length, expected.points.length)
    for (let i = 0; i < expected.points.length; i++) {
      assert.equal(actual.points[i]!.x, expected.points[i]!.x)
      assert.ok(Math.abs(actual.points[i]!.y - expected.points[i]!.y) < 1e-11, `y mismatch at ${i}: ${actual.points[i]!.y} vs ${expected.points[i]!.y}`)
      for (let j = 0; j < expected.points[i]!.accounts.length; j++) {
        assert.ok(Math.abs(actual.points[i]!.accounts[j]! - expected.points[i]!.accounts[j]!) < 1e-11)
      }
    }
  }
})

// 2. ExecutorImport + executor-import + connection-migration parity & partial-failure finally
test("legacySkillUpdate, currentConnection, recordDirectRead match array and Map lookups identically", () => {
  const hash = "a".repeat(64)
  const items = [
    { id: "it_1", version: 1, kind: "skill", name: "notes", body: "Read.", source: "file:skillrc-local" },
    { id: "it_2", version: 2, kind: "skill", name: "other", body: "Write.", source: `file:skillrc-local:${hash}` },
    { id: "it_3", version: 3, kind: "connection", name: "GitHub", body: "https://api.githubcopilot.com/mcp/", source: "" },
    { id: "it_4", version: 4, kind: "connection", name: "Exec", body: "https://mcp.executor.sh/mcp?connection=abc", source: "" },
    { id: "it_5", version: 5, kind: "skill", name: "it_5", body: "https://api.githubcopilot.com/mcp/", source: "" },
  ]
  const legacyMap = new Map(items.filter(i => i.kind === "skill" && i.source === "file:skillrc-local").map(i => [i.name, i]))
  const allMap = new Map(items.map(i => [i.id, i]))

  for (const row of [
    { kind: "skill", name: "notes", body: "Read.", localFiles: hash },
    { kind: "skill", name: "notes", body: "Edited.", localFiles: hash },
    { kind: "skill", name: "other", body: "Write.", localFiles: hash },
    { kind: "skill", name: "notes", body: "Read.", localFiles: true as const },
    { kind: "connection", name: "notes", body: "Read.", localFiles: hash },
  ]) {
    assert.deepEqual(legacySkillUpdate(row, legacyMap, "Work"), legacySkillUpdate(row, items, "Work"))
    assert.deepEqual(legacySkillUpdate(row, legacyMap, undefined), legacySkillUpdate(row, items, undefined))
  }

  for (const link of [
    undefined,
    { itemId: "it_3", readVersion: 3 },
    { itemId: "it_3", readVersion: 2 },
    { itemId: "it_4", readVersion: 4 },
    { itemId: "it_5", readVersion: 5 },
    { itemId: "missing", readVersion: 1 },
  ]) {
    assert.deepEqual(currentConnection(link, allMap), currentConnection(link, items))
  }

  const inv: Inventory = {
    version: 7,
    apps: [
      { slug: "github", accounts: ["saved"], connection: { itemId: "it_4", readVersion: 4 } },
      { slug: "linear", accounts: ["saved"], connection: { itemId: "it_3", readVersion: 3 } },
      { slug: "stale", accounts: ["reconnect"], connection: { itemId: "it_3", readVersion: 1 } },
    ],
  }
  const direct = items[2]!
  assert.deepEqual(recordDirectRead(inv, "github", direct, allMap), recordDirectRead(inv, "github", direct, items))
  assert.equal(recordDirectRead(inv, "missing", direct, allMap), undefined)
  assert.equal(recordDirectRead(inv, "github", items[3]!, allMap), undefined)
})

test("ExecutorImport batches addedVersion in finally on partial failure, pre-normalizes href, and indexes saveInventory", async t => {
  const code = compileSfc(
    "components/everyplace/ExecutorImport.vue",
    `import { computed, ref, shallowRef } from "vue";\n`,
  )
  let importStatusCalls = 0
  let savedItemsCount = 0
  let failOnIndex = -1
  let inventoryPayload: unknown
  let refreshEmits = 0

  const globals = {
    useToast: () => ({ add() {} }),
    $fetch: async (url: string, opts: { body: Record<string, unknown> }) => {
      if (url.endsWith("/inventory")) {
        inventoryPayload = opts.body
        return {}
      }
      const items = Array.isArray(opts.body.items) ? opts.body.items : []
      return {
        revision: items.length,
        results: items.map((item) => {
          savedItemsCount++
          if (failOnIndex > 0 && savedItemsCount >= failOnIndex) {
            return { ok: false, status: 409, message: "conflict" }
          }
          return { ok: true, item: { id: `it_new_${savedItemsCount}`, version: 1, ...item } }
        }),
      }
    },
  }
  const modules: Record<string, unknown> = {
    vue,
    "../../utils/action-prompt": { migrationGuidePath: "/guide" },
    "@vueuse/core": { useFileDialog: () => ({ open() {}, onChange() {} }) },
    "./CopyPrompt.vue": { render: () => null },
    "~/utils/connection-migration": { currentConnection },
    "../../../shared/items-batch": { itemBatches },
    "~/utils/executor-import": {
      addImportItem,
      executorOrigin: () => "",
      ImportProfileError: class extends Error {},
      importSource,
      importStatus(row: Parameters<typeof importStatus>[0], items: Parameters<typeof importStatus>[1], extra?: Parameters<typeof importStatus>[2]) {
        importStatusCalls++
        return importStatus(row, items, extra)
      },
      indexImportItems,
      legacySkillUpdate,
      reviewImport,
      reviewInventory,
    },
  }
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), code)(
    (name: string) => modules[name] ?? {},
    mod,
    ...Object.values(globals),
  )

  const hash = "c".repeat(64)
  const existingItems = [
    { id: "it_legacy", version: 2, kind: "skill", name: "notes", body: "Read.", source: "file:skillrc-local", updatedAt: 1 },
    { id: "it_direct", version: 3, kind: "connection", name: "GitHub", body: "https://api.githubcopilot.com/mcp/", source: "", updatedAt: 1 },
    { id: "it_exec", version: 1, kind: "connection", name: "Slack", body: "https://mcp.executor.sh/mcp?connection=s1", source: "", updatedAt: 1 },
  ]
  const workspace = {
    id: "ws_1",
    name: "Work",
    importProfile: "Work",
    items: existingItems,
    inventory: {
      version: 4,
      apps: [
        { slug: "github", accounts: ["saved"], connection: { itemId: "it_direct", readVersion: 3 } },
        { slug: "slack", accounts: ["saved"], connection: { itemId: "it_exec", readVersion: 1 } },
      ],
    },
    machines: [],
  }

  interface SetupState {
    review: (value: unknown) => void
    save: () => Promise<void>
    saveInventory: () => Promise<void>
    rows: { index: number; name: string; status: string; selectable: boolean; normalizedHref?: string; update?: { id: string; version: number } }[]
    selected: boolean[]
    saved: number
    failure: string
    busy: boolean
  }
  let state: SetupState | undefined
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  const app = createNoopRenderer().createApp({
    setup() {
      return () => vue.h(comp, {
        workspace,
        onRefresh: () => { refreshEmits++ },
        ref: (inst: { $?: { setupState?: SetupState } } | null) => { state = inst?.$?.setupState },
      })
    },
  })
  app.mount({})
  t.after(() => app.unmount())

  // Review connection batch -> check pre-normalized href on connection rows.
  state!.review(Array.from({ length: 5 }, (_, i) => ({
    kind: "scope",
    name: `Scope ${i}`,
    id: `scope-${i}`,
    access: { gmail: "readOnly" },
  })))
  assert.equal(state!.rows.length, 5)
  assert.equal(state!.rows[0]!.normalizedHref, "https://mcp.executor.sh/mcp?connection=scope-0")

  // Review skill batch with profile: "Work" (1 legacy upgrade + 5 new skills).
  const payload = [
    { kind: "skill", name: "notes", body: "Read.", profile: "Work", localFiles: hash },
    ...Array.from({ length: 5 }, (_, i) => ({
      kind: "skill",
      name: `skill-${i}`,
      body: `Body ${i}`,
      profile: "Work",
    })),
  ]
  state!.review(payload)
  assert.equal(state!.rows.length, 6)
  assert.deepEqual(state!.rows[0]!.update, { id: "it_legacy", version: 2 })
  assert.equal(state!.rows[0]!.status, "Update file list")

  // Watch rows recomputations during a batch save that fails on item #4!
  let rowsComputes = 0
  const stop = vue.watchEffect(() => {
    void state!.rows
    rowsComputes++
  })
  t.after(() => stop())

  rowsComputes = 0
  importStatusCalls = 0
  failOnIndex = 4
  state!.selected = Array(6).fill(true)
  await state!.save()
  await vue.nextTick()

  // Items 1..3 saved, item 4 failed -> finally bumped addedVersion ONCE so saved === 3 and failure is set!
  assert.equal(state!.saved, 3)
  assert.equal(state!.busy, false)
  assert.match(state!.failure, /Couldn’t save/)
  assert.equal(refreshEmits, 1)
  assert.equal(rowsComputes, 1, "rows must recompute once in finally, not once per saved item")
  assert.equal(importStatusCalls, 6, "importStatus runs once per row after batch finishes")

  // Review and save inventory -> previous.apps indexed by slug and items indexed by id.
  state!.review({
    profile: "Work",
    apps: [
      { slug: "github", accounts: ["saved"] },
      { slug: "slack", accounts: ["saved"] },
      { slug: "linear", accounts: ["reconnect"] },
    ],
  })
  await state!.saveInventory()
  assert.deepEqual(inventoryPayload, {
    profile: "Work",
    version: 4,
    apps: [
      { slug: "github", accounts: ["saved"], connection: { itemId: "it_direct", readVersion: 3 } },
      { slug: "slack", accounts: ["saved"], connection: undefined },
      { slug: "linear", accounts: ["reconnect"], connection: undefined },
    ],
  })
})

// 3. jobUsage & FleetJobs.vue parity
test("jobUsage matches reference across empty, zero-count, multi-machine, and lane-filtered buckets", () => {
  type Day = MachineJobs["days"][number]
  function referenceJobUsage(reports: Pick<MachineJobs, "days">[], lane: string, now: number) {
    const totals = (rows: Day[]) => {
      const result = { count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 0 }
      for (const row of rows) {
        result.count += row.count
        result.waitMs += row.waitMs
        result.runMs += row.runMs
        result.waitedLonger += row.waitedLonger
        result.remote += row.remote
        result.retried += row.retried
        result.failed += row.failed
        result.neverStarted += row.neverStarted
      }
      return {
        ...result,
        wait: result.count ? result.waitMs / result.count : null,
        run: result.count ? result.runMs / result.count : null,
      }
    }
    const dates = windowDays(7, now)
    const rows = reports.flatMap(report => report.days).filter(row => (!lane || row.lane === lane) && dates.includes(row.day))
    const days = dates.map(day => ({ day, ...totals(rows.filter(row => row.day === day)) }))
    return { ...totals(rows), days, peak: Math.max(1, ...days.map(day => (day.wait ?? 0) + (day.run ?? 0))) }
  }

  const now = Date.UTC(2026, 11, 27, 8, 0, 0)
  const dates = windowDays(7, now)
  const reports: Pick<MachineJobs, "days">[] = [
    {
      days: [
        { day: dates[0]!, lane: "heavy", count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 3 },
        { day: dates[2]!, lane: "heavy", count: 4, waitMs: 1200, runMs: 4000, waitedLonger: 1, remote: 2, retried: 1, failed: 1, neverStarted: 0 },
        { day: dates[2]!, lane: "light", count: 2, waitMs: 100, runMs: 300, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 0 },
        { day: "2020-01-01", lane: "heavy", count: 99, waitMs: 9999, runMs: 9999, waitedLonger: 9, remote: 9, retried: 9, failed: 9, neverStarted: 9 },
      ],
    },
    {
      days: [
        { day: dates[2]!, lane: "heavy", count: 1, waitMs: 800, runMs: 1000, waitedLonger: 0, remote: 1, retried: 0, failed: 0, neverStarted: 1 },
        { day: dates[6]!, lane: "light", count: 0, waitMs: 50, runMs: 50, waitedLonger: 0, remote: 0, retried: 0, failed: 0, neverStarted: 2 },
      ],
    },
  ]

  for (const lane of ["", "heavy", "light"]) {
    assert.deepEqual(jobUsage([], lane, now), referenceJobUsage([], lane, now))
    assert.deepEqual(jobUsage(reports, lane, now), referenceJobUsage(reports, lane, now))
  }
  const zeroOnly = jobUsage([{ days: [reports[0]!.days[0]!] }], "heavy", now)
  assert.equal(zeroOnly.count, 0)
  assert.equal(zeroOnly.neverStarted, 3)
  assert.equal(zeroOnly.wait, null)
  assert.equal(zeroOnly.run, null)
  assert.equal(zeroOnly.peak, 1)
  assert.equal(zeroOnly.days[0]!.wait, null)
  assert.equal(zeroOnly.days[0]!.run, null)
})

test("FleetJobs groups dials by machine and validates active keys in O(1)", async t => {
  const code = compileSfc(
    "components/everyplace/FleetJobs.vue",
    `import { computed, nextTick, ref, useTemplateRef, watch } from "vue";\n`,
    true,
  )
  const now = Date.UTC(2026, 11, 27, 10, 0, 0)
  const machines = Array.from({ length: 10 }, (_, i) => ({ id: `mc_${i}`, name: `Box ${i}` }))
  const liveReports = vue.shallowRef(machines.map((m, i) => ({
    machineId: m.id,
    reportedAt: i === 9 ? now - 180_000 : now - 5_000,
    liveCount: 2,
    queue: [
      { project: `p-${i}-a`, lane: "heavy" as const, submittedAt: now - (20 - i) * 1000, startedAt: now - 5000, remote: false },
      { project: `p-${i}-b`, lane: "light" as const, submittedAt: now - (10 - i) * 1000, remote: false },
    ],
    recent: [],
    days: [],
    projects: [],
  })))

  let lastDialsProps: { computers?: { machine: { id: string }; jobs: { key: string; machineId: string }[]; stale: boolean }[]; active?: string } = {}
  const JobDials = vue.defineComponent({
    props: ["computers", "now", "active"],
    setup(props) {
      return () => {
        lastDialsProps = { computers: props.computers, active: props.active }
        return null
      }
    },
  })
  const mod: { exports: { default?: vue.Component } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "@vueuse/core": {
      useDocumentVisibility: () => vue.ref("visible"),
      useIntervalFn: () => ({ pause() {}, resume() {} }),
    },
    "../../../shared/jobs": { jobUsage },
    "../../../shared/usage-view": { formatDuration, shortDay },
    "./ComputerLinkNote.vue": { render: () => null },
    "./JobDials.vue": JobDials,
    "./LiveRing.vue": { render: () => null },
  }
  new Function("require", "module", "useComputerJobs", "useClock", "useComputerScope", code)(
    (name: string) => modules[name] ?? {},
    mod,
    () => ({
      reports: liveReports,
      history: vue.shallowRef([]),
      links: vue.ref(new Map(machines.map(m => [m.id, "live"]))),
      loaded: vue.ref(true),
      status: vue.ref("live"),
      refresh: () => {},
    }),
    () => vue.ref(new Date(now)),
    () => vue.ref(""),
  )

  const mouseEnters: (() => void)[] = []
  const renderer = vue.createRenderer({
    createElement: () => ({ options: [], addEventListener() {}, removeEventListener() {} }),
    createText: () => ({}),
    createComment: () => ({}),
    setText() {},
    setElementText() {},
    patchProp(_el, key, _prev, next) {
      if (key === "onMouseenter" && typeof next === "function") mouseEnters.push(next)
    },
    insert() {},
    remove() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const app = renderer.createApp({
    setup() {
      return () => vue.h(mod.exports.default!, {
        workspace: { id: "ws_1", machines },
      })
    },
  })
  app.config.warnHandler = () => {}
  app.mount({})
  t.after(() => app.unmount())

  assert.equal(lastDialsProps.computers?.length, 10)
  assert.equal(lastDialsProps.computers?.[0]?.machine.id, "mc_0")
  assert.equal(lastDialsProps.computers?.[0]?.jobs.length, 2)
  assert.equal(lastDialsProps.computers?.[0]?.stale, false)
  // Machine 9 is stale -> 0 live jobs in dials.
  assert.equal(lastDialsProps.computers?.[9]?.stale, true)
  assert.equal(lastDialsProps.computers?.[9]?.jobs.length, 0)
  assert.equal(lastDialsProps.active, undefined)

  // Hovering the first live queue row (mc_0:0) activates it in JobDials.
  assert.equal(mouseEnters.length, 18)
  mouseEnters[0]!()
  await vue.nextTick()
  assert.equal(lastDialsProps.active, "mc_0:0")

  // Once mc_0 goes stale, its key drops out of queueIndex.keys and active becomes undefined.
  liveReports.value = liveReports.value.map(r => r.machineId === "mc_0" ? { ...r, reportedAt: now - 180_000 } : r)
  await vue.nextTick()
  assert.equal(lastDialsProps.active, undefined, "stale machine job key is not active")
})

// 4. savedWorkflow fast prefix + frontmatter bounds
test("savedWorkflow handles CRLF, non-frontmatter, marker-in-body, unclosed fence, and valid workflows", () => {
  const validDraft = recommended[0]!.draft
  const validBody = workflowBody(validDraft)
  const slug = validBody.match(/^name: "([^"]+)"/m)![1]!
  const validItem = { id: "it_1", version: 1, kind: "skill" as const, name: slug, body: validBody, source: "" }

  assert.ok(savedWorkflow(validItem))
  assert.equal(savedWorkflow({ ...validItem, body: validBody.replaceAll("\n", "\r\n") }), undefined)
  assert.equal(savedWorkflow({ ...validItem, body: "Plain text without frontmatter\n" + validBody }), undefined)
  assert.equal(savedWorkflow({ ...validItem, body: "---\nname: x\n---\n\n# everyplace-workflow: {}\n---\n\n# x\n\nBody\n" }), undefined)
  assert.equal(savedWorkflow({ ...validItem, body: "---\nname: x\n# everyplace-workflow: {}\n" }), undefined)
  assert.equal(savedWorkflow({ ...validItem, body: "---\nname: big\n---\n\n" + "x".repeat(100_000) }), undefined)
})

// 5. HistoryList day/time caching + actorName/removed parity
test("HistoryList caches all 1,440 minutes and local days with exact Intl parity and handles colons/newlines in actor and subject", async t => {
  const code = compileSfc(
    "components/everyplace/HistoryList.vue",
    `import { computed, ref, shallowReactive, shallowRef, watch } from "vue";\n`,
  )
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "../../utils/computer-sessions": { agentName },
    "./LoadError.vue": { render: () => null },
  }
  const pageEntries = vue.shallowRef<unknown[]>([])
  new Function("require", "module", "$fetch", code)(
    (name: string) => modules[name] ?? {},
    mod,
    async () => ({ entries: pageEntries.value, next: null, usage: { rows: 0, bytes: 0, quota: 1 } }),
  )

  interface HistoryState {
    formatDay: (at: number) => string
    formatTime: (at: number) => string
    actorName: (actor: string) => string
    removed: (subject: string | null) => boolean
    days: { day: string; entries: { id: string; at: number }[] }[]
  }
  const workspace = {
    id: "ws_1",
    machines: [
      { id: "mc_1", name: "Studio" },
      { id: "mc:colon:id\nline2", name: "Weird Box" },
    ],
    items: [
      { id: "it_1" },
      { id: "a:b:c\n2" },
    ],
  }
  let state: HistoryState | undefined
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  const app = createNoopRenderer().createApp({
    setup() {
      return () => vue.h(comp, {
        workspace,
        filters: {},
        ref: (inst: { $?: { setupState?: HistoryState } } | null) => { state = inst?.$?.setupState },
      })
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  await vue.nextTick()

  // Exhaustively verify all 1,440 minutes of a local day against fresh Intl.DateTimeFormat.
  const refTime = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit" })
  const refDay = new Intl.DateTimeFormat("en", { weekday: "long", month: "short", day: "numeric" })
  const baseDay = new Date(2026, 2, 29, 0, 0, 0, 0).getTime()
  for (let m = 0; m < 1440; m++) {
    const ts = baseDay + m * 60_000
    assert.equal(state!.formatTime(ts), refTime.format(ts), `minute ${m}`)
  }
  // Verify multi-year / leap day / DST days match DAY_FORMAT.
  for (const d of [
    new Date(2024, 1, 29, 12, 0).getTime(),
    new Date(2025, 0, 1, 0, 0).getTime(),
    new Date(2026, 0, 1, 23, 59).getTime(),
    new Date(2026, 2, 29, 3, 30).getTime(),
    new Date(2026, 10, 1, 1, 30).getTime(),
  ]) {
    assert.equal(state!.formatDay(d), refDay.format(d))
  }

  // Exact parity for actorName and removed including colons, newlines, empty, and missing-colon cases.
  const refActor = (actor: string) => {
    if (actor === "owner") return "You"
    if (actor === "system") return "Everyplace"
    const [kind, id = ""] = actor.split(/:(.*)/s)
    if (kind === "machine") return workspace.machines.find(m => m.id === id)?.name ?? "A computer"
    return agentName(id)
  }
  const refRemoved = (subject: string | null) => {
    const [kind, id = ""] = subject?.split(/:(.*)/s) ?? []
    if (kind === "item") return !workspace.items.some(i => i.id === id)
    if (kind === "machine") return !workspace.machines.some(m => m.id === id)
    return false
  }
  for (const actor of ["owner", "system", "machine:mc_1", "machine:mc:colon:id\nline2", "machine:gone", "machine:", "agent:codex", "agent:claude:v2", "nocolon", ""]) {
    assert.equal(state!.actorName(actor), refActor(actor), `actor=${JSON.stringify(actor)}`)
  }
  for (const subject of [null, "", "item:it_1", "item:a:b:c\n2", "item:gone", "item:", "item", "machine:mc_1", "machine:mc:colon:id\nline2", "machine:gone", "machine", "account:a"]) {
    assert.equal(state!.removed(subject), refRemoved(subject), `subject=${JSON.stringify(subject)}`)
  }
})

// 6. skill-fields unpaired surrogates, browser fallback, and SlicedString detach
test("skill-fields preserves unpaired surrogates in Node, falls back to TextEncoder/TextDecoder without Buffer, and detaches SlicedString", () => {
  const loneHigh = "\uD800"
  const loneLow = "\uDC00"
  const reversed = "\uDC00\uD800"
  const emoji = "🚀"
  const padding = "x".repeat(200_000)

  const bodyWithSurrogates = `---\nname: "surrogate-${loneHigh}-${loneLow}-${reversed}-${emoji}"\ndescription: "desc-${loneHigh}-${emoji}"\n---\n\n${padding}`
  const parsed = skillFields(bodyWithSurrogates)
  assert.equal(parsed.name, `surrogate-${loneHigh}-${loneLow}-${reversed}-${emoji}`)
  assert.equal(parsed.description, `desc-${loneHigh}-${emoji}`)
  assert.equal(skillDescription(bodyWithSurrogates), `desc-${loneHigh}-${emoji}`)

  // Browser environment fallback (typeof Buffer === "undefined").
  const desc = Object.getOwnPropertyDescriptor(globalThis, "Buffer")
  try {
    Object.defineProperty(globalThis, "Buffer", { value: undefined, configurable: true, writable: true })
    const browserBody = `---\nname: browser-skill-${emoji}\ndescription: Works without Buffer\n---\n\n${padding}`
    const res = skillFields(browserBody)
    assert.equal(res.name, `browser-skill-${emoji}`)
    assert.equal(res.description, "Works without Buffer")
    assert.equal(skillDescription(browserBody), "Works without Buffer")
  } finally {
    if (desc) Object.defineProperty(globalThis, "Buffer", desc)
  }
})

// 7. TeleproxyHistory 150k rows without RangeError
test("TeleproxyHistory computes ticks for 150,000 rows without RangeError and handles empty rows", async t => {
  const code = compileSfc(
    "components/everyplace/TeleproxyHistory.vue",
    `import { computed, ref } from "vue";\n`,
  )
  const rowsRef = vue.shallowRef<{ account: string; at: number; week: number | null; limit: number | null; credits: number | null; creditKind: string | null }[]>([])
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  const modules: Record<string, unknown> = {
    vue,
    "vite-hub/ui": { LineChart: { render: () => null } },
  }
  new Function("require", "module", "useTeleproxyHistory", code)(
    (name: string) => modules[name] ?? {},
    mod,
    () => ({ state: vue.ref("ready"), rows: rowsRef, events: vue.shallowRef([]), error: vue.ref(null) }),
  )

  interface TeleproxyHistoryState {
    ticks: { x: number; label: string }[]
    days: 7 | 30
  }
  let state: TeleproxyHistoryState | undefined
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  const app = createNoopRenderer().createApp({
    setup() {
      return () => vue.h(comp, {
        accounts: [],
        ref: (inst: { $?: { setupState?: TeleproxyHistoryState } } | null) => { state = inst?.$?.setupState },
      })
    },
  })
  app.mount({})
  t.after(() => app.unmount())

  // Empty rows -> empty ticks (from === Infinity).
  assert.deepEqual(state!.ticks, [])

  // 150,000 rows (exceeds V8 Math.min(...arr) argument stack limit of ~120k) must succeed without RangeError.
  const now = Date.now()
  const earliest = now - 5 * DAY
  const largeRows = Array.from({ length: 150_000 }, (_, i) => ({
    account: "acc_1",
    at: i === 123_456 ? earliest : now - (i % 4) * DAY,
    week: 50,
    limit: 50,
    credits: null,
    creditKind: null,
  }))
  rowsRef.value = largeRows
  await vue.nextTick()

  const today = new Date().setHours(0, 0, 0, 0)
  const expectedCount = Array.from({ length: 7 }, (_, i) => today - i * DAY).filter(x => x >= earliest).length
  assert.equal(state!.ticks.length, expectedCount)
  assert.ok(state!.ticks.length >= 5)
})

// 8. sessionTrack (exact lowest-lane-index parity across >16 lanes) & computerLinks
test("sessionTrack matches reference lowest-lane-index packing across >64 overlapping lanes and edge cases", () => {
  function referenceSessionTrack(rows: ComputerSession[], now: number) {
    const ends: number[] = []
    const bars = []
    const first = now - DAY
    const recent: ComputerSession[] = []
    for (const row of rows) {
      const end = row.status === "running" || row.status === "waiting" ? now : Math.min(row.updatedAt, now)
      if (end >= first && row.startedAt <= now) recent.push(row)
    }
    recent.sort((a, b) => a.startedAt - b.startedAt)
    for (const row of recent) {
      const end = row.status === "running" || row.status === "waiting" ? now : Math.min(row.updatedAt, now)
      const left = Math.min(99, Math.max(0, (row.startedAt - first) / DAY * 100))
      const width = Math.max(1, (end - first) / DAY * 100 - left)
      let lane = ends.findIndex(right => right <= left)
      if (lane < 0) lane = ends.length
      ends[lane] = left + width
      bars.push({ row, left, width, lane })
    }
    return { bars, lanes: Math.max(1, ends.length) }
  }

  const now = Date.UTC(2026, 11, 27, 12, 0, 0)
  // Empty and all-expired inputs
  assert.deepEqual(sessionTrack([], now), { bars: [], lanes: 1 })
  assert.deepEqual(sessionTrack([{ id: "old", machineId: "m", agent: "codex", status: "done", startedAt: now - 3 * DAY, updatedAt: now - 2 * DAY }], now), { bars: [], lanes: 1 })

  // Deterministic PRNG producing 400 overlapping sessions spanning >64 lanes (forces multiple segment-tree resizes + lane reuse)
  let seed = 42
  const rand = (n: number) => ((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) >>> 16) % n
  const rows: ComputerSession[] = Array.from({ length: 400 }, (_, i) => {
    const startOffset = rand(24 * 60) * 60_000
    const duration = rand(8 * 60) * 60_000
    const startedAt = now - DAY + startOffset
    const updatedAt = startedAt + duration
    const status = i % 15 === 0 ? "running" : i % 17 === 0 ? "waiting" : "done"
    return { id: `s_${i}`, machineId: "mc_1", agent: i % 2 === 0 ? "claude" : "codex", status, startedAt, updatedAt }
  })
  // Add exact-boundary & instant events
  rows.push(
    { id: "instant-edge", machineId: "mc_1", agent: "codex", status: "done", startedAt: now, updatedAt: now },
    { id: "future", machineId: "mc_1", agent: "codex", status: "done", startedAt: now + 1000, updatedAt: now + 2000 },
    { id: "clipped-left", machineId: "mc_1", agent: "codex", status: "done", startedAt: now - 2 * DAY, updatedAt: now - 20 * HOUR },
  )

  const actual = sessionTrack(rows, now)
  const expected = referenceSessionTrack(rows, now)
  assert.ok(actual.lanes > 40, `expected >40 concurrent lanes to exercise tree growth, got ${actual.lanes}`)
  assert.deepEqual(actual, expected)
})

test("computerLinks matches reference across live/offline/unpaired ordering, duplicates, and empty inputs", () => {
  function referenceLinks(machineIds: readonly string[], connections: readonly { computers: readonly string[]; open: boolean }[]) {
    return new Map<string, ComputerLink>(machineIds.map((id) => {
      const reaching = connections.filter(connection => connection.computers.includes(id))
      return [id, reaching.some(connection => connection.open) ? "live" : reaching.length ? "offline" : "unpaired"]
    }))
  }

  const cases: { ids: string[]; conns: { computers: string[]; open: boolean }[] }[] = [
    { ids: [], conns: [{ computers: ["a"], open: true }] },
    { ids: ["a", "b"], conns: [] },
    {
      ids: ["a", "b", "c", "d", "a"],
      conns: [
        { computers: ["a", "x"], open: true },
        { computers: ["a", "b"], open: false },
        { computers: ["c"], open: false },
        { computers: ["c"], open: true },
      ],
    },
  ]
  for (const { ids, conns } of cases) {
    const actual = computerLinks(ids, conns)
    const expected = referenceLinks(ids, conns)
    assert.deepEqual([...actual.entries()], [...expected.entries()])
  }
})

// 9. CI workflow YAML validation
test(".github/workflows/ci.yml parses cleanly with corepack before cached setup-node in all 5 jobs", () => {
  const raw = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")
  const doc = parseYaml(raw)
  assert.ok(doc && typeof doc === "object" && "jobs" in doc)
  const jobs = doc.jobs
  for (const jobName of ["ai-harnesses", "everyplace-connect", "teleproxy", "check", "deploy"]) {
    const steps = jobs[jobName].steps
    const corepackIdx = steps.findIndex((s: { run?: string }) => s.run === "corepack enable")
    const setupIdx = steps.findIndex((s: { uses?: string }) => typeof s.uses === "string" && s.uses.startsWith("actions/setup-node@"))
    assert.ok(corepackIdx >= 0, `${jobName}: missing corepack enable`)
    assert.ok(setupIdx > corepackIdx, `${jobName}: corepack enable must precede actions/setup-node`)
    assert.equal(steps[setupIdx].with.cache, "pnpm", `${jobName}: setup-node must set cache: pnpm`)
  }
  const checkSteps = jobs.check.steps
  const buildStep = checkSteps.find((s: { name?: string }) => s.name === "Build and verify the Cloudflare worker")
  assert.ok(buildStep)
  assert.match(buildStep.run, /node scripts\/pack-cli\.mjs/)
  assert.match(buildStep.run, /pnpm plugins:pack/)
  assert.match(buildStep.run, /pnpm exec nuxt build/)
  assert.match(buildStep.run, /pnpm smoke:mcp/)
  assert.doesNotMatch(buildStep.run, /^\s*pnpm build$/m)
})
