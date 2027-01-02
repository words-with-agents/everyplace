import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { apikey } from "../server/databases/default/auth.ts"
import { history, historyUsage } from "../server/databases/default/history.ts"
import { deleteItem, removeMachine, initializeWorkspaces, saveItem, setPrimary } from "../server/utils/everyplace.ts"
import { closedHour, deviceQuota, queueReset } from "../server/utils/teleproxy.ts"
import { HISTORY_QUOTA, historyId, historyPage, HistoryQuery, recordHistory, recordHistoryBatch, workspaceHistoryResponse } from "../server/utils/history.ts"
import { defineHistory, historyTypes, readHistory } from "../shared/history/types.ts"
import { pairComputer, testDb } from "./helpers.ts"

const skill = { kind: "skill" as const, name: "pdf-tools", body: "---\nname: pdf-tools\n---\nUse it." }
const page = (db: ReturnType<typeof testDb>, id: string, filters: Record<string, unknown> = {}) =>
  historyPage(db, id, v.parse(HistoryQuery, filters))

async function workspace() {
  const db = testDb()
  const [space] = await initializeWorkspaces(db, "u1")
  return { db, id: space!.id }
}

test("an item's history outlives the item, and edits within ten minutes become one row", async () => {
  const { db, id } = await workspace()
  const created = await saveItem(db, "u1", id, skill)
  const once = await saveItem(db, "u1", id, { ...skill, id: created.id, version: 1, body: skill.body + "\nAgain." })
  await saveItem(db, "u1", id, { ...skill, id: created.id, version: once.version, body: skill.body + "\nThird." })
  await deleteItem(db, "u1", id, created.id)

  const { entries, usage } = await page(db, id, { subject: `item:${created.id}` })
  assert.deepEqual(entries.map(e => [e.type, e.text, e.label, e.actor]), [
    ["item.deleted", "Removed skill", "pdf-tools", "owner"],
    ["item.updated", "Edited skill v1 → v3 ×2", "pdf-tools", "owner"],
    ["item.created", "Added skill", "pdf-tools", "owner"],
  ])
  assert.equal(usage.rows, 3)
  assert.ok(usage.bytes > 0)
})

test("a write that changes nothing leaves no event", async () => {
  const { db, id } = await workspace()
  const created = await saveItem(db, "u1", id, skill)
  await assert.rejects(saveItem(db, "u1", id, { ...skill, id: created.id, version: 7 }), (error: any) => error.status === 409)
  await assert.rejects(deleteItem(db, "u1", id, "it_missing"), (error: any) => error.status === 404)
  assert.deepEqual((await page(db, id)).entries.map(e => e.type), ["item.created"])
})

test("an agent's edit is its own row, by its client", async () => {
  const { db, id } = await workspace()
  const created = await saveItem(db, "u1", id, skill)
  await saveItem(db, "u1", id, { ...skill, id: created.id, version: 1, body: skill.body + "\nAgent." }, { client: "claude-code", agent: {} }, true)
  const { entries } = await page(db, id, { actor: "agent" })
  assert.deepEqual(entries.map(e => [e.type, e.actor]), [["item.updated", "agent:claude-code"]])
})

test("bulk events stop at the quota while configuration changes keep recording", async () => {
  const { db, id } = await workspace()
  await db.insert(historyUsage).values({ workspaceId: id, bytes: HISTORY_QUOTA, rows: 1 })
  await recordHistory(db, { workspaceId: id, type: "teleproxy.hourly", data: { hour: 1, ok: 3, failed: 0 }, subject: "account:a" }, "system")
  await saveItem(db, "u1", id, skill)
  assert.deepEqual((await page(db, id)).entries.map(e => e.type), ["item.created"])
})

test("hourly inserts see quota consumed earlier in the batch", async () => {
  const { db, id } = await workspace()
  await db.insert(historyUsage).values({ workspaceId: id, bytes: HISTORY_QUOTA - 1, rows: 0 })
  await recordHistoryBatch(db, [1, 2].map(hour => ({
    input: { workspaceId: id, type: "teleproxy.hourly" as const, data: { hour, ok: 1, failed: 0 } },
    actor: "system" as const,
    seed: String(hour),
  })))
  const { entries, usage } = await page(db, id)
  assert.equal(entries.length, 1)
  assert.equal(usage.rows, 1)
})

test("recording the same seeded event twice keeps one row", async () => {
  const { db, id } = await workspace()
  const input = { workspaceId: id, type: "teleproxy.hourly" as const, data: { hour: 5, ok: 2, failed: 1 }, subject: "account:a", at: 5 * 3_600_000 }
  await recordHistory(db, input, "system", "a:5")
  await recordHistory(db, input, "system", "a:5")
  const { entries, usage } = await page(db, id)
  assert.deepEqual(entries.map(e => e.text), ["3 requests, 1 failed in the hour"])
  assert.equal(usage.rows, 1)
})

