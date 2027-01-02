import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import type { WideEvent } from "evlog"
import { safeParse, type InferOutput } from "valibot"
import { everyplaceMachines, everyplaceUsage } from "../server/databases/default/everyplace.ts"
import { initializeWorkspaces, machineFromToken, removeMachine, type Db } from "../server/utils/everyplace.ts"
import { UsageBody, UsageRouteQuery } from "../server/utils/everyplace-schemas.ts"
import { scrubEvent } from "../server/utils/telemetry.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { saveUsageFromToken, scanModelSummary, scanPluginSummary, scanSkillSummary, setAgentUsageAccess, usagePage, workspaceUsage, workspaceUsageResponse } from "../server/utils/usage.ts"
import { expandUsageSnapshots, summarize, type SkillUsageSummary, type ModelUsageSummary, type PluginUsageSummary, type UsageSnapshot } from "../shared/usage-view.ts"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"

const now = Date.parse("2026-12-12T12:00:00Z")
const tool = { kind: "tool", name: "Bash", server: "", calls: 4, errors: 1, timed: 3, durationMs: 900 } as const
const mcp = { kind: "mcp", name: "search", server: "executor", calls: 2, errors: 0, timed: 2, durationMs: 40 } as const
const day = (rows: object[], updatedAt = now, date = "2026-12-12") => ({ day: date, updatedAt, rows: rows as InferOutput<typeof UsageBody>["rows"] })

async function pair(db: Db, userId: string, workspaceId: string, name: string) {
  const { token } = await pairComputer(db, userId, workspaceId, name)
  return { ...await machineFromToken(db, "Bearer " + token), name }
}

test("the request schema accepts only names and counts", () => {
  const valid = [
    day([tool, mcp, { kind: "session", name: "codex", server: "", calls: 1, errors: 0, timed: 1, durationMs: 60_000 }, { ...tool, kind: "skill", name: "plugin:check" }]),
    day([]),
  ]
  for (const body of valid) assert.ok(safeParse(UsageBody, body).success, JSON.stringify(body))
  const invalid = [
    day([{ ...tool, prompt: "secret" }]),
    { ...day([]), user: "secret" },
    day([{ ...tool, name: "rm -rf /" }]),
    day([{ ...tool, name: "../etc" }]),
    day([{ ...tool, name: "a".repeat(65) }]),
    day([{ ...tool, server: "executor" }]),
    day([{ ...mcp, server: "" }]),
    day([{ ...tool, kind: "session", name: "cursor" }]),
    day([{ ...tool, kind: "prompt" }]),
    day([{ ...tool, errors: 5 }]),
    day([{ ...tool, timed: 5 }]),
    day([{ ...tool, calls: 1.5 }]),
    day([{ ...tool, durationMs: -1 }]),
    day([{ ...tool, timed: 0 }]),
    day([tool, tool]),
    day(Array.from({ length: 257 }, (_, i) => ({ ...tool, name: "t" + i }))),
    day([], now, "2026-02-30"),
    day([], now, "12/12/2026"),
    { ...day([]), updatedAt: "1" },
  ]
  for (const body of invalid) assert.ok(!safeParse(UsageBody, body).success, JSON.stringify(body))
  assert.ok(safeParse(UsageBody, day(Array.from({ length: 256 }, (_, i) => ({ ...tool, name: "t" + i })))).success)
})

test("a session resumed in a later month can share its start day with other usage", () => {
  const session = { kind: "session", name: "codex", server: "", calls: 1, errors: 0, timed: 1 }
  const dayMs = 86_400_000
  for (const durationMs of [31 * dayMs, 90 * dayMs])
    assert.ok(safeParse(UsageBody, day([tool, { ...session, durationMs }])).success)
  assert.ok(!safeParse(UsageBody, day([{ ...session, durationMs: 90 * dayMs + 1 }])).success)
  assert.ok(!safeParse(UsageBody, day([{ ...tool, timed: 1, durationMs: 30 * dayMs + 1 }])).success)
})

