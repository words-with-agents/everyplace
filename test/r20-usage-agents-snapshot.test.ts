import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test, type TestContext } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, compileTemplate, parse } from "vue/compiler-sfc"
import { renderToString } from "vue/server-renderer"
import * as computer from "../app/utils/computer.ts"
import { initializeWorkspaces } from "../server/utils/everyplace.ts"
import { agentRows, saveUsageFromToken, workspaceUsageResponse, type WorkspaceUsageRequest } from "../server/utils/usage.ts"
import * as usageCost from "../shared/usage-cost.ts"
import * as usageView from "../shared/usage-view.ts"
import type { UsageSnapshot, UsageSnapshotRow } from "../shared/usage-view.ts"
import { pairComputer, testDb, byId } from "./helpers.ts"

const now = Date.parse("2026-12-20T12:00:00Z")
const dayAt = (ago: number) => usageView.utcDay(now - ago * 86_400_000)
const counts = (calls: number) => ({ calls, errors: 0, timed: calls, durationMs: calls * 10 })
const session = (name: string, calls = 1): UsageSnapshotRow => ({ kind: "session", name, server: "", ...counts(calls) })
const tool = (name: string, calls = 1): UsageSnapshotRow => ({ kind: "tool", name, server: "", ...counts(calls) })
const skill = (name: string, calls = 1): UsageSnapshotRow => ({ kind: "skill", name, server: "", ...counts(calls) })
const mcp = (name: string, calls = 1): UsageSnapshotRow => ({ kind: "mcp", name, server: "github", ...counts(calls) })
const model = (source: "claude" | "codex", name: string, input: number): UsageSnapshotRow =>
  ({ kind: "model", source, tokens: { input, cacheRead: input * 2, cacheWrite: 5, output: 7 }, name, server: "", ...counts(2) })

/** Everything that the Agents tab, the filters and the header compute from the loaded usage. */
function agentsPage(source: UsageSnapshot[], options: { range: usageView.UsageRange; machineId?: string; hidden?: usageCost.UsageProvider[] }) {
  const opts = { ...options, now }
  return {
    machines: usageView.machineIds(source),
    hasRows: usageView.hasUsageRows(source),
    days: source.filter(s => s.rows.length).map(s => `${s.machineId} ${s.day}`),
    merged: usageCost.mergeUsage(source, opts),
    previous: usageCost.previousUsage(source, opts),
    byMachine: [...usageCost.mergeUsageByMachine(source, opts)],
    sessions: usageView.summarize(source, opts).sessions,
    daily: (["model", "provider", "computer", "type"] as const).map(group => [...usageCost.dailyTokens(source, group, opts)]),
  }
}

async function fixture() {
  const db = testDb()
  const [workspace] = await initializeWorkspaces(db, "owner")
  const id = workspace!.id
  const pair = async (name: string) => (await pairComputer(db, "owner", id, name)).machineId
  const read = async (request: WorkspaceUsageRequest, etag?: string) => {
    const result = await workspaceUsageResponse(db, "owner", id, request, etag, now)
    if (result.status === 304) return { status: 304 as const, etag: result.etag, raw: "", snapshots: [] }
    assert.ok("rawJson" in result)
    return { status: 200 as const, etag: result.etag, raw: result.rawJson, snapshots: (JSON.parse(result.rawJson) as { snapshots: UsageSnapshot[] }).snapshots }
  }
  return { db, id, pair, read }
}