test("old rows upgrade on read, and rows this build can't read come back raw", () => {
  const row = { id: "01", at: 1, type: "demo", v: 1, subject: null, label: null, actor: "owner", machineId: null, data: { n: 2 } }
  const types = {
    demo: defineHistory({
      v: 2, area: "config", schema: v.object({ count: v.number() }), text: d => `count ${d.count}`,
      upgrade: (data: any) => ({ count: data.n }),
    }),
  }
  assert.deepEqual([readHistory(row, types).v, readHistory(row, types).text], [2, "count 2"])
  assert.deepEqual(readHistory({ ...row, v: 3 }, types).data, { type: "demo", v: 3, data: { n: 2 } })
  assert.equal(readHistory({ ...row, type: "gone" }, types).type, "$unknown")
  assert.equal(readHistory({ ...row, data: "broken" }, types).type, "$unknown")
})

// Routes that change something leave a history event, or say here why they don't.
const unrecorded: Record<string, string> = {
  "api/console-link.post.ts": "links the account, not a workspace",
  "api/feedback.post.ts": "sends feedback",
  "api/passkeys.delete.ts": "removes sign-in methods from the account, not a workspace",
  "api/telemetry.post.ts": "counts anonymous usage",
  "api/organizations/index.post.ts": "creates an organization, not a workspace change",
  "api/workspaces/[id]/organizations.post.ts": "acts on an organization",
  "api/workspaces/initialize.post.ts": "creates the first workspaces",
  "api/workspaces/[id]/inventory.post.ts": "a computer's scan of its connections",
  "api/workspaces/[id]/items/bodies.post.ts": "reads item bodies for import review without saving",
  "api/workspaces/[id]/items/[itemId]/github.post.ts": "checks a GitHub source without saving",
  "api/hooks/[id]/[token].post.ts": "a webhook delivery, listed with its webhook",
  "api/teleproxy/v1/actions-token/[id].post.ts": "exchanges a GitHub Actions token",
  "api/device/actions.post.ts": "computer actions, moved into history with sessions",
  "api/device/cua.post.ts": "reads computer use preferences without changing the profile",
  "api/device/bundle-ticket.post.ts": "issues a short-lived proof for a bundle transfer without changing the profile",
  "api/device/bundle-peer.post.ts": "checks another computer's bundle",
  "api/device/hooks.post.ts": "webhook deliveries, listed with their webhook",
  "api/device/jobs.post.ts": "a computer's job report",
  "api/device/limitations.post.ts": "a computer's MCP limitation report",
  "api/device/sync.post.ts": "a computer's sync poll",
  "api/device/tailscale.post.ts": "a computer's Tailscale peers",
  "api/device/usage.post.ts": "a computer's usage counts",
  "api/device/workflows.post.ts": "a computer's workflow summary",
}