test("a retry or stale snapshot changes nothing and a newer one replaces the whole day", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const machine = await pair(db, "owner", ws!.id, "Laptop")
  assert.deepEqual(await saveUsageFromToken(db, byId(machine.id), day([tool], now - 1000), now), { stored: true })
  assert.deepEqual(await saveUsageFromToken(db, byId(machine.id), day([tool], now - 1000), now), { stored: false })
  assert.deepEqual(await saveUsageFromToken(db, byId(machine.id), day([{ ...tool, calls: 99 }], now - 2000), now), { stored: false })
  assert.equal((await workspaceUsage(db, "owner", ws!.id, now)).rows[0]!.calls, 4)
  assert.deepEqual(await saveUsageFromToken(db, byId(machine.id), day([mcp], now), now), { stored: true })
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now)).rows, [{ ...mcp, day: "2026-12-12", machineId: machine.id }])
  assert.equal((await workspaceUsage(db, "owner", ws!.id, now, 7)).rows.length, 1)
})

test("only the last 90 UTC days are accepted, shown in Usage and kept", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const machine = await pair(db, "owner", ws!.id, "Laptop")
  const first = Date.parse("2026-09-14")
  await saveUsageFromToken(db, byId(machine.id), day([tool], first, "2026-09-14"), now)
  for (const body of [day([tool], first - 1, "2026-09-13"), day([tool], now, "2026-12-13"), day([tool], now + 10 * 60_000), day([tool], first)]) {
    await assert.rejects(saveUsageFromToken(db, byId(machine.id), body, now), { status: 422 })
  }
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now)).rows.map(r => r.day), ["2026-09-14"])
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now, 7)).rows, [])

  assert.equal((await usagePage(db, "owner", { id: ws!.id }, "console", now)).snapshot, null)

  // A day later 2026-09-14 is out of the window, and the next upload from any computer deletes it.
  const later = now + 86_400_000
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, later)).rows, [])
  const other = await pair(db, "owner", ws!.id, "Office")
  await saveUsageFromToken(db, byId(other.id), day([tool], later, "2026-12-13"), later)
  assert.deepEqual((await db.select({ day: everyplaceUsage.day }).from(everyplaceUsage)).map(r => r.day), ["2026-12-13"])
})

test("usage stays with its own user, workspace and computer, and leaves with the computer", async () => {
  const db = testDb()
  const [ws, work] = await privateWorkspaces(db, "owner")
  const [strangerWs] = await initializeWorkspaces(db, "stranger")
  const laptop = await pair(db, "owner", ws!.id, "Laptop")
  const office = await pair(db, "owner", ws!.id, "Office")
  const elsewhere = await pair(db, "owner", work!.id, "Work")
  const theirs = await pair(db, "stranger", strangerWs!.id, "Theirs")
  for (const m of [laptop, office, elsewhere, theirs]) await saveUsageFromToken(db, byId(m.id), day([{ ...tool, calls: m.name.length }]), now)

  // The same day from two computers is two snapshots, not one overwritten by the other.
  const mine = (await workspaceUsage(db, "owner", ws!.id, now)).rows
  assert.deepEqual(mine.map(r => [r.machineId, r.calls]).sort(), [[laptop.id, 6], [office.id, 6]].sort())
  assert.deepEqual((await workspaceUsage(db, "owner", work!.id, now)).rows.map(r => r.machineId), [elsewhere.id])
  await assert.rejects(workspaceUsage(db, "stranger", ws!.id, now), { status: 404 })
  await assert.rejects(workspaceUsage(db, "owner", strangerWs!.id, now), { status: 404 })

  // Unpairing (the computer's own request) and removal from the web both cascade to its usage.
  await db.delete(everyplaceMachines).where(eq(everyplaceMachines.id, laptop.id))
  await removeMachine(db, "owner", ws!.id, office.id)
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now)).rows, [])
  assert.equal((await db.select().from(everyplaceUsage)).length, 2)
})

test("logs keep the usage route and row count, never names", () => {
  for (const [path, route] of [["/api/device/usage", "/api/device/usage"], ["/api/workspaces/ws_secret/usage", "/api/workspaces/:workspace/usage"]]) {
    const event: WideEvent = {
      timestamp: new Date(now).toISOString(), level: "info", environment: "test", service: "everyplace",
      method: "POST", path, status: 200, usageRows: 2, kind: "mcp", name: "secret", server: "secret", rows: [mcp], body: "secret",
    }
    scrubEvent(event)
    assert.equal(event.path, route)
    assert.equal(event.usageRows, 2)
    assert.equal(event.kind, undefined)
    assert.doesNotMatch(JSON.stringify(event), /secret|executor|search/)
  }
  const odd: WideEvent = { timestamp: "", level: "info", environment: "test", service: "everyplace", path: "/", usageRows: "secret" }
  scrubEvent(odd)
  assert.equal(odd.usageRows, undefined)
})