test("the agents format gives the Agents tab the same numbers as the full one, for every period, computer and provider", async () => {
  const { db, pair, read } = await fixture()
  const [laptop, office, toolsOnly] = [await pair("Laptop"), await pair("Office"), await pair("Tools only")]
  for (let ago = 0; ago < 90; ago++) {
    const save = (machineId: string, rows: UsageSnapshotRow[]) => saveUsageFromToken(db, byId(machineId), { day: dayAt(ago), updatedAt: now - ago * 1000, rows }, now)
    await save(laptop, ago % 4 === 0
      ? [tool("Bash", 3), mcp("search"), skill("review")]
      : [tool("Bash", 5), session("claude", 2), mcp("search"), model("claude", "claude-opus-4-6", 100 + ago), model("codex", "gpt-5.4", 50 + ago), skill("review"), session("codex")])
    if (ago < 40) await save(office, ago % 5 === 0 ? [] : [session("proxy"), session("claude"), model("claude", "unpriced-model", ago + 1), tool("Read")])
    // A computer that shared only tools on its oldest days still covers the period before.
    await save(toolsOnly, ago < 10 ? [model("codex", "gpt-5.4", 9), tool("Bash")] : [mcp("search", 4), tool("Bash")])
  }
  const full = await read({ format: "snapshots" })
  const agents = await read({ format: "agents" })
  assert.ok(agents.raw.length < full.raw.length)
  assert.ok(usageCost.previousUsage(full.snapshots, { range: 30, machineId: toolsOnly, now }), "tool-only days count as coverage")

  for (const [i, snapshot] of full.snapshots.entries()) {
    const kept = snapshot.rows.filter(row => row.kind === "session" || row.kind === "model")
    assert.deepEqual(agents.snapshots[i], { ...snapshot, rows: kept.length ? kept : snapshot.rows.slice(0, 1) })
  }
  for (const range of usageView.usageRanges) {
    for (const machineId of [undefined, laptop, office, toolsOnly, "mc_missing"]) {
      for (const hidden of [[], ["claude"], ["codex"], ["claude", "codex"]] as usageCost.UsageProvider[][]) {
        const options = { range, machineId, hidden }
        assert.deepEqual(agentsPage(agents.snapshots, options), agentsPage(full.snapshots, options), JSON.stringify(options))
      }
    }
    const [shortFull, shortAgents] = [await read({ format: "snapshots", days: range }), await read({ format: "agents", days: range })]
    assert.deepEqual(agentsPage(shortAgents.snapshots, { range }), agentsPage(shortFull.snapshots, { range }))
  }
})

test("the agents format answers 304 only to its own ETag, and to nothing once usage changes", async () => {
  const { db, id, pair, read } = await fixture()
  const empty = await read({ format: "agents" })
  assert.equal(empty.raw, '{"snapshots":[]}')
  assert.notEqual(empty.etag, (await read({ format: "snapshots" })).etag, "an empty profile has two ETags too")

  const laptop = await pair("Laptop")
  const save = (updatedAt: number, rows: UsageSnapshotRow[]) => saveUsageFromToken(db, byId(laptop), { day: dayAt(0), updatedAt, rows }, now)
  await save(now - 1000, [session("claude"), tool("Bash")])
  assert.equal((await read({ format: "agents" }, empty.etag)).status, 200)

  const [agents, full] = [await read({ format: "agents" }), await read({ format: "snapshots" })]
  assert.notEqual(agents.etag, full.etag)
  assert.equal((await read({ format: "agents" }, agents.etag)).status, 304)
  assert.equal((await read({ format: "snapshots" }, full.etag)).status, 304)
  const crossed = await read({ format: "agents" }, full.etag)
  assert.deepEqual([crossed.status, crossed.raw, crossed.etag], [200, agents.raw, agents.etag])
  const back = await read({ format: "snapshots" }, agents.etag)
  assert.deepEqual([back.status, back.raw, back.etag], [200, full.raw, full.etag])
  assert.equal((await read({ format: "agents", days: 7 }, agents.etag)).status, 200)
  await assert.rejects(workspaceUsageResponse(db, "stranger", id, { format: "agents" }, agents.etag, now), { status: 404 })
  await assert.rejects(workspaceUsageResponse(db, "stranger", id, { format: "agents" }, null, now), { status: 404 })

  await save(now, [session("claude", 5), tool("Bash")])
  const changed = await read({ format: "agents" }, agents.etag)
  assert.equal(changed.status, 200)
  assert.equal(changed.snapshots[0]!.rows[0]!.calls, 5)
})

const M = '{"kind":"model","source":"claude","tokens":{"input":1,"cacheRead":0,"cacheWrite":0,"output":1},"name":"m","server":"","calls":1}'
const S = '{"kind":"session","name":"claude","server":"","calls":1}'
const T = '{"kind":"tool","name":"Bash","server":"","calls":1}'

test("agentRows cuts compact rows at every position", () => {
  for (const [rows, kept] of [
    [[], []], [[T], [T]], [[T, T.replace("Bash", "Read")], [T]], [[S], [S]], [[M], [M]],
    [[M, T, S], [M, S]], [[T, M, T, S, T], [M, S]], [[S, M, T], [S, M]], [[T, T, M], [M]],
  ] as const) assert.equal(agentRows(`[${rows.join(",")}]`), `[${kept.join(",")}]`)
  const tokensLast = '{"kind":"model","name":"m","tokens":{"input":1}}'
  assert.equal(agentRows(`[${tokensLast},${T},${tokensLast}]`), `[${tokensLast},${tokensLast}]`)
})