test("every route that changes a workspace records history or is listed as not recording", async () => {
  const { readdirSync, readFileSync } = await import("node:fs")
  const root = new URL("../server/", import.meta.url)
  const read = (path: string) => readFileSync(new URL(path, root), "utf8")
  const files = (dir: string): string[] => readdirSync(new URL(dir, root), { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? files(`${dir}${entry.name}/`) : [`${dir}${entry.name}`])
  // A helper records when its body calls withHistory or recordHistory, or calls a helper that does.
  const bodies = files("utils/").filter(f => f.endsWith(".ts")).flatMap(f => read(f).split(/\n(?=(?:export )?(?:async )?function )/))
    .map(body => ({ name: body.match(/^(?:export )?(?:async )?function (\w+)/)?.[1], body })).filter(f => f.name)
  const recording = new Set(["withHistory", "recordHistory", "recordHistoryBatch", "guardedItemHistoryInsert"])
  for (let size = 0; size !== recording.size;) {
    size = recording.size
    for (const { name, body } of bodies) if ([...recording].some(r => body.includes(`${r}(`))) recording.add(name!)
  }
  const routes = files("api/").filter(f => /\.(post|patch|put|delete)\.ts$/.test(f))
  const silent = routes.filter(route => !unrecorded[route] && ![...recording].some(name => read(route).includes(`${name}(`)))
  assert.deepEqual(silent, [])
  assert.deepEqual(Object.keys(unrecorded).filter(route => !routes.includes(route)), [])
})

test("the hour that just closed comes from ten-minute windows that run back from now", () => {
  const at = Date.parse("2026-12-19T10:23:00Z")
  const clock = (minute: number) => `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
  // Twenty windows on a computer one hour ahead of UTC, the last one 11:20-11:30 local.
  const windows = (offset = 60) => Array.from({ length: 20 }, (_, i) => {
    const start = 10 * 60 + 20 + offset - (19 - i) * 10
    return { time: `${clock(start)}-${clock(start + 10)}`, success: 2, failed: i % 2 }
  })
  assert.deepEqual(closedHour(windows(), at), { hour: Math.floor(at / 3_600_000) - 1, ok: 12, failed: 3 })
  assert.equal(closedHour(windows(30), at), null)
  assert.equal(closedHour(windows().filter((_, i) => i !== 10), at), null)
  assert.equal(closedHour(windows().map(row => ({ ...row, success: 0, failed: 0 })), at), null)
})

test("a primary's report records account changes, and resets record who asked and how it ended", async () => {
  const { db, id } = await workspace()
  const { machineId } = await pairComputer(db, "u1", id, "Server")
  await setPrimary(db, "u1", id, machineId, null)
  const account = {
    id: "a".repeat(32), name: "Studio", provider: "codex" as const, state: "ready" as const, checkedAt: Date.now(),
    session: null, week: null, models: [], plan: null, credits: 1, eligible: true, activity: [],
  }
  const snapshot = crypto.randomUUID()
  await deviceQuota(db, machineId, { action: "report", snapshot, accounts: [account] })
  const reset = await queueReset(db, "u1", id, "u1", { snapshot, account: account.id })
  await deviceQuota(db, machineId, { action: "claim", snapshot })
  await deviceQuota(db, machineId, { action: "finish", request: reset.id, report: null, outcome: "not_applied" })
  await deviceQuota(db, machineId, { action: "report", snapshot: crypto.randomUUID(), accounts: [{ ...account, state: "paused" }] })
  const { entries } = await page(db, id, { area: "teleproxy" })
  // Events within one millisecond have no order between them.
  assert.deepEqual(entries.map(e => `${e.text} by ${e.actor.split(":")[0]}`).toSorted(), [
    "Added, ready by machine",
    "Asked for a quota reset by owner",
    "Quota reset not applied by machine",
    "ready → paused by machine",
  ])
  // Agents and people without Teleproxy access never see these.
  assert.equal((await historyPage(db, id, v.parse(HistoryQuery, {}), ["teleproxy"])).entries.filter(e => e.area === "teleproxy").length, 0)
})

test("pairing and removal record their actors and revoke the machine key", async () => {
  const { db, id } = await workspace()
  const { machineId } = await pairComputer(db, "u1", id, "Server")
  assert.equal((await db.select().from(apikey)).length, 1)
  await removeMachine(db, "u1", id, machineId)
  assert.deepEqual(await db.select().from(apikey), [])
  const { entries } = await page(db, id, { area: "computers" })
  assert.deepEqual(entries.map(e => `${e.type} by ${e.actor}`).sort(), [
    `machine.paired by machine:${machineId}`,
    "machine.removed by owner",
    "pairing.created by owner",
  ])
})

function edit(workspaceId: string, subject: string, from: number, at: number) {
  return { workspaceId, subject, at, type: "item.updated" as const, data: { kind: "skill" as const, from, to: from + 1 } }
}

test("edits never merge across another writer or a version gap", async () => {
  const { db, id } = await workspace()
  await recordHistory(db, edit(id, "item:a", 1, 100), "owner")
  await recordHistory(db, edit(id, "item:a", 2, 200), "agent:client")
  await recordHistory(db, edit(id, "item:a", 3, 300), "owner")
  await recordHistory(db, edit(id, "item:a", 5, 400), "owner")
  assert.deepEqual((await page(db, id)).entries.map(e => [e.actor, e.text]), [
    ["owner", "Edited skill v5 → v6"],
    ["owner", "Edited skill v3 → v4"],
    ["agent:client", "Edited skill v2 → v3"],
    ["owner", "Edited skill v1 → v2"],
  ])
})

test("a merged edit moves ahead of intervening subjects across pages", async () => {
  const { db, id } = await workspace()
  await recordHistory(db, edit(id, "item:a", 1, 100), "owner")
  await recordHistory(db, edit(id, "item:b", 1, 200), "owner")
  await recordHistory(db, edit(id, "item:a", 2, 300), "owner")
  const first = await page(db, id, { limit: "1" })
  const second = await page(db, id, { limit: "1", before: first.next })
  assert.deepEqual([...first.entries, ...second.entries].map(e => [e.subject, e.at]), [["item:a", 300], ["item:b", 200]])
  assert.equal(second.next, null)
})

test("every filter combination returns the rows the filters describe, and a time range seeks the id index", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  let seed = 7
  // Math.imul keeps the low bits that a plain product loses, and the high bits vary more than the low ones.
  const random = (n: number) => ((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) >>> 16) % n
  const pick = <T,>(values: readonly T[]) => values[random(values.length)]!
  const typeNames = ["item.created", "task.created", "machine.paired", "access.agents.changed", "teleproxy.hourly"] as const
  const actors = ["owner", "agent:codex", "machine:m1", "system"]
  const stored = Array.from({ length: 300 }, () => ({
    at: pick([0, 1, 31, 32, 1_000, 1_024]) + random(3) * 32 ** 4 + random(40), type: pick(typeNames), subject: pick(["item:a", "item:b", null]),
    label: pick(["Alpha", "beta", null]), actor: pick(actors), machineId: pick(["mc_1", "mc_2", null]),
  }))
  await db.insert(history).values(await Promise.all(stored.map(async row => ({
    ...row, id: await historyId(row.at), workspaceId, v: 1, data: {}, bytes: 1,
  }))))
  // A merged edit takes a later `at` and an id made from it.
  await recordHistory(db, edit(workspaceId, "item:a", 1, 100), "owner")
  await recordHistory(db, edit(workspaceId, "item:a", 2, 1_100), "owner")
  stored.push({ at: 1_100, type: "item.updated" as never, subject: "item:a", label: null, actor: "owner", machineId: null })

  const area = (name: string) => Object.entries(historyTypes).filter(([, d]) => d.area === name).map(([type]) => type)
  const edges = [0, 1, 31, 32, 33, 1_000, 1_023, 1_024, 32 ** 4, 32 ** 4 + 5, 2 * 32 ** 4 + 39, 32 ** 10 - 2, 32 ** 10 - 1, 32 ** 10, 2 ** 52]
  let dateOnly = 0
  for (let run = 0; run < 150; run++) {
    const filters: Record<string, string> = {}
    if (random(3) === 0) filters.from = String(pick(edges))
    if (random(3) === 0) filters.to = String(pick(edges))
    if (random(4) === 0) filters.type = pick(typeNames)
    if (random(5) === 0) filters.area = pick(["config", "computers", "tasks", "teleproxy"])
    if (random(4) === 0) filters.subject = "item:a"
    if (random(4) === 0) filters.machineId = "mc_1"
    if (random(5) === 0) filters.actor = pick(["owner", "agent", "machine", "system"])
    if (random(6) === 0) filters.q = "ALP"
    if (Object.keys(filters).every(key => key === "from" || key === "to") && (filters.from || filters.to)) dateOnly++
    const expected = stored.filter(row =>
      (!filters.from || row.at >= Number(filters.from)) && (!filters.to || row.at <= Number(filters.to))
      && (!filters.type || row.type === filters.type) && (!filters.area || area(filters.area).includes(row.type))
      && (!filters.subject || row.subject === filters.subject) && (!filters.machineId || row.machineId === filters.machineId)
      && (!filters.actor || (filters.actor === "owner" || filters.actor === "system" ? row.actor === filters.actor : row.actor.startsWith(filters.actor + ":")))
      && (!filters.q || row.label?.toLowerCase().includes("alp")))
    logged.length = 0
    const { entries } = await page(db, workspaceId, { limit: "200", ...filters })
    assert.deepEqual(entries.map(e => e.at).sort((a, b) => a - b), expected.map(row => row.at).sort((a, b) => a - b).slice(-200), JSON.stringify(filters))
    const select = logged.find(entry => /from ["`]history["`]/.test(entry.sql))!
    const plan = (db.$client.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...select.params as string[]) as { detail: string }[]).map(r => r.detail).join(" | ")
    const seek = String.raw`workspace_id=\? AND (type=\? AND |subject=\? AND |machine_id=\? AND |<expr>=\? AND )?`
    if (filters.from && Number(filters.from) < 32 ** 10) assert.match(plan, new RegExp(seek + String.raw`id>\?`), plan)
    if (filters.to && Number(filters.to) < 32 ** 10 - 1) assert.match(plan, new RegExp(seek + String.raw`(id>\? AND )?id<\?`), plan)
  }
  assert.ok(dateOnly > 5, `only ${dateOnly} cases had a date range and no other filter`)
})