test("Console and OAuth page through shared summaries under their own permissions", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const id = ws!.id
  const machine = await pair(db, "owner", id, "Studio")
  await saveUsageFromToken(db, byId(machine.id), day([tool], now, "2026-12-11"), now)
  await saveUsageFromToken(db, byId(machine.id), day([mcp]), now)
  await assert.rejects(usagePage(db, "owner", { id }, "oauth", now), { status: 404 })
  const first = await usagePage(db, "owner", { id }, "console", now)
  assert.equal(first.nextPage, 2)
  assert.deepEqual(first.snapshot, { day: "2026-12-11", machineId: machine.id, rows: [tool] })
  await setAgentAccess(db, "owner", id, "read")
  assert.deepEqual(await agentLibrary(db, "owner").workspaces(), [{ id, name: ws!.name, access: "read" }])
  await assert.rejects(usagePage(db, "owner", { id }, "oauth", now), { status: 404 })
  await assert.rejects(setAgentUsageAccess(db, "other", id, true), { status: 404 })
  assert.deepEqual(await setAgentUsageAccess(db, "owner", id, true), { enabled: true })
  assert.deepEqual(await usagePage(db, "owner", { id }, "oauth", now), first)
  const last = await usagePage(db, "owner", { id, page: 2 }, "oauth", now)
  assert.deepEqual(last, { snapshot: { day: "2026-12-12", machineId: machine.id, rows: [mcp] }, nextPage: null })
  assert.deepEqual(await usagePage(db, "owner", { id, day: "2026-12-12", machineId: machine.id }, "console", now), last)
  assert.equal((await usagePage(db, "owner", { id, machineId: "mc_missing" }, "oauth", now)).snapshot, null)
  for (const surface of ["oauth", "console"] as const)
    await assert.rejects(usagePage(db, "other", { id }, surface, now), { status: 404 })
  await setAgentAccess(db, "owner", id, "off")
  await assert.rejects(usagePage(db, "owner", { id }, "oauth", now), { status: 404 })
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, false)
  await assert.rejects(usagePage(db, "owner", { id }, "oauth", now), { status: 404 })
  assert.deepEqual(await usagePage(db, "owner", { id }, "console", now), first)
})