test("agentRows returns JSON of any other shape whole", () => {
  for (const [why, rows] of [
    ["pretty-printed", `[\n  ${T},\n  ${M}\n]`],
    ["spaces", `[${T}, ${M}]`],
    ["empty with a space", "[ ]"],
    ["an escape", `[${T.replace("Bash", '\\"kind\\":')},${M}]`],
    ["a unicode escape in a kind", `[${T},${S.replace("session", "sess\\u0069on")}]`],
    ["kind after another key", `[${T},{"name":"m","kind":"model","calls":1}]`],
    ["kind twice", `[${T},{"kind":"tool","kind":"model","name":"m"}]`],
    ["a next row that starts with another key", `[${M},{"name":"Bash","kind":"tool"}]`],
    ["a first row that starts with another key", `[{"name":"Bash","kind":"tool"},${T}]`],
    ["a nested kind", `[{"kind":"tool","extra":{"kind":"model","name":"decoy"},"name":"x"},${T}]`],
    ["a nested array", `[{"kind":"tool","extra":[${T},${M}]},${T}]`],
    ["a row break inside a name", `[${M.replace('"m"', '"a},{b"')},${T}]`],
    ["a value after the last row", `[${M},5]`],
    ["a value before a row", `[null,${M},${T}]`],
    ["no objects", "[1,2]"],
    ["not an array", '{"kind":"model"}'],
    ["null", "null"],
    ["cut short", `[${T},{"kind":"model"`],
    ["no text", ""],
  ] as const) assert.equal(agentRows(rows), rows, why)
})

test("agentRows never loses a session or model row, whatever the stored JSON looks like", () => {
  let seed = 7
  const pick = <T>(values: readonly T[]) => values[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % values.length]!
  const names = ["a", "a},{b", "{", "}", "[", "]", 'q"q', "\\", '"kind":"model"', "},{\"kind\":\"model\"", "é", ":", "x y"]
  const isAgent = (row: unknown) => ["session", "model"].includes((row as { kind?: string } | null)?.kind ?? "")
  for (let i = 0; i < 5000; i++) {
    const rows = Array.from({ length: pick([0, 1, 2, 3, 6]) }, () => {
      const kind = ["kind", pick(["session", "model", "tool", "skill", "mcp", "other"])] as const
      const rest = [["name", pick(i % 2 ? names : ["a", "b"])], ["tokens", pick([{ input: 1 }, { kind: "model" }, [{ kind: "session" }], undefined])]] as const
      return i % 7 === 0 && pick([true, false]) ? pick([null, 1, "x", [], {}]) : Object.fromEntries(pick([[kind, ...rest], [rest[0], kind, rest[1]], [kind, ...rest]]))
    })
    const stored = JSON.stringify(rows, null, i % 11 ? 0 : 1)
    const kept = JSON.parse(agentRows(stored)) as unknown[]
    assert.deepEqual(kept.filter(isAgent), JSON.parse(stored).filter(isAgent), stored)
    assert.equal(kept.length > 0, rows.length > 0, stored)
  }
})

test("a day whose JSON has another shape reaches the page with all its rows, next to the days that were cut", async () => {
  const { db, pair, read } = await fixture()
  const laptop = await pair("Laptop")
  const insert = db.$client.prepare("INSERT INTO usage_days (machine_id, day, updated_at, rows) VALUES (?,?,?,?)")
  const spaced = JSON.stringify([tool("Bash"), model("claude", "claude-opus-4-6", 10), session("claude")], null, 2)
  insert.run(laptop, dayAt(1), now, spaced)
  insert.run(laptop, dayAt(0), now, JSON.stringify([tool("Bash"), model("claude", "claude-opus-4-6", 10), session("claude")]))
  const [full, agents] = [await read({ format: "snapshots" }), await read({ format: "agents" })]
  assert.deepEqual(agents.snapshots.map(s => s.rows.map(row => row.kind)), [["tool", "model", "session"], ["model", "session"]])
  assert.deepEqual(agentsPage(agents.snapshots, { range: 30 }), agentsPage(full.snapshots, { range: 30 }))
})

interface Request { query: { format: string }; resolve: (value: object) => void; reject: (error: Error) => void }