test("area filters seek history_type_idx per type and match full-scan pagination across all filters", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  const rows = [
    { at: 1_000, type: "task.created", subject: "task:1", label: "Morning review", actor: "owner", machineId: "mc_1", data: {} },
    { at: 1_050, type: "item.updated", subject: "item:1", label: "Noise", actor: "owner", machineId: null, data: { kind: "skill", from: 1, to: 2 } },
    { at: 1_100, type: "task.updated", subject: "task:1", label: "Morning review", actor: "agent:codex", machineId: "mc_1", data: { fields: ["prompt"] } },
    { at: 1_200, type: "webhook.created", subject: "webhook:1", label: "GitHub hook", actor: "owner", machineId: "mc_2", data: { provider: "claude" } },
    { at: 1_300, type: "task.run.requested", subject: "task:1", label: "Morning review", actor: "agent:claude", machineId: "mc_1", data: {} },
    { at: 1_400, type: "webhook.updated", subject: "webhook:1", label: "GitHub hook", actor: "owner", machineId: "mc_2", data: { enabled: false } },
    { at: 1_500, type: "task.deleted", subject: "task:1", label: "Morning review", actor: "owner", machineId: null, data: {} },
    { at: 1_600, type: "webhook.deleted", subject: "webhook:1", label: "GitHub hook", actor: "machine:mc_2", machineId: "mc_2", data: {} },
    { at: 1_700, type: "skill.action", subject: "item:2", label: "pdf-tools", actor: "owner", machineId: null, data: { action: "published", version: 2 } },
    { at: 1_800, type: "teleproxy.hourly", subject: "account:a", label: "Studio", actor: "system", machineId: "mc_1", data: { hour: 1, ok: 5, failed: 1 } },
    // Same-millisecond ties across distinct types inside the tasks area.
    { at: 1_900, type: "task.created", subject: "task:2", label: "Evening check", actor: "owner", machineId: "mc_1", data: {} },
    { at: 1_900, type: "webhook.created", subject: "webhook:2", label: "Evening hook", actor: "owner", machineId: "mc_1", data: { provider: "codex" } },
  ] as const
  const inserted = await Promise.all(rows.map(async (row, i) => ({
    ...row, id: await historyId(row.at, `area-seed-${i}`), workspaceId, v: 1, bytes: 100,
  })))
  await db.insert(history).values(inserted)
  await db.insert(historyUsage).values({ workspaceId, bytes: inserted.length * 100, rows: inserted.length })

  const planFor = () => {
    const select = logged.find(entry => /from ["`]history["`]/.test(entry.sql))!
    // Local SQLite accepts larger compounds than D1. Count terms separately in each subquery.
    const terms = [1]
    for (const token of select.sql.match(/[(]|[)]|union all/gi) ?? []) {
      if (token === "(") terms.push(1)
      else if (token === ")") terms.pop()
      else assert.ok(++terms[terms.length - 1]! <= 5, "D1 allows five SELECT terms per compound")
    }
    return (db.$client.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...select.params as string[]) as { detail: string }[]).map(r => r.detail)
  }

  // Multi-type area uses history_type_idx for every branch and never scans history_workspace_idx.
  for (const areaName of ["tasks", "config", "computers", "teleproxy", "access"] as const) {
    logged.length = 0
    await page(db, workspaceId, { area: areaName, from: "1000", to: "2000" })
    const plan = planFor()
    const searches = plan.filter(line => line.includes("SEARCH history"))
    assert.ok(searches.length >= 5, `${areaName}: expected per-type branches, got ${plan.join(" | ")}`)
    for (const line of searches) {
      assert.match(line, /USING INDEX history_type_idx \(workspace_id=\? AND type=\? AND id>\? AND id<\?\)/, line)
    }
    assert.ok(!plan.some(line => line.includes("history_workspace_idx")), plan.join(" | "))
  }

  // Single-type area seeks history_type_idx directly without UNION ALL.
  logged.length = 0
  const skillsPage = await page(db, workspaceId, { area: "skills" })
  assert.deepEqual(skillsPage.entries.map(e => [e.type, e.text]), [["skill.action", "Published v2"]])
  const skillsPlan = planFor().join(" | ")
  assert.match(skillsPlan, /USING INDEX history_type_idx \(workspace_id=\? AND type=\?\)/)
  assert.ok(!skillsPlan.includes("COMPOUND"), skillsPlan)

  // Hidden area returns empty with usage intact and does not scan the workspace index.
  logged.length = 0
  const hidden = await historyPage(db, workspaceId, v.parse(HistoryQuery, { area: "teleproxy" }), ["teleproxy"])
  assert.deepEqual(hidden.entries, [])
  assert.equal(hidden.next, null)
  assert.equal(hidden.usage.rows, inserted.length)
  assert.ok(!planFor().join(" | ").includes("history_workspace_idx"))

  // Cursor pagination through multi-type area matches id DESC order, next boundaries, and JSON decoding.
  const taskTypes = new Set(Object.entries(historyTypes).filter(([, d]) => d.area === "tasks").map(([t]) => t))
  const expectedTasks = inserted.filter(r => taskTypes.has(r.type)).toSorted((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  for (const pageSize of [2, 3, expectedTasks.length]) {
    const collected = []
    let before: string | undefined
    while (true) {
      const res = await page(db, workspaceId, { area: "tasks", limit: String(pageSize), ...(before && { before }) })
      collected.push(...res.entries)
      if (!res.next) break
      before = res.next
    }
    assert.deepEqual(collected.map(e => e.id), expectedTasks.map(r => r.id), `limit=${pageSize}`)
    assert.ok(collected.every(e => e.type !== "$unknown"), "UNION ALL rows must decode JSON data")
    assert.equal(collected.find(e => e.type === "webhook.created" && e.subject === "webhook:1")?.text, "Created a claude webhook")
    assert.equal(collected.find(e => e.subject === "webhook:1")?.machineId, "mc_2")
  }

  // Combined filters with area: machineId, actor, q, from/to, before, hide, and contradicting type.
  const filtered = await historyPage(db, workspaceId, v.parse(HistoryQuery, {
    area: "tasks", machineId: "mc_1", actor: "agent", q: "MORNING", from: "1050", to: "1500", limit: "1",
  }), ["teleproxy"])
  assert.deepEqual(filtered.entries.map(e => [e.type, e.at]), [["task.run.requested", 1_300]])
  assert.equal(filtered.next, filtered.entries[0]!.id)
  const nextFiltered = await historyPage(db, workspaceId, v.parse(HistoryQuery, {
    area: "tasks", machineId: "mc_1", actor: "agent", q: "MORNING", from: "1050", to: "1500", limit: "1", before: filtered.next!,
  }), ["teleproxy"])
  assert.deepEqual(nextFiltered.entries.map(e => [e.type, e.at]), [["task.updated", 1_100]])
  assert.equal(nextFiltered.next, null)

  // Contradicting area + type returns empty.
  assert.deepEqual((await page(db, workspaceId, { area: "tasks", type: "item.updated" })).entries, [])
  // Empty time window (from > to) and large timestamps past 10 ULID chars.
  assert.deepEqual((await page(db, workspaceId, { area: "tasks", from: "1500", to: "1200" })).entries, [])
  assert.deepEqual((await page(db, workspaceId, { area: "tasks", from: String(32 ** 10) })).entries, [])
})

test("machineId and actor filters seek their dedicated indexes with and without time/cursor bounds and ANALYZE", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  const rows = [
    { at: 1_000, type: "machine.paired", subject: "machine:mc_quiet", label: "Quiet", actor: "machine:mc_quiet", machineId: "mc_quiet", data: { skillsOnly: false } },
    { at: 1_100, type: "item.created", subject: "item:1", label: "Alpha", actor: "owner", machineId: null, data: { kind: "skill", version: 1 } },
    { at: 1_200, type: "item.updated", subject: "item:1", label: "Alpha", actor: "agent:claude:v2", machineId: "mc_busy", data: { kind: "skill", from: 1, to: 2 } },
    { at: 1_300, type: "teleproxy.hourly", subject: "account:a", label: "Studio", actor: "system", machineId: "mc_busy", data: { hour: 1, ok: 5, failed: 0 } },
    { at: 1_400, type: "machine.updated", subject: "machine:mc_quiet", label: "Quiet", actor: "owner", machineId: "mc_quiet", data: { fields: ["name"] } },
  ] as const
  const inserted = await Promise.all(rows.map(async (row, i) => ({
    ...row, id: await historyId(row.at, `idx-seed-${i}`), workspaceId, v: 1, bytes: 100,
  })))
  await db.insert(history).values(inserted)
  const cursor = await historyId(1_500, "cursor")

  const planFor = async (filters: Record<string, string>) => {
    logged.length = 0
    const res = await page(db, workspaceId, filters)
    const select = logged.find(entry => /from ["`]history["`]/.test(entry.sql))!
    const plan = (db.$client.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...select.params as string[]) as { detail: string }[])
      .map(r => r.detail).join(" | ")
    return { res, plan }
  }

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") db.$client.exec("ANALYZE")
    for (const extra of [{}, { from: "900" }, { to: "1500" }, { from: "900", to: "1500" }, { before: cursor }, { from: "900", before: cursor }] as Record<string, string>[]) {
      const m = await planFor({ machineId: "mc_quiet", ...extra })
      assert.match(m.plan, /USING INDEX history_workspace_machine_idx \(workspace_id=\? AND machine_id=\?/, `${phase} machineId ${JSON.stringify(extra)}: ${m.plan}`)
      assert.equal(m.res.entries.length, 2, `${phase} machineId ${JSON.stringify(extra)}`)

      for (const [actor, expected] of [["owner", 2], ["agent", 1], ["machine", 1], ["system", 1]] as const) {
        const a = await planFor({ actor, ...extra })
        assert.match(a.plan, /USING INDEX history_workspace_actor_kind_idx \(workspace_id=\? AND <expr>=\?/, `${phase} actor=${actor} ${JSON.stringify(extra)}: ${a.plan}`)
        assert.equal(a.res.entries.length, expected, `${phase} actor=${actor} ${JSON.stringify(extra)}`)
      }
    }
    // Date-only query still seeks history_workspace_idx with id bounds.
    const d = await planFor({ from: "1000", to: "1400" })
    assert.match(d.plan, /USING INDEX history_workspace_idx \(workspace_id=\? AND id>\? AND id<\?\)/, `${phase} date-only: ${d.plan}`)
  }
})

test("historyStatements merge lookup uses ULID id range bounds and preserves 10-minute merge window", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  const baseAt = Date.parse("2026-06-01T12:00:00Z")

  await recordHistory(db, edit(workspaceId, "item:a", 1, baseAt), "owner")

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") db.$client.exec("ANALYZE")
    const coldAt = baseAt + (phase === "un-analyzed" ? 20 * 60_000 : 40 * 60_000)
    logged.length = 0
    await recordHistory(db, edit(workspaceId, "item:a", 2, coldAt), "owner")
    const mergeSelect = logged.find(entry => entry.sql.startsWith("select ") && entry.sql.includes('from "history"'))!
    const params = mergeSelect.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p)))
    const plan = db.$client.prepare(`EXPLAIN QUERY PLAN ${mergeSelect.sql}`).all(...params).map(r => String(r.detail)).join(" | ")
    assert.match(plan, /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, `${phase}: ${plan}`)
    assert.doesNotMatch(plan, /\bSCAN history\b/, `${phase}: ${plan}`)
  }

  // Within 10 minutes merges; >10 minutes stays separate; at < MERGE_WINDOW works safely.
  const recentAt = baseAt + 40 * 60_000 + 5 * 60_000
  await recordHistory(db, edit(workspaceId, "item:a", 3, recentAt), "owner")
  await recordHistory(db, edit(workspaceId, "item:early", 1, 0), "owner")
  await recordHistory(db, edit(workspaceId, "item:early", 2, 100), "owner")
  const entries = (await page(db, workspaceId, { subject: "item:a" })).entries
  assert.equal(entries.length, 3)
  assert.equal(entries[0]!.text, "Edited skill v2 → v4 ×2")
  const early = (await page(db, workspaceId, { subject: "item:early" })).entries
  assert.equal(early.length, 1)
  assert.equal(early[0]!.text, "Edited skill v1 → v3 ×2")
})