test("usage summaries and snapshots match full-row aggregation across empty, model-only, multi-machine and removed-machine states", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const id = ws!.id
  const laptop = await pair(db, "owner", id, "Laptop")
  const office = await pair(db, "owner", id, "Office")

  // 1. Empty workspace
  const emptySkills = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, null, now)
  assert.equal(emptySkills.status, 200)
  assert.deepEqual("body" in emptySkills && emptySkills.body, { empty: true, hasRows: false, skills: [] })
  const emptyModels = await workspaceUsageResponse(db, "owner", id, { summary: "models" }, null, now)
  assert.equal(emptyModels.status, 200)
  assert.deepEqual("body" in emptyModels && emptyModels.body, { models: [] })
  const emptyPlugin = await workspaceUsageResponse(db, "owner", id, { summary: "plugin", days: 30, kind: "skill", names: ["review"] }, null, now)
  assert.equal(emptyPlugin.status, 200)
  assert.deepEqual("body" in emptyPlugin && emptyPlugin.body, { days: [] })
  const emptySnaps = await workspaceUsageResponse(db, "owner", id, { format: "snapshots" }, null, now)
  assert.equal(emptySnaps.status, 200)
  assert.equal("rawJson" in emptySnaps && emptySnaps.rawJson, '{"snapshots":[]}')

  // 2. Model-only workspace: skills summary preserves empty=true with hasRows=true (matches summarize)
  const model = {
    kind: "model", source: "claude", name: "claude-sonnet-4-5", server: "", calls: 10, errors: 0, timed: 0, durationMs: 0,
    tokens: { input: 100, cacheRead: 200, cacheWrite: 50, output: 30 },
  } as const
  await saveUsageFromToken(db, byId(laptop.id), day([model], now - 2000, "2026-12-12"), now)
  const modelOnlyFull = await workspaceUsage(db, "owner", id, now)
  const modelOnlyClient = summarize(modelOnlyFull.rows, { range: 30, now, skillNames: ["review", "notes"] })
  const modelOnlySummary = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, null, now)
  assert.equal(modelOnlySummary.status, 200)
  const msBody = ("body" in modelOnlySummary ? modelOnlySummary.body : null) as SkillUsageSummary
  assert.equal(msBody.empty, modelOnlyClient.empty)
  assert.equal(msBody.hasRows, true)
  assert.deepEqual(msBody.skills, [])

  // 3. Mixed multi-machine, multi-day data (including rows outside 30d window but inside 90d window)
  const skillReview = { kind: "skill", name: "review", server: "", calls: 3, errors: 1, timed: 3, durationMs: 600 } as const
  const skillNotes = { kind: "skill", name: "notes", server: "", calls: 2, errors: 0, timed: 2, durationMs: 200 } as const
  const modelOld = { ...model, name: "gpt-5.3-codex", source: "codex" as const }
  const mcpGithub = { kind: "mcp", name: "issues", server: "github", calls: 5, errors: 2, timed: 5, durationMs: 500 } as const

  await saveUsageFromToken(db, byId(laptop.id), day([model, skillReview, mcp], now - 1000, "2026-12-12"), now)
  await saveUsageFromToken(db, byId(laptop.id), day([skillReview, skillNotes, modelOld], Date.parse("2026-10-01T12:00:00Z"), "2026-10-01"), now)
  await saveUsageFromToken(db, byId(office.id), day([skillReview, tool, mcp, mcpGithub], now - 500, "2026-12-11"), now)

  const full = await workspaceUsage(db, "owner", id, now)

  // Snapshots raw JSON parity with workspaceUsage().rows
  const snapsRes = await workspaceUsageResponse(db, "owner", id, { format: "snapshots" }, null, now)
  assert.equal(snapsRes.status, 200)
  assert.ok("rawJson" in snapsRes)
  const parsedSnaps = JSON.parse(snapsRes.rawJson) as { snapshots: UsageSnapshot[] }
  assert.deepEqual(expandUsageSnapshots(parsedSnaps.snapshots), full.rows)

  // Skills summary parity (all machines and per-machine)
  const skillNames = ["review", "notes", "unused"]
  for (const machineId of [undefined, laptop.id, office.id, "mc_missing"] as const) {
    const expected = summarize(full.rows, { range: 30, machineId, now, skillNames })
    const res = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30, machineId }, null, now)
    assert.equal(res.status, 200)
    const body = ("body" in res ? res.body : null) as SkillUsageSummary
    assert.equal(body.empty, expected.empty)
    const byName = new Map(body.skills.map(s => [s.name, s]))
    const expectedSkills = new Map(expected.skills.map(s => [s.name, s]))
    for (const name of skillNames) {
      const actualCalls = byName.get(name)?.calls ?? (body.hasRows ? 0 : undefined)
      const actualErrors = byName.get(name)?.errors ?? (body.hasRows ? 0 : undefined)
      assert.equal(actualCalls, expectedSkills.get(name)?.calls, `calls mismatch for ${name} on ${machineId ?? "all"}`)
      assert.equal(actualErrors, expectedSkills.get(name)?.errors, `errors mismatch for ${name} on ${machineId ?? "all"}`)
    }
  }

  // Models summary parity (90d window includes older gpt-5.3-codex!)
  const modelsRes = await workspaceUsageResponse(db, "owner", id, { summary: "models" }, null, now)
  assert.equal(modelsRes.status, 200)
  const expectedModels = [...new Set(full.rows.filter(r => r.kind === "model").map(r => r.name))].sort()
  assert.deepEqual(("body" in modelsRes ? modelsRes.body as ModelUsageSummary : null)?.models, expectedModels)

  // Plugin summary parity (both skill and mcp, single and multiple names)
  for (const [kind, names] of [["skill", ["review"]], ["mcp", ["executor", "github"]]] as const) {
    const res = await workspaceUsageResponse(db, "owner", id, { summary: "plugin", days: 30, kind, names }, null, now)
    assert.equal(res.status, 200)
    const body = ("body" in res ? res.body : null) as PluginUsageSummary
    const filtered = full.rows.filter(r => kind === "skill" ? r.kind === "skill" && names.includes(r.name) : r.kind === "mcp" && names.includes(r.server))
    const expected = summarize(filtered, { range: 30, now }).days.filter(d => d.calls > 0).map(d => ({ day: d.day, calls: d.calls, errors: d.errors }))
    assert.deepEqual(body.days, expected)
  }

  // 4. ETag / If-None-Match: matching returns 304, stale/changed/removed machine returns 200, stranger gets 404
  const full1 = await workspaceUsageResponse(db, "owner", id, {}, null, now)
  assert.equal(full1.status, 200)
  const full304 = await workspaceUsageResponse(db, "owner", id, {}, full1.etag, now)
  assert.equal(full304.status, 304)
  assert.equal(full304.etag, full1.etag)

  // Different query params produce distinct ETags
  const days7 = await workspaceUsageResponse(db, "owner", id, { days: 7 }, full1.etag, now)
  assert.equal(days7.status, 200)
  assert.notEqual(days7.etag, full1.etag)
  assert.equal((await workspaceUsageResponse(db, "owner", id, { days: 7 }, days7.etag, now)).status, 304)

  // Stranger with matching ETag STILL gets 404
  await assert.rejects(workspaceUsageResponse(db, "stranger", id, {}, full1.etag, now), { status: 404 })

  // Updating an older day whose updatedAt is BELOW the workspace MAX(updated_at) STILL invalidates ETag!
  await saveUsageFromToken(db, byId(laptop.id), day([skillReview, skillNotes, modelOld], Date.parse("2026-10-01T13:00:00Z"), "2026-10-01"), now)
  const afterOlderUpdate = await workspaceUsageResponse(db, "owner", id, {}, full1.etag, now)
  assert.equal(afterOlderUpdate.status, 200)
  assert.notEqual(afterOlderUpdate.etag, full1.etag)

  // Removing a machine immediately invalidates ETag and drops its rows
  const skillsBeforeRemove = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, null, now)
  await removeMachine(db, "owner", id, office.id)
  const skillsAfterRemove = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, skillsBeforeRemove.etag, now)
  assert.equal(skillsAfterRemove.status, 200)
  assert.notEqual(skillsAfterRemove.etag, skillsBeforeRemove.etag)
  assert.deepEqual(("body" in skillsAfterRemove ? skillsAfterRemove.body as SkillUsageSummary : null)?.skills, [{ name: "review", calls: 3, errors: 1 }])
})

