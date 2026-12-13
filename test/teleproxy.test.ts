import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { safeParse } from "valibot"
// @ts-expect-error plain JavaScript package
import { quotaReport } from "../cli/src/teleproxy.mjs"
import { limitingQuota, remainingTime, TeleproxyReport, type ProxyReport } from "../shared/teleproxy.ts"
import { claimPairing, createPairing, createWorkspace, removeMachine, setPrimary } from "../server/utils/everyplace.ts"
import { deviceQuota, DeviceQuotaBody, queueReset, readTeleproxy } from "../server/utils/teleproxy.ts"
import { teleproxyReports } from "../server/databases/default/everyplace.ts"
import { testDb } from "./helpers.ts"

const now = Math.floor(Date.now() / 1000)
const summary = {
  updated: now, dashboard: "private",
  accounts: [{
    name: "Studio", id: "Studio", revision: "private", authIndex: "private", credits: [{ id: "private" }],
    remaining: 0, weeklyReset: now + 8000, sessionRemaining: 36, sessionReset: now + 500,
    available: 2, eligible: true, recentRequests: [{ time: "15:00-15:10", success: 12, failed: 1, prompt: "private" }],
  }],
  claude: [{
    name: "private@example.org", id: "private.json", remaining: 29, weeklyReset: now + 194400,
    sessionRemaining: 44, sessionReset: now + 300, modelQuotas: [{ name: "Fable", remaining: 0, reset: now + 194400 }],
  }],
  activity: [{ id: "private-api", provider: "anthropic", apiKey: true }],
}
const makeReport = (): ProxyReport => quotaReport(summary, "machine", true).report

test("the primary sends aliases and aggregate counts, keeping reset inputs and provider identifiers local", () => {
  const { report, resets } = quotaReport(summary, "machine", true)
  assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...report }).success)
  assert.doesNotMatch(JSON.stringify(report), /private/)
  const [a, claude, api] = report.accounts
  assert.deepEqual(resets.get(a.id), { account: "Studio", revision: "private" })
  assert.equal(claude.models[0].left, 0)
  assert.equal(api.state, "metered")
  assert.equal(api.session, null)
  for (const [source, allowed] of [[summary, false], [{ ...summary, pending: "unknown" }, true]]) {
    const readOnly = quotaReport(source, "machine", allowed)
    assert.equal(readOnly.resets.size, 0)
    assert.equal(readOnly.report.accounts[0].eligible, false)
  }
  for (const row of [{ ...a, email: "private" }, { ...a, session: { left: -1, renews: null } }, { ...a, activity: summary.accounts[0]!.recentRequests }])
    assert.equal(safeParse(TeleproxyReport, { ...report, accounts: [row] }).success, false)
  assert.equal(safeParse(TeleproxyReport, { ...report, accounts: [a, a] }).success, false)
})

test("the sidebar pairs the lowest quota with its renewal, independent of model-specific limits", () => {
  const a = makeReport().accounts[1]!
  assert.equal(limitingQuota(a), a.week)
  assert.equal(remainingTime(a.week!.renews, now * 1000), "2d 6h")
  a.session!.left = 0
  assert.equal(limitingQuota(a), a.session)
  a.week!.left = 0
  assert.equal(limitingQuota(a), a.week)
  assert.equal(limitingQuota({ ...a, week: null }), a.session)
  assert.equal(remainingTime(null, 0), "—")
  assert.equal(remainingTime(82 * 60_000, 0), "1h 22m")
  assert.equal(remainingTime(18 * 60_000, 0), "18m")
  assert.equal(remainingTime(0, 0), "Due")
})

test("only the owner's current report can queue a reset, and the primary can claim it once", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { machineId } = await claimPairing(db, (await createPairing(db, "owner", id)).code, "Server")
  await setPrimary(db, "owner", id, machineId, null)
  const report = makeReport()
  const request = { snapshot: report.snapshot, account: report.accounts[0]!.id }
  const queue = () => queueReset(db, "owner", id, "owner", request)
  const read = () => readTeleproxy(db, "owner", id, "owner")
  const claim = () => deviceQuota(db, machineId, { action: "claim", snapshot: report.snapshot })
  await deviceQuota(db, machineId, { action: "report", ...report })
  assert.deepEqual((await read())?.accounts, report.accounts)
  await assert.rejects(readTeleproxy(db, "other", id, "other"), { status: 404 })
  await assert.rejects(readTeleproxy(db, "owner", id, ""), { status: 403 })
  await assert.rejects(queueReset(db, "owner", id, "owner", { ...request, account: report.accounts[1]!.id }), { status: 409 })
  const results = await Promise.allSettled([queue(), queue()])
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  await assert.rejects(deviceQuota(db, machineId, { action: "report", ...makeReport() }), { status: 409 })
  assert.deepEqual(await deviceQuota(db, machineId, { action: "claim", snapshot: crypto.randomUUID() }), { reset: null })
  await setPrimary(db, "owner", id, null, machineId)
  assert.equal(await read(), null)
  assert.deepEqual(await claim(), { reset: null })
  await setPrimary(db, "owner", id, machineId, null)
  await claim()
  const reset = (await read())!.reset!
  assert.equal(reset.state, "running")
  assert.deepEqual(await claim(), { reset: null })
  const fresh = makeReport()
  fresh.accounts[0]!.credits = 1
  await deviceQuota(db, machineId, { action: "finish", request: reset.id, report: fresh })
  assert.equal((await read())?.accounts[0]?.credits, 1)
  assert.equal((await read())?.reset?.state, "applied")
  await assert.rejects(queue(), { status: 409 })
  await deviceQuota(db, machineId, { action: "report", ...makeReport() })
  await assert.rejects(queue(), { status: 409 })
  await removeMachine(db, "owner", id, machineId)
  assert.deepEqual(await db.select().from(teleproxyReports), [])
})

test("the CLI reads only the local helper and uploads a read-only report by default", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-quota-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, "pool.py")
  writeFileSync(file, `import sys\nassert sys.argv[1:] == ['summary']\nprint('${JSON.stringify(summary)}')\n`)
  writeFileSync(join(home, "config.json"), JSON.stringify({ machineId: "mc_a", server: "https://example.test", token: "lo_test" }))
  const env = { EVERYPLACE_HOME: home, EVERYPLACE_QUOTA_BAR: file }
  const lines: string[] = []
  const run = (id: string) => main(["teleproxy", "share", "--machine", id], { env, log: (msg: string) => lines.push(msg) })
  let uploads = 0
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.test/api/device/teleproxy")
    assert.equal(init.redirect, "error")
    if (!init.method) return Response.json({ machineId: "mc_a" })
    const body = JSON.parse(String(init.body))
    assert.ok(safeParse(DeviceQuotaBody, body).success)
    assert.equal(body.accounts[0].eligible, false)
    assert.doesNotMatch(String(init.body), /private/)
    uploads++
    return Response.json({ stored: true })
  })
  await assert.rejects(run("mc_old"), /primary server/)
  assert.equal(uploads, 0)
  assert.equal(await run("mc_a"), 0)
  assert.equal(uploads, 1)
  assert.doesNotMatch(lines.join(""), /private|lo_test/)
})