test("subject filters seek history_subject_idx with type or area, while area + machineId keeps UNION ALL", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  const rows = [
    { at: 1_000, type: "task.created", subject: "task:1", label: "Daily", actor: "owner", machineId: "mc_1", data: {} },
    { at: 1_100, type: "task.updated", subject: "task:1", label: "Daily", actor: "agent:codex", machineId: "mc_1", data: { fields: ["prompt"] } },
    { at: 1_200, type: "webhook.created", subject: "task:1", label: "Daily", actor: "owner", machineId: "mc_2", data: { provider: "claude" } },
    { at: 1_300, type: "item.created", subject: "task:1", label: "Other area", actor: "owner", machineId: "mc_1", data: { kind: "skill", version: 1 } },
    { at: 1_400, type: "task.created", subject: "task:2", label: "Other task", actor: "owner", machineId: "mc_1", data: {} },
  ] as const
  await db.insert(history).values(await Promise.all(rows.map(async (row, i) => ({
    ...row, id: await historyId(row.at, `subj-area-${i}`), workspaceId, v: 1, bytes: 100,
  }))))

  const runPlan = async (filters: Record<string, string>) => {
    logged.length = 0
    const res = await page(db, workspaceId, filters)
    const select = logged.find(entry => /from ["`]history["`]/.test(entry.sql))!
    const params = select.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p)))
    const plan = db.$client.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...params).map(r => String(r.detail)).join(" | ")
    return { res, plan }
  }

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") db.$client.exec("ANALYZE")

    const bySubjectType = await runPlan({ subject: "task:1", type: "task.created", from: "900", to: "1500" })
    assert.match(bySubjectType.plan, /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, `${phase}: ${bySubjectType.plan}`)
    assert.equal(bySubjectType.res.entries.length, 1)

    const byAreaSubject = await runPlan({ area: "tasks", subject: "task:1", from: "900", to: "1500" })
    assert.match(byAreaSubject.plan, /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, `${phase}: ${byAreaSubject.plan}`)
    assert.ok(!byAreaSubject.plan.includes("UNION ALL"), `${phase}: expected single seek, got ${byAreaSubject.plan}`)
    assert.deepEqual(byAreaSubject.res.entries.map(e => e.type), ["webhook.created", "task.updated", "task.created"])

    const byAreaMachine = await runPlan({ area: "tasks", machineId: "mc_1", from: "900", to: "1500" })
    assert.ok(byAreaMachine.plan.includes("UNION ALL"), `${phase}: expected UNION ALL for area + machineId, got ${byAreaMachine.plan}`)
    assert.match(byAreaMachine.plan, /USING INDEX history_type_idx \(workspace_id=\? AND type=\? AND id>\? AND id<\?\)/, `${phase}: ${byAreaMachine.plan}`)
    assert.deepEqual(byAreaMachine.res.entries.map(e => e.at), [1_400, 1_100, 1_000])
  }
})

test("workspaceHistoryResponse 304 on multi-type areas uses covering history_type_idx UNION ALL and matches 200 ETags", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [space] = await initializeWorkspaces(db, "u1")
  const workspaceId = space!.id
  const rows = [
    { at: 1_000, type: "item.created", subject: "item:1", label: "Skill A", actor: "owner", machineId: null, data: { kind: "skill", version: 1 } },
    { at: 1_100, type: "models.changed", subject: null, label: null, actor: "owner", machineId: null, data: { target: "claude", removed: false } },
    { at: 1_200, type: "machine.paired", subject: "machine:mc_1", label: "Laptop", actor: "machine:mc_1", machineId: "mc_1", data: { skillsOnly: false } },
    { at: 1_300, type: "task.created", subject: "task:1", label: "Morning", actor: "owner", machineId: "mc_1", data: {} },
    { at: 1_400, type: "teleproxy.hourly", subject: "account:a", label: "Studio", actor: "system", machineId: "mc_1", data: { hour: 1, ok: 4, failed: 0 } },
    { at: 1_500, type: "access.agents.changed", subject: null, label: null, actor: "owner", machineId: null, data: { access: "read" } },
  ] as const
  const inserted = await Promise.all(rows.map(async (row, i) => ({
    ...row, id: await historyId(row.at, `etag-area-${i}`), workspaceId, v: 1, bytes: 100,
  })))
  await db.insert(history).values(inserted)
  await db.insert(historyUsage).values({ workspaceId, bytes: inserted.length * 100, rows: inserted.length })

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") db.$client.exec("ANALYZE")
    for (const areaName of ["config", "computers", "tasks", "teleproxy", "access"] as const) {
      const filters = v.parse(HistoryQuery, { area: areaName })
      const first = await workspaceHistoryResponse(db, "u1", workspaceId, filters, [])
      assert.equal(first.status, 200)

      logged.length = 0
      const second = await workspaceHistoryResponse(db, "u1", workspaceId, filters, [], first.etag)
      assert.equal(second.status, 304, `${phase} ${areaName}: expected 304`)
      assert.equal(second.etag, first.etag)

      const select = logged.find(entry => entry.sql.includes('"history"'))!
      assert.ok(select, `${phase} ${areaName}: expected history query`)
      const terms = [1]
      for (const token of select.sql.match(/[(]|[)]|union all/gi) ?? []) {
        if (token === "(") terms.push(1)
        else if (token === ")") terms.pop()
        else assert.ok(++terms[terms.length - 1]! <= 5, `${phase} ${areaName}: D1 allows at most 5 SELECT terms per compound`)
      }
      const params = select.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p)))
      const plan = db.$client.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...params).map(r => String(r.detail))
      const searches = plan.filter(line => line.includes("SEARCH history "))
      assert.ok(searches.length >= 5, `${phase} ${areaName}: expected per-type branches, got ${plan.join(" | ")}`)
      for (const line of searches) {
        assert.match(line, /USING COVERING INDEX history_type_idx \(workspace_id=\? AND type=\?\)/, `${phase} ${areaName}: ${line}`)
      }
      assert.ok(!plan.some(line => line.includes("history_workspace_idx")), `${phase} ${areaName}: ${plan.join(" | ")}`)
    }

    // Hidden area (0 allowed types) also hits 304 without scanning history_workspace_idx.
    const hiddenFilters = v.parse(HistoryQuery, { area: "teleproxy" })
    const hiddenFirst = await workspaceHistoryResponse(db, "u1", workspaceId, hiddenFilters, ["teleproxy"])
    assert.equal(hiddenFirst.status, 200)
    logged.length = 0
    const hiddenSecond = await workspaceHistoryResponse(db, "u1", workspaceId, hiddenFilters, ["teleproxy"], hiddenFirst.etag)
    assert.equal(hiddenSecond.status, 304)
    const hiddenSelect = logged[0]!
    const hiddenParams = hiddenSelect.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p)))
    const hiddenPlan = db.$client.prepare(`EXPLAIN QUERY PLAN ${hiddenSelect.sql}`).all(...hiddenParams).map(r => String(r.detail)).join(" | ")
    assert.ok(!hiddenPlan.includes("history_workspace_idx"), `${phase} hidden area: ${hiddenPlan}`)
  }
})