test("usagePage preserves exact (day, machineId) pagination order across multiple computers and days", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const id = ws!.id
  const m1 = await pair(db, "owner", id, "Alpha")
  const m2 = await pair(db, "owner", id, "Beta")
  const days = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"]
  for (const [mi, m] of [m1, m2].entries()) {
    for (const [di, d] of days.entries()) {
      await saveUsageFromToken(db, byId(m.id), day([{ ...tool, calls: mi * 10 + di + 1 }], now, d), now)
    }
  }
  const orderedMachines = [m1.id, m2.id].sort()
  const expected = days.flatMap(d => orderedMachines.map(machineId => ({ day: d, machineId })))
  const seen: { day: string; machineId: string }[] = []
  let page: number | null = 1
  while (page !== null) {
    const res = await usagePage(db, "owner", { id, page }, "console", now)
    assert.ok(res.snapshot)
    seen.push({ day: res.snapshot.day, machineId: res.snapshot.machineId })
    page = res.nextPage
  }
  assert.deepEqual(seen, expected)
  const pastEnd = await usagePage(db, "owner", { id, page: expected.length + 1 }, "console", now)
  assert.deepEqual(pastEnd, { snapshot: null, nextPage: null })
})

test("UsageRouteQuery validates summary, format and plugin filter combinations", () => {
  for (const valid of [
    {},
    { days: "7" },
    { days: "30" },
    { days: "90" },
    { format: "snapshots" },
    { format: "agents", days: "30" },
    { summary: "skills", days: "30" },
    { summary: "skills", days: "30", machineId: "mc_abc123" },
    { summary: "models" },
    { summary: "plugin", days: "30", kind: "skill", name: "review" },
    { summary: "plugin", days: "30", kind: "mcp", name: ["github", "drop"] },
  ]) {
    assert.ok(safeParse(UsageRouteQuery, valid).success, JSON.stringify(valid))
  }
  for (const invalid of [
    { days: "14" },
    { format: "snapshots", summary: "skills" },
    { format: "agents", summary: "skills" },
    { format: "agents", machineId: "mc_abc123" },
    { format: "tools" },
    { machineId: "mc_abc123" },
    { summary: "models", machineId: "mc_abc123" },
    { summary: "skills", kind: "skill" },
    { summary: "plugin", kind: "skill" },
    { summary: "plugin", name: "review" },
    { summary: "plugin", kind: "tool", name: "Bash" },
    { summary: "plugin", kind: "skill", name: [] },
    { extra: "nope" },
  ]) {
    assert.ok(!safeParse(UsageRouteQuery, invalid).success, JSON.stringify(invalid))
  }
})