function mountUsage(t: TestContext, early?: (view: Record<string, unknown>) => void) {
  const source = readFileSync(new URL("../app/components/everyplace/UsageView.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "UsageView.vue" })
  const { content } = compileScript(descriptor, { id: "UsageView.vue" })
  const { code } = transformSync(`import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
  const workspace = { id: "personal", machines: [{ id: "one", name: "Laptop" }, { id: "two", name: "Desktop" }] }
  const requests: Request[] = []
  const mounted: (() => void)[] = []
  const modules: Record<string, unknown> = {
    vue: { ...vue, onMounted: (run: () => void) => mounted.push(run) },
    "../../../shared/usage-view": usageView, "../../../shared/usage-cost": usageCost, "../../utils/computer": computer,
    "@vueuse/core": { useLocalStorage: (_: string, value: unknown) => vue.ref(value), useEventListener() {} },
  }
  const globals = {
    useEveryplaceSession: () => ({ data: vue.ref() }), useComputerScope: () => vue.ref(""), useClock: () => vue.ref(new Date(now)),
    useComputerJobs: () => ({ reports: vue.ref([]) }),
    $fetch: (_url: string, options: { query: { format: string } }) => {
      const { promise, resolve, reject } = Promise.withResolvers<object>()
      requests.push({ query: options.query, resolve, reject })
      return promise
    },
  }
  const module: { exports: { default?: vue.Component } } = { exports: {} }
  new Function("require", "module", ...Object.keys(globals), code)((name: string) => modules[name] ?? {}, module, ...Object.values(globals))
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} } as never).createApp({ ...module.exports.default, render: () => null } as vue.Component, { workspace })
  const view = (app.mount({}) as unknown as { $: { setupState: Record<string, unknown> } }).$.setupState
  t.after(() => app.unmount())
  early?.(view)
  for (const run of mounted) run()
  const template = compileTemplate({ source: descriptor.template!.content, filename: "UsageView.vue", id: "UsageView.vue", compilerOptions: { expressionPlugins: ["typescript"] } })
  const rendered: { exports: { render?: vue.RenderFunction } } = { exports: {} }
  new Function("require", "module", "exports", transformSync(template.code, { loader: "ts", format: "cjs" }).code)(() => vue, rendered, rendered.exports)
  const text = async () => {
    const preview = vue.createSSRApp({ setup: () => ({ ...view, workspace }), render: rendered.exports.render! })
    preview.config.warnHandler = () => {}
    preview.component("LoadError", { props: ["title", "description"], render(this: { title: string; description?: string }) { return vue.h("p", `${this.title}. ${this.description ?? ""}`) } })
    preview.component("UsageActivity", { props: ["summary"], render(this: { summary: usageView.UsageSummary }) { return vue.h("p", `Tool calls: ${this.summary.totals.activity.calls}`) } })
    for (const name of ["PageHeader", "CopyPrompt", "UsageBars", "UsageTrend", "UsageQuota", "UsageSharing", "UiIcon", "UiButton", "UiSkeleton", "UiTooltip", "LazyUiModal"]) preview.component(name, { render: () => null })
    return renderToString(preview)
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const show = async (tab: string) => { view.tab = tab; await settle() }
  return { view, requests, text, settle, show, formats: () => requests.map(request => request.query.format) }
}

const fullDay = { snapshots: [{ machineId: "one", day: dayAt(0), rows: [session("claude", 2), model("claude", "claude-opus-4-6", 100), tool("Bash", 6), mcp("search", 3)] }] }
const cut = (body: { snapshots: UsageSnapshot[] }) => ({ snapshots: body.snapshots.map(s => ({ ...s, rows: JSON.parse(agentRows(JSON.stringify(s.rows))) as UsageSnapshotRow[] })) })
const NO_TOOLS = /No tool activity/
const LOADING = /Loading usage/
const FAILED = /Usage unavailable/

test("Usage opens with the agents format and loads tools once, when somebody opens Tools", async t => {
  const page = mountUsage(t)
  assert.deepEqual(page.formats(), ["agents"])
  page.requests[0]!.resolve(cut(fullDay))
  await page.settle()
  assert.match(await page.text(), /claude-opus-4-6/)

  await page.show("tools")
  assert.deepEqual(page.formats(), ["agents", "snapshots"])
  assert.match(await page.text(), LOADING)
  assert.doesNotMatch(await page.text(), /No tool activity|Tool calls|claude-opus-4-6/)
  await page.show("agents")
  assert.match(await page.text(), /claude-opus-4-6/, "Agents stays readable while the tools load")
  await page.show("tools")
  assert.equal(page.requests.length, 2, "a second visit joins the request on its way")
  page.requests[1]!.resolve(fullDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)

  for (const tab of ["agents", "tools", "limitations", "tools"]) await page.show(tab)
  assert.equal(page.requests.length, 2)
  void (page.view.load as () => Promise<void>)()
  assert.equal(page.formats()[2], "snapshots", "a refresh on Tools asks for the tools again")
})

test("tools that fail to load show as failed, never as empty, and load on a retry or the next visit", async t => {
  const page = mountUsage(t)
  page.requests[0]!.resolve(cut(fullDay))
  await page.settle()
  await page.show("tools")
  page.requests[1]!.reject(new Error("offline"))
  await page.settle()
  const failed = await page.text()
  assert.match(failed, FAILED)
  assert.doesNotMatch(failed, /No tool activity|No usage shared|last loaded data|Tool calls|claude-opus-4-6/)

  await page.show("agents")
  assert.match(await page.text(), /claude-opus-4-6/)
  await page.show("tools")
  assert.equal(page.formats()[2], "snapshots")
  assert.match(await page.text(), LOADING)
  page.requests[2]!.reject(new Error("offline"))
  await page.settle()
  void (page.view.load as () => Promise<void>)()
  page.requests[3]!.resolve(fullDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)
  assert.doesNotMatch(await page.text(), FAILED)

  void (page.view.load as () => Promise<void>)()
  page.requests[4]!.reject(new Error("offline"))
  await page.settle()
  assert.match(await page.text(), /last loaded data[\s\S]*Tool calls: 9/)
})

test("a page that starts on Tools asks for the full format once", async t => {
  const page = mountUsage(t, view => { view.tab = "tools" })
  await page.settle()
  assert.deepEqual(page.formats(), ["snapshots"])
  assert.match(await page.text(), LOADING)
  page.requests[0]!.resolve(fullDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)
  await page.show("agents")
  assert.match(await page.text(), /claude-opus-4-6/)
  assert.equal(page.requests.length, 1)
})

test("answers that arrive out of order never replace the tools with less", async t => {
  const page = mountUsage(t)
  await page.show("tools")
  assert.deepEqual(page.formats(), ["agents", "snapshots"])
  page.requests[1]!.resolve(fullDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)
  page.requests[0]!.resolve(cut(fullDay))
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)

  // An Agents refresh that lands after somebody opened Tools leaves no tools, so they load again.
  await page.show("agents")
  void (page.view.load as () => Promise<void>)()
  assert.equal(page.formats()[2], "agents")
  await page.show("tools")
  assert.equal(page.requests.length, 3)
  page.requests[2]!.resolve(cut(fullDay))
  await page.settle()
  assert.equal(page.formats()[3], "snapshots")
  assert.doesNotMatch(await page.text(), NO_TOOLS)
  page.requests[3]!.resolve(fullDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)
})

test("a late failure of the first request does not mark loaded tools as failed", async t => {
  const page = mountUsage(t)
  await page.show("tools")
  page.requests[1]!.resolve(fullDay)
  page.requests[0]!.reject(new Error("offline"))
  await page.settle()
  assert.doesNotMatch(await page.text(), FAILED)
  assert.equal(page.view.loading, false)
})

test("tool-only days keep their computer in the filter, and an empty profile needs no second request", async t => {
  const toolDay = { snapshots: [{ machineId: "two", day: dayAt(0), rows: [tool("Bash", 6), mcp("search", 3)] }] }
  const page = mountUsage(t)
  page.requests[0]!.resolve(cut(toolDay))
  await page.settle()
  assert.deepEqual((page.view.machines as { id: string }[]).map(m => m.id), ["two"])
  assert.match(await page.text(), /No agent usage in this period/)
  await page.show("tools")
  page.requests[1]!.resolve(toolDay)
  await page.settle()
  assert.match(await page.text(), /Tool calls: 9/)
  ;(page.view.selectComputer as (id: string) => void)("one")
  assert.match(await page.text(), /No tool activity in this period on this computer/)

  const empty = mountUsage(t)
  empty.requests[0]!.resolve({ snapshots: [] })
  await empty.settle()
  await empty.show("tools")
  assert.equal(empty.requests.length, 1)
  assert.match(await empty.text(), /No usage shared yet/)
})
