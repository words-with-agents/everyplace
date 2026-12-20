import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import type { WideEvent } from "evlog"
import { safeParse, type InferOutput } from "valibot"
import { everyplaceMachines, everyplaceUsage } from "../server/databases/default/everyplace.ts"
import { initializeWorkspaces, machineFromToken, removeMachine, type Db } from "../server/utils/everyplace.ts"
import { UsageBody } from "../server/utils/everyplace-schemas.ts"
import { scrubEvent } from "../server/utils/telemetry.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { saveUsage, setAgentUsageAccess, usagePage, workspaceUsage } from "../server/utils/usage.ts"
import { privateWorkspaces, testDb, testKeys, pairComputer } from "./helpers.ts"

const now = Date.parse("2026-12-12T12:00:00Z")
const tool = { kind: "tool", name: "Bash", server: "", calls: 4, errors: 1, timed: 3, durationMs: 900 } as const
const mcp = { kind: "mcp", name: "search", server: "executor", calls: 2, errors: 0, timed: 2, durationMs: 40 } as const
const day = (rows: object[], updatedAt = now, date = "2026-12-12") => ({ day: date, updatedAt, rows: rows as InferOutput<typeof UsageBody>["rows"] })

async function pair(db: Db, userId: string, workspaceId: string, name: string) {
  const { token } = await pairComputer(db, userId, workspaceId, name)
  return { ...await machineFromToken(db, testKeys(db), "Bearer " + token), name }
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
  assert.deepEqual(await saveUsage(db, machine.id, day([tool], now - 1000), now), { stored: true })
  assert.deepEqual(await saveUsage(db, machine.id, day([tool], now - 1000), now), { stored: false })
  assert.deepEqual(await saveUsage(db, machine.id, day([{ ...tool, calls: 99 }], now - 2000), now), { stored: false })
  assert.equal((await workspaceUsage(db, "owner", ws!.id, now)).rows[0]!.calls, 4)
  assert.deepEqual(await saveUsage(db, machine.id, day([mcp], now), now), { stored: true })
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now)).rows, [{ ...mcp, day: "2026-12-12", machineId: machine.id }])
  assert.equal((await workspaceUsage(db, "owner", ws!.id, now, 7)).rows.length, 1)
})

test("only the last 90 UTC days are accepted, shown in Usage and kept", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "owner")
  const machine = await pair(db, "owner", ws!.id, "Laptop")
  const first = Date.parse("2026-09-14")
  await saveUsage(db, machine.id, day([tool], first, "2026-09-14"), now)
  for (const body of [day([tool], first - 1, "2026-09-13"), day([tool], now, "2026-12-13"), day([tool], now + 10 * 60_000), day([tool], first)]) {
    await assert.rejects(saveUsage(db, machine.id, body, now), { status: 422 })
  }
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now)).rows.map(r => r.day), ["2026-09-14"])
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, now, 7)).rows, [])

  assert.equal((await usagePage(db, "owner", { id: ws!.id }, "console", now)).snapshot, null)

  // A day later 2026-09-14 is out of the window, and the next upload from any computer deletes it.
  const later = now + 86_400_000
  assert.deepEqual((await workspaceUsage(db, "owner", ws!.id, later)).rows, [])
  const other = await pair(db, "owner", ws!.id, "Office")
  await saveUsage(db, other.id, day([tool], later, "2026-12-13"), later)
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
  for (const m of [laptop, office, elsewhere, theirs]) await saveUsage(db, m.id, day([{ ...tool, calls: m.name.length }]), now)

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
  await saveUsage(db, machine.id, day([tool], now, "2026-12-11"), now)
  await saveUsage(db, machine.id, day([mcp]), now)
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