test("V8 usage summary scanner matches SQL json_each across escaped, reordered, whitespace, empty and model-only snapshots", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const id = ws!.id
  const laptop = await pair(db, "owner", id, "Laptop")
  const office = await pair(db, "owner", id, "Office")
  const sqlite = (db as Db & { $client: import("node:sqlite").DatabaseSync }).$client

  const ins = sqlite.prepare("INSERT INTO usage_days (machine_id, day, updated_at, rows) VALUES (?,?,?,?)")
  // 1. Reordered keys (compact JSON, exercises fast path directly)
  ins.run(laptop.id, "2026-12-12", now,
    '[{"errors":1,"calls":5,"name":"alpha","kind":"skill","server":"","timed":5,"durationMs":100},{"calls":3,"errors":0,"server":"github","name":"search","kind":"mcp","timed":3,"durationMs":50}]')
  // 2. Escaped quotes, backslashes, and \uXXXX escapes (exercises JSON.parse fallback)
  ins.run(laptop.id, "2026-12-11", now - 1000,
    '[{"kind":"skill","name":"quoted\\"skill\\\\x","server":"","calls":4,"errors":2,"timed":4,"durationMs":80},{"kind":"skill","name":"\\u0061lpha","server":"","calls":2,"errors":0,"timed":2,"durationMs":40},{"kind":"mcp","name":"t","server":"git\\u0068ub","calls":6,"errors":1,"timed":6,"durationMs":60}]')
  // 3. Whitespace & pretty-printed JSON + empty "[ ]" + nested object inside skill row
  ins.run(office.id, "2026-12-12", now - 2000,
    '[\n  { "kind": "skill", "name": "beta", "server": "", "calls": 7, "errors": 0 },\n  { "kind": "mcp", "name": "x", "server": "linear", "calls": 3, "errors": 1 }\n]')
  ins.run(office.id, "2026-12-11", now - 3000, "[]")
  ins.run(office.id, "2026-12-10", now - 4000, "[ ]")
  ins.run(office.id, "2026-12-09", now - 5000,
    '[{"kind":"skill","name":"nested","extra":{"k":1},"calls":2,"errors":1}]')

  // Compare 30d V8 path directly against 90d SQL json_each path (all dates are within 30d)
  const skills30 = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, null, now)
  const skills90 = await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 90 }, null, now)
  assert.equal(skills30.status, 200)
  assert.equal(skills90.status, 200)
  assert.deepEqual("body" in skills30 && skills30.body, "body" in skills90 && skills90.body)
  assert.deepEqual("body" in skills30 && skills30.body, {
    empty: false,
    hasRows: true,
    skills: [
      { name: "alpha", calls: 7, errors: 1 },
      { name: "beta", calls: 7, errors: 0 },
      { name: 'quoted"skill\\x', calls: 4, errors: 2 },
      { name: "nested", calls: 2, errors: 1 },
    ],
  })

  for (const [kind, names] of [
    ["skill", ["alpha", 'quoted"skill\\x', "nested"]],
    ["mcp", ["github", "linear"]],
  ] as const) {
    const p30 = await workspaceUsageResponse(db, "owner", id, { summary: "plugin", days: 30, kind, names }, null, now)
    const p90 = await workspaceUsageResponse(db, "owner", id, { summary: "plugin", days: 90, kind, names }, null, now)
    assert.equal(p30.status, 200)
    assert.equal(p90.status, 200)
    assert.deepEqual("body" in p30 && p30.body, "body" in p90 && p90.body)
  }

  // Unit checks for empty, model-only, and unknown-kind snapshots
  assert.deepEqual(scanSkillSummary([]), { empty: true, hasRows: false, skills: [] })
  assert.deepEqual(scanSkillSummary([{ rows: "[]" }, { rows: "[ ]" }]), { empty: true, hasRows: false, skills: [] })
  assert.deepEqual(
    scanSkillSummary([{ rows: '[{"kind":"model","name":"gpt-5.4","calls":5,"errors":0,"tokens":{"input":1}}]' }]),
    { empty: true, hasRows: true, skills: [] },
  )
  assert.deepEqual(
    scanSkillSummary([{ rows: '[{"kind":"custom","name":"x","calls":1,"errors":0}]' }]),
    { empty: false, hasRows: true, skills: [] },
  )
  assert.deepEqual(scanPluginSummary([{ day: "2026-12-12", rows: "[]" }], "skill", ["alpha"]), [])

  // Cold ETag from V8 path immediately matches 304 fast-path
  assert.equal((await workspaceUsageResponse(db, "owner", id, { summary: "skills", days: 30 }, skills30.etag, now)).status, 304)
})

test("scanModelSummary matches SQL json_each across nested tokens, reordered keys, escapes, whitespace and empty snapshots", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const id = ws!.id
  const laptop = await pair(db, "owner", id, "Laptop")
  const office = await pair(db, "owner", id, "Office")
  const sqlite = db.$client

  const ins = sqlite.prepare("INSERT INTO usage_days (machine_id, day, updated_at, rows) VALUES (?,?,?,?)")
  // 1. Compact JSON with nested tokens before and after kind, plus non-model rows
  ins.run(laptop.id, "2026-12-12", now,
    '[{"kind":"skill","name":"alpha","server":"","calls":1,"errors":0,"timed":1,"durationMs":10},{"kind":"model","source":"claude","tokens":{"input":10,"cacheRead":20,"cacheWrite":5,"output":3},"name":"claude-opus-4-6","server":"","calls":2,"errors":0,"timed":0,"durationMs":0},{"tokens":{"output":1,"input":2,"cacheRead":0,"cacheWrite":0},"name":"gpt-5.4","source":"codex","kind":"model","server":"","calls":1,"errors":0,"timed":0,"durationMs":0}]')
  // 2. Escaped model names (fallback path)
  ins.run(laptop.id, "2026-12-11", now - 1000,
    '[{"kind":"model","source":"claude","tokens":{"input":1,"cacheRead":0,"cacheWrite":0,"output":1},"name":"model\\"esc\\\\1","server":"","calls":1,"errors":0,"timed":0,"durationMs":0},{"kind":"model","source":"codex","tokens":{"input":1,"cacheRead":0,"cacheWrite":0,"output":1},"name":"\\u0063odex-mini","server":"","calls":1,"errors":0,"timed":0,"durationMs":0}]')
  // 3. Pretty-printed JSON, nested object with decoy name/kind, strings containing braces, and empty arrays
  ins.run(office.id, "2026-12-12", now - 2000,
    '[\n  { "kind": "model", "name": "gemini-3-pro", "tokens": { "input": 1 } }\n]')
  ins.run(office.id, "2026-12-10", now - 3000,
    '[{"kind":"model","tokens":{"name":"decoy-nested","input":1},"name":"real-model","server":""},{"kind":"other","nested":{"kind":"model","name":"decoy-kind"},"name":"x"},{"weird":"a{b}c","kind":"model","name":"brace-model","tokens":{"input":1}}]')
  ins.run(office.id, "2026-12-09", now - 4000, "[]")
  ins.run(office.id, "2026-12-08", now - 5000, "[ ]")

  for (const days of [7, 30] as const) {
    const fast = await workspaceUsageResponse(db, "owner", id, { summary: "models", days }, null, now)
    const sql90 = await workspaceUsageResponse(db, "owner", id, { summary: "models", days: 90 }, null, now)
    assert.equal(fast.status, 200)
    assert.equal(sql90.status, 200)
    assert.deepEqual("body" in fast && fast.body, "body" in sql90 && sql90.body)
    assert.equal((await workspaceUsageResponse(db, "owner", id, { summary: "models", days }, fast.etag, now)).status, 304)
  }

  assert.deepEqual(scanModelSummary([]), [])
  assert.deepEqual(scanModelSummary([{ rows: "[]" }, { rows: "[ ]" }]), [])
  assert.deepEqual(
    scanModelSummary([{ rows: '[{"kind":"model","tokens":{"name":"decoy","input":1},"name":"z-model"},{"kind":"model","name":"a-model","tokens":{"input":2}}]' }]),
    ["a-model", "z-model"],
  )
})
