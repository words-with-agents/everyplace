import http from "node:http"
import { Readable } from "node:stream"
import { EventEmitter } from "node:events"
import { user } from "../server/databases/default/auth.ts"
import { manageReader, teleproxySummary } from "../server/utils/teleproxy-reader.ts"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"
import { safeParse } from "valibot"
// @ts-expect-error plain JavaScript package
import { quotaReport, applyReset } from "../cli/src/teleproxy.mjs"
import { hasQuota, limitingQuota, measuredQuota, remainingTime, savedResets, TeleproxyReport, TeleproxySummary, type ProxyReport } from "../shared/teleproxy.ts"
import { machineFromToken, createWorkspace, removeMachine, setPrimary } from "../server/utils/everyplace.ts"
import { deviceQuota, DeviceQuotaBody, queueReset, readTeleproxy } from "../server/utils/teleproxy.ts"
import { teleproxyReports } from "../server/databases/default/everyplace.ts"
import { testDb, pairComputer } from "./helpers.ts"

const now = Math.floor(Date.now() / 1000)
test("savedResets counts unexpired tickets and keeps reset kind only when tickets remain", () => {
  const t = 1_700_000_000_000
  assert.equal(savedResets({ credits: null }, t), null)
  assert.deepEqual(
    savedResets({ credits: 2, creditKind: "Fable", creditExpiries: [t - 1000, t + 60_000] }, t),
    { count: 1, kind: "Fable", expiries: [t + 60_000] },
  )
  assert.deepEqual(
    savedResets({ credits: 1, creditKind: "Fable", creditExpiries: [t] }, t),
    { count: 0, kind: undefined, expiries: [] },
  )
  assert.deepEqual(
    savedResets({ credits: 0, creditKind: "Weekly", creditExpiries: [] }, t),
    { count: 0, kind: undefined, expiries: [] },
  )
})

test("Home distinguishes measured quota from dispatch eligibility", async () => {
  const checkedAt = now * 1000
  const account = { ...(await makeReport()).accounts[1]!, provider: "codex" as const, state: "ready" as const, checkedAt, session: { left: 40, renews: null }, week: null }
  assert.equal(measuredQuota(account, checkedAt)?.left, 40)
  assert.equal(measuredQuota(account, checkedAt + 360_001), null)
  assert.equal(measuredQuota({ ...account, provider: "claude" }, checkedAt + 360_001)?.left, 40)
  for (const state of ["untracked", "metered", "ready"] as const) {
    const unknown = { ...account, state, session: null }
    assert.equal(hasQuota(unknown, checkedAt), true)
    assert.equal(measuredQuota(unknown, checkedAt), null)
  }
})

test("Home keeps the week of an account whose 5-hour window has renewed", async () => {
  const checkedAt = now * 1000
  const account = { ...(await makeReport()).accounts[1]!, provider: "claude" as const, state: "ready" as const, checkedAt, session: { left: 0, renews: checkedAt - 1 } }
  const week = { left: 60, renews: checkedAt + 3_600_000 }
  assert.equal(measuredQuota({ ...account, week }, checkedAt), week)
  assert.equal(measuredQuota({ ...account, week: { ...week, renews: checkedAt - 1 } }, checkedAt), null)
})

test("a Claude account waiting out a limit takes no work until it can answer again", async () => {
  const at = Date.now()
  const hour = 3_600_000
  const report = async (localQuota: object) => (await quotaReport(async () => ({ files: [{ id: "claude", provider: "claude", localQuota: { checked: at, ...localQuota } }] }), "machine", false)).report.accounts[0]
  const windows = { session: { left: 40, renews: at + hour }, week: { left: 3, renews: at + 48 * hour } }
  const states = async (retriesAt?: number) => [await report({ ...windows, retriesAt }), await report({ retriesAt })].map(account => [account.state, hasQuota(account, at)])
  assert.deepEqual(await states(at + 10 * hour), [["unavailable", false], ["unavailable", false]])
  assert.deepEqual(await states(), [["ready", true], ["untracked", true]])
  const waiting = await report({ ...windows, session: { left: 0, renews: at + hour }, retriesAt: at + 2 * hour })
  assert.equal(hasQuota(waiting, at + hour), false)
  assert.equal(hasQuota(waiting, at + 2 * hour), true)
  assert.equal(safeParse(TeleproxyReport, { snapshot: crypto.randomUUID(), accounts: [waiting] }).success, true)
  // A spent window already says which limit it is and when it renews.
  const spent = await report({ ...windows, week: { left: 0, renews: at + 48 * hour }, retriesAt: at + 48 * hour })
  assert.deepEqual([spent.state, hasQuota(spent, at)], ["ready", false])
})

const files = [
  { id: "private.json", auth_index: "private", provider: "codex", note: "alias: Studio",
    id_token: { chatgpt_account_id: "private" }, recent_requests: [{ time: "15:00-15:10", success: 12, failed: 1, prompt: "private" }] },
  { id: "private-2.json", auth_index: "private-2", provider: "claude", label: "private@example.org" },
  { id: "private-api", provider: "claude", account_type: "api_key" },
]
function service(remaining = 0, onConsume: () => unknown = () => ({ outcome: "reset" }), onCooldown = () => {}) {
  return async (path: string, input: { url: string; method: string }) => {
    if (path === "auth-files") return { files }
    if (path === "reset-quota") return onCooldown()
    assert.equal(path, "api-call")
    const reply = (data: unknown) => ({ status_code: 200, body: JSON.stringify(data) })
    switch (input.url) {
      case "https://chatgpt.com/backend-api/wham/usage":
        return reply({
          plan_type: "plus", rate_limit_reset_credits: { available_count: 2, applicable_available_count: 1 },
          rate_limit: {
            primary_window: { used_percent: 64, limit_window_seconds: 18000, reset_at: now + 500 },
            secondary_window: { used_percent: 100 - remaining, limit_window_seconds: 604800, reset_at: now + 8000 },
          },
        })
      case "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits":
        return reply({ credits: [{ id: "private", reset_type: "codex_rate_limits", status: "available", is_supported_by_plan: true, expires_at: now + 9000 }] })
      case "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume":
        assert.equal(input.method, "POST")
        return reply(onConsume() ?? { outcome: "reset" })
      case "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1":
        return reply({
          cedar_ember: { eligible: true, grants: [
            { id: "private", resets_left: 2, clears: ["seven_day_overage_included"], ends_at: new Date((now + 7200) * 1000).toISOString() },
            { resets_left: 0 }, { resets_left: 1, paused: true }, { resets_left: 1, ends_at: "2000-01-01" },
          ] },
          seven_day: { utilization: 71, resets_at: now + 194400 }, five_hour: { utilization: 56, resets_at: now + 300 },
          limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent: 100, resets_at: now + 194400 }],
        })
      case "https://api.anthropic.com/api/oauth/profile":
        return reply({ organization: { rate_limit_tier: "default_claude_max_5x" } })
      default: throw new Error("Unexpected request")
    }
  }
}
test("Claude distinguishes a hidden reset bank from an empty one without losing limits", async () => {
  const expiry = new Date((now + 7200) * 1000).toISOString()
  const read = async (bank: unknown) => {
    const proxy = async (path: string, input: { method: string, url: string }) => {
      if (path === "auth-files") return { files: [files[1]] }
      assert.equal(input.method, "GET")
      return { status_code: 200, body: { seven_day: { utilization: 40, resets_at: expiry }, cedar_ember: bank } }
    }
    const { report } = await quotaReport(proxy, "machine", true)
    const [row] = report.accounts
    assert.equal(row.week.left, 60)
    assert.equal(row.eligible, false)
    return row
  }
  for (const bank of [null, { eligible: false, ineligible_reason: "surface", grants: [] },
    { eligible: true, grants: [{ resets_left: -1 }] }])
    assert.equal((await read(bank)).credits, null)
  assert.equal((await read({ eligible: true, grants: [] })).credits, 0)
  assert.equal((await read({ eligible: false, ineligible_reason: "no_grant", grants: [] })).credits, 0)
  const mixed = await read({ eligible: true, grants: [
    { resets_left: 1, clears: ["five_hour"], ends_at: expiry, usable_now: false },
    { resets_left: 1, clears: ["seven_day"], ends_at: null },
    { resets_left: 2, starts_at: expiry },
  ] })
  assert.equal(mixed.credits, 2)
  assert.equal(mixed.creditKind, undefined)
  assert.deepEqual(mixed.creditExpiries, [Date.parse(expiry)])
})

test("Claude model-only usage is ready without an account-wide weekly estimate", async () => {
  const limits = [{ kind: "weekly_scoped", scope: { model: { id: "opus" } }, percent: 40, resets_at: now + 3600 }]
  const proxy = async (path: string) => path === "auth-files" ? { files: [files[1]] }
    : { status_code: 200, body: JSON.stringify({ limits }) }
  const { report } = await quotaReport(proxy, "machine", false)
  const [account] = report.accounts
  assert.equal(account.state, "ready")
  assert.equal(account.week, null)
  assert.deepEqual(account.models, [{ name: "opus", left: 60, renews: (now + 3600) * 1000 }])
})

const makeReport = async (): Promise<ProxyReport> => (await quotaReport(service(), "machine", true)).report

test("the primary sends aliases and aggregate counts, keeping reset inputs and provider identifiers local", async () => {
  const { report, resets } = await quotaReport(service(), "machine", true)
  assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...report }).success)
  assert.doesNotMatch(JSON.stringify(report), /private/)
  const [a, claude, api] = report.accounts
  assert.ok(resets.has(a.id))
  assert.equal(a.name, "Studio")
  assert.equal(a.session.left, 36)
  assert.equal(a.plan, "plus")
  assert.equal(claude.plan, "max5")
  assert.equal(claude.models[0].left, 0)
  assert.equal(claude.eligible, false)
  assert.equal(claude.credits, 2)
  assert.equal(claude.creditKind, "Fable")
  assert.deepEqual(claude.creditExpiries, Array(2).fill((now + 7200) * 1000))
  assert.equal(resets.has(claude.id), false)
  assert.equal(api.state, "metered")
  assert.equal(api.session, null)
  const readOnly = await quotaReport(service(), "machine", false)
  assert.equal(readOnly.resets.size, 0)
  assert.equal(readOnly.report.accounts[0].eligible, false)
  assert.deepEqual(readOnly.report.accounts[0].creditExpiries, [(now + 9000) * 1000])
  const older = { ...a }
  delete older.creditExpiries
  assert.ok(safeParse(TeleproxyReport, { ...report, accounts: [older] }).success)
  assert.equal(safeParse(TeleproxyReport, { ...report, accounts: [{ ...a, creditExpiries: ["private"] }] }).success, false)
  for (const row of [{ ...a, email: "private" }, { ...a, session: { left: -1, renews: null } }, { ...a, activity: files[0]!.recent_requests }])
    assert.equal(safeParse(TeleproxyReport, { ...report, accounts: [row] }).success, false)
  assert.equal(safeParse(TeleproxyReport, { ...report, accounts: [a, a] }).success, false)
})

test("quota reports respect Retry-After for just the affected account", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 })
  const cache = new Map()
  const upstream = service()
  let calls = 0
  const proxy = (path: string, input: { url: string; method: string }) => {
    if (input?.url === "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1" && ++calls === 1)
      return { status_code: 429, header: { "Retry-After": ["1801"] } }
    return upstream(path, input)
  }
  const read = async () => {
    const { report } = await quotaReport(proxy, "machine", false, cache)
    assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...report }).success)
    assert.equal(report.accounts[0].state, "ready")
    return report.accounts[1].state
  }
  assert.equal(await read(), "unavailable")
  t.mock.timers.tick(1_800_000)
  assert.equal(await read(), "unavailable")
  assert.equal(calls, 1)
  t.mock.timers.tick(1000)
  assert.equal(await read(), "ready")
  assert.equal(calls, 2)
})

test("resets require an unchanged preview and an uncertain result blocks another attempt", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-reset-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pending = join(home, "pending")
  let spent = 0
  const { report, resets } = await quotaReport(service(), "machine", true)
  const preview = resets.get(report.accounts[0].id)
  const apply = (proxy: ReturnType<typeof service>) => applyReset(proxy, preview, crypto.randomUUID(), pending)
  await assert.rejects(apply(service(1)), /changed/)
  assert.equal((await quotaReport(service(11), "machine", true)).resets.size, 0)
  assert.equal(await apply(service(0, () => { spent++; rmSync(pending) })), "applied")
  assert.equal(spent, 1)
  await assert.rejects(apply(service(0, () => { spent++; throw new Error("timeout") })), /timeout/)
  await assert.rejects(apply(service(0, () => { spent++ })), { code: "EEXIST" })
  assert.equal(spent, 2)
})

test("only confirmed redemption clears the local cooldown, and unknown outcomes retain the pending marker", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-reset-outcome-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pending = join(home, "pending")
  const { report, resets } = await quotaReport(service(), "machine", true)
  const preview = resets.get(report.accounts[0].id)
  let cleared = 0
  const apply = (outcome: unknown) => {
    const proxy = service(0, () => outcome, () => { cleared++ })
    return applyReset((path: string, input: { url: string; method: string }) => path === "auth-files"
      ? { files: [{ ...files[0], unavailable: false }] }
      : proxy(path, input), preview, crypto.randomUUID(), pending)
  }
  for (const outcome of ["no_credit", "nothing_to_reset"]) {
    const result = await apply({ outcome })
    assert.equal(cleared, 0)
    assert.equal(result, "not_applied")
    assert.equal(existsSync(pending), false)
  }
  assert.equal(await apply({ outcome: "reset" }), "applied")
  assert.equal(cleared, 1)
  assert.equal(existsSync(pending), false)
  await assert.rejects(apply({ outcome: "unexpected" }), /outcome/i)
  assert.equal(cleared, 1)
  assert.equal(existsSync(pending), true)
})

test("Antigravity shows its lowest model, the first one when several tie", async () => {
  const account = (await makeReport()).accounts[1]!
  const model = (name: string, left: number) => ({ name, left, renews: null })
  const lowest = (...models: ReturnType<typeof model>[]) => {
    const before = [...models]
    const quota = limitingQuota({ ...account, provider: "antigravity", models })
    assert.deepEqual(models, before, "the models keep their order")
    return quota
  }
  assert.equal(lowest(), null)
  const [full, low, tie, empty] = [model("full", 100), model("low", 5), model("tie", 5), model("empty", 0)]
  assert.equal(lowest(full), full)
  assert.equal(lowest(full, low, tie), low)
  assert.equal(lowest(tie, full, low), tie)
  assert.equal(lowest(low, full, empty), empty)
  assert.equal(limitingQuota({ ...account, models: [empty] }), account.week, "other providers ignore their models")
})

test("the sidebar pairs the lowest quota with its renewal, independent of model-specific limits", async () => {
  const a = (await makeReport()).accounts[1]!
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
  const { machineId } = await pairComputer(db, "owner", id, "Server")
  await setPrimary(db, "owner", id, machineId, null)
  const report = await makeReport()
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
  await assert.rejects(deviceQuota(db, machineId, { action: "report", ...await makeReport() }), { status: 409 })
  assert.deepEqual(await deviceQuota(db, machineId, { action: "claim", snapshot: crypto.randomUUID() }), { reset: null })
  await setPrimary(db, "owner", id, null, machineId)
  assert.equal(await read(), null)
  assert.deepEqual(await claim(), { reset: null })
  await setPrimary(db, "owner", id, machineId, null)
  await claim()
  const reset = (await read())!.reset!
  assert.equal(reset.state, "running")
  assert.deepEqual(await claim(), { reset: null })
  const fresh = await makeReport()
  fresh.accounts[0]!.credits = 1
  await deviceQuota(db, machineId, { action: "finish", request: reset.id, report: fresh })
  assert.equal((await read())?.accounts[0]?.credits, 1)
  assert.equal((await read())?.reset?.state, "applied")
  await assert.rejects(queue(), { status: 409 })
  await deviceQuota(db, machineId, { action: "report", ...await makeReport() })
  await assert.rejects(queue(), { status: 409 })
  const next = await read()
  assert.ok(next)
  const skipped = await queueReset(db, "owner", id, "owner", { snapshot: next.snapshot, account: next.accounts[0]!.id })
  await deviceQuota(db, machineId, { action: "claim", snapshot: next.snapshot })
  const completion = safeParse(DeviceQuotaBody, { action: "finish", request: skipped.id, report: null, outcome: "not_applied" })
  assert.ok(completion.success)
  await deviceQuota(db, machineId, completion.output)
  assert.deepEqual(await deviceQuota(db, machineId, completion.output), { reset: null })
  assert.equal((await read())?.reset?.state, "not_applied")
  assert.equal((await read())?.snapshot, next.snapshot)
  await deviceQuota(db, machineId, { action: "report", ...await makeReport() })
  assert.equal((await read())?.reset, null)
  await removeMachine(db, "owner", id, machineId)
  assert.deepEqual(await db.select().from(teleproxyReports), [])
})

test("the CLI reads the local proxy and uploads a read-only report by default", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-quota-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, "key")
  writeFileSync(file, "private")
  let localFailure: string | undefined
  const local = t.mock.method(http, "get", (options: http.RequestOptions, respond: (response: Readable) => void) => {
    assert.equal(options.hostname, "127.0.0.1")
    assert.equal(options.path, "/v0/management/auth-files")
    assert.deepEqual(options.headers, { authorization: "Bearer private" })
    const request = new EventEmitter()
    if (localFailure) {
      const code = localFailure
      localFailure = undefined
      queueMicrotask(() => request.emit("error", Object.assign(new Error(code), { code })))
      return request
    }
    const response = Object.assign(Readable.from([JSON.stringify({ files: [
      { ...files[0], disabled: true },
      { id: "local", provider: "claude", note: "alias: Work", localQuota: {} },
      { id: "second", provider: "claude", note: "alias: Lab", localQuota: { plan: "pro" } },
    ] })]), {
      statusCode: 200, headers: { "x-cpa-version": "v8.1.23" },
    })
    queueMicrotask(() => respond(response))
    return request
  })
  writeFileSync(join(home, "config.json"), JSON.stringify({ machineId: "mc_a", server: "https://example.test", token: "lo_test" }))
  const feed = join(home, "antigravity.json")
  const env = { EVERYPLACE_HOME: home, EVERYPLACE_TELEPROXY_KEY_FILE: file, EVERYPLACE_ANTIGRAVITY_QUOTAS: feed,
    EVERYPLACE_CLAUDE_PLANS: JSON.stringify({ Work: "max20", Lab: "max5" }) }
  const lines: string[] = []
  const run = (id: string, ...args: string[]) => main(["teleproxy", "share", "--machine", id, ...args], { env, log: (msg: string) => lines.push(msg) })
  let uploads = 0
  const responses: number[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.test/api/device/teleproxy")
    assert.equal(init.redirect, "error")
    if (!init.method) return Response.json({ machineId: "mc_a" })
    const body = JSON.parse(String(init.body))
    assert.ok(safeParse(DeviceQuotaBody, body).success)
    assert.equal(body.accounts[0].eligible, false)
    assert.doesNotMatch(String(init.body), /private/)
    assert.deepEqual(body.accounts.slice(1, 3).map((a: { plan: string }) => a.plan), ["max20", "pro"])
    if (!uploads) {
      assert.equal(body.accounts.length, 5)
      const [studio, spare] = body.accounts.slice(3)
      assert.equal(studio.provider, "antigravity")
      assert.equal(studio.name, "Studio")
      assert.equal(studio.week, null)
      assert.equal(studio.session, null)
      assert.equal(studio.checkedAt, now * 1000)
      assert.deepEqual(studio.models, [
        { name: "Gemini", left: 40, renews: (now + 90) * 1000 },
        { name: "Claude", left: 0, renews: (now + 70) * 1000 },
      ])
      assert.equal(limitingQuota(studio), studio.models[1])
      assert.equal(spare.state, "signin")
      assert.deepEqual(spare.models, [])
    } else assert.equal(body.accounts.length, 3)
    uploads++
    const status = responses.shift()
    if (status) return Response.json({ message: `Upload failed (${status})` }, { status })
    return Response.json({ stored: true })
  })
  await assert.rejects(run("mc_old"), /primary server/)
  assert.equal(uploads, 0)
  assert.equal(local.mock.callCount(), 0)
  const model = (remainingFraction: number | undefined, seconds: number, modelProvider = "MODEL_PROVIDER_GOOGLE") => ({
    displayName: "private", modelProvider, quotaInfo: { remainingFraction, resetTime: new Date((now + seconds) * 1000) },
  })
  const checkedAt = now * 1000
  writeFileSync(feed, JSON.stringify({
    Studio: { checkedAt, project: "private", models: {
      a: model(0.9, 60), b: model(0.4, 90), c: model(undefined, 70, "MODEL_PROVIDER_ANTHROPIC"),
      d: model(-1, 120), e: model(0, 60, "private"), f: { ...model(0, 75), displayName: null },
    } },
    Spare: { checkedAt, state: "signin" },
    "private@example.test": { checkedAt, state: "signin" },
  }))
  assert.equal(await run("mc_a"), 0)
  assert.equal(uploads, 1)
  writeFileSync(feed, "invalid private data")
  assert.doesNotMatch(lines.join(""), /private|lo_test/)
  localFailure = "ECONNREFUSED"
  await assert.rejects(run("mc_a"), /ECONNREFUSED/)

  t.mock.timers.enable({ apis: ["setTimeout"] })
  localFailure = "ECONNREFUSED"
  responses.push(503, 401)
  const watching = assert.rejects(run("mc_a", "--watch"), /Upload failed \(401\)/)
  void watching.catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(uploads, 1)
  t.mock.timers.tick(10_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(uploads, 2)
  t.mock.timers.tick(20_000)
  await watching
  assert.equal(uploads, 3)
})

test("the reset watcher retries a failed completion upload without redeeming again", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-reset-watch-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, "key")
  writeFileSync(file, "private")
  writeFileSync(join(home, "config.json"), JSON.stringify({ machineId: "mc_a", server: "https://example.test", token: "lo_test" }))
  let redemptions = 0
  const proxy = service(0, () => { redemptions++; return { outcome: "no_credit" } })
  function respond(callback: (response: Readable) => void, body: unknown) {
    callback(Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: 200, headers: { "x-cpa-version": "v8.1.23" } }))
  }
  t.mock.method(http, "get", (_options: http.RequestOptions, callback: (response: Readable) => void) => {
    queueMicrotask(() => respond(callback, { files }))
    return new EventEmitter()
  })
  t.mock.method(http, "request", (options: http.RequestOptions, callback: (response: Readable) => void) => Object.assign(new EventEmitter(), {
    end: async (body: string) => respond(callback, await proxy(options.path!.split("/").at(-1)!, JSON.parse(body))),
  }))

  const request = crypto.randomUUID()
  let reports = 0
  let account: string
  const completions: unknown[] = []
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    if (!init.method) return Response.json({ machineId: "mc_a" })
    const body = JSON.parse(String(init.body))
    if (body.action === "report") {
      account = body.accounts[0].id
      return ++reports === 1 ? Response.json({ stored: true }) : Response.json({}, { status: 401 })
    }
    if (body.action === "claim") return Response.json({ reset: { id: request, account } })
    completions.push(body)
    return completions.length === 1 ? Response.json({}, { status: 503 }) : Response.json({ reset: { id: request, state: "not_applied" } })
  })

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  const watching = main(["teleproxy", "share", "--machine", "mc_a", "--watch", "--allow-resets"], {
    env: { EVERYPLACE_HOME: home, EVERYPLACE_TELEPROXY_KEY_FILE: file }, log: () => {},
  }).catch((error: unknown) => error)
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  await advance(0)
  await advance(10_000)
  assert.equal(completions.length, 1)
  await advance(300_000)
  const finish = { action: "finish", request, report: null, outcome: "not_applied" }
  assert.deepEqual(completions, [finish, finish])
  await advance(299_999)
  assert.equal(reports, 1)
  await advance(1)
  assert.equal(reports, 2)
  assert.equal(redemptions, 1)
  assert.match(String(await watching), /401/)
})

test("a read key follows the workspace primary and cannot act as a device or expose reset state", async () => {
  const db = testDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true })
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { machineId } = await pairComputer(db, "owner", id, "Server")
  await assert.rejects(manageReader(db, "other", id, "other", "create"), { status: 404 })
  await assert.rejects(manageReader(db, "owner", id, "", "create"), { status: 403 })
  const { token } = await manageReader(db, "owner", id, "owner", "create")
  const auth = "Bearer " + token
  const read = () => teleproxySummary(db, auth, "owner", () => true)
  await assert.rejects(manageReader(db, "owner", id, "owner", "create"), { status: 409 })
  await assert.rejects(machineFromToken(db, auth), { status: 401 })
  await assert.rejects(teleproxySummary(db, auth, "", () => true), { status: 401 })
  await assert.rejects(teleproxySummary(db, auth, "owner", () => false), { status: 401 })
  assert.deepEqual(await read(), { updatedAt: null, accounts: [] })
  await setPrimary(db, "owner", id, machineId, null)
  const report = await makeReport()
  await deviceQuota(db, machineId, { action: "report", ...report })
  const result = await read()
  assert.ok(safeParse(TeleproxySummary, result).success)
  assert.equal(safeParse(TeleproxySummary, { ...result, accounts: report.accounts }).success, false)
  assert.equal(result.accounts[0]?.credits, 2)
  assert.deepEqual(result.accounts[0]?.creditExpiries, [(now + 9000) * 1000])
  assert.ok(result.updatedAt)
  assert.doesNotMatch(JSON.stringify(result), /eligible|snapshot|machineId|private|epq_/)
  await setPrimary(db, "owner", id, null, machineId)
  assert.deepEqual((await read()).accounts, [])
  await manageReader(db, "owner", id, "owner", "revoke")
  await assert.rejects(read(), { status: 401 })
})

test("quotaReport uses sliding concurrency of 4 and fetches Claude usage and profile concurrently", { timeout: 5000 }, async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    id: `acct-${i}.json`, auth_index: `idx-${i}`, provider: "codex", note: `alias: Acct ${i}`,
    id_token: { chatgpt_account_id: `acct-${i}` },
  }))
  let inFlight = 0
  let maxInFlight = 0
  let tailStarted = 0
  let releaseAllFour!: () => void
  const allFourStarted = new Promise<void>(resolve => { releaseAllFour = resolve })
  let releaseStraggler!: () => void
  const stragglerReady = new Promise<void>(resolve => { releaseStraggler = resolve })
  const { report } = await quotaReport(async (path: string, input?: { auth_index?: string }) => {
    if (path === "auth-files") return { files: many }
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    if (maxInFlight === 4) releaseAllFour()
    try {
      await allFourStarted
      if (input?.auth_index === "idx-0") await stragglerReady
      if (input?.auth_index === "idx-4" || input?.auth_index === "idx-5") {
        if (++tailStarted === 2) releaseStraggler()
      }
      return { status_code: 200, body: JSON.stringify({
        rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: now + 8000 } },
      }) }
    } finally {
      inFlight--
    }
  }, "machine", false)
  assert.equal(maxInFlight, 4)
  assert.deepEqual(report.accounts.map((a: { name: string }) => a.name), many.map((_, i) => `Acct ${i}`))

  let releaseBoth!: () => void
  const bothStarted = new Promise<void>(resolve => { releaseBoth = resolve })
  let claudeInFlight = 0
  const claude = await quotaReport(async (path: string, input?: { url?: string }) => {
    if (path === "auth-files") return { files: [{ id: "c.json", auth_index: "c", provider: "claude" }] }
    if (++claudeInFlight === 2) releaseBoth()
    await bothStarted
    if (input?.url?.includes("/usage?")) {
      return { status_code: 200, body: JSON.stringify({
        five_hour: { utilization: 20, resets_at: now + 300 },
        seven_day: { utilization: 30, resets_at: now + 8000 },
      }) }
    }
    return { status_code: 200, body: JSON.stringify({ organization: { rate_limit_tier: "default_claude_max_20x" } }) }
  }, "machine", false)
  assert.equal(claude.report.accounts[0].plan, "max20")
  assert.equal(claude.report.accounts[0].week.left, 70)
})

test("claudeQuota caches plan for 6 hours and skips /api/oauth/profile on warm usage refreshes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 })
  const cache = new Map()
  let usageCalls = 0
  let profileCalls = 0
  let tier = "default_claude_max_5x"
  const proxy = async (path: string, input?: { url?: string }) => {
    if (path === "auth-files") return { files: [files[1]] }
    if (input?.url === "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1") {
      usageCalls++
      return { status_code: 200, body: JSON.stringify({
        cedar_ember: { eligible: true, grants: [{ resets_left: usageCalls, clears: ["seven_day"] }] },
        five_hour: { utilization: 10, resets_at: now + 3600 },
        seven_day: { utilization: 20, resets_at: now + 86400 },
      }) }
    }
    if (input?.url === "https://api.anthropic.com/api/oauth/profile") {
      profileCalls++
      return { status_code: 200, body: JSON.stringify({ organization: { rate_limit_tier: tier } }) }
    }
    throw new Error("Unexpected request: " + input?.url)
  }

  // Cold cache fetches both usage and profile
  const first = await quotaReport(proxy, "machine", false, cache)
  assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...first.report }).success)
  assert.equal(first.report.accounts[0].plan, "max5")
  assert.equal(first.report.accounts[0].credits, 1)
  assert.equal(usageCalls, 1)
  assert.equal(profileCalls, 1)

  // Warm refresh after 15m refreshes usage only and keeps cached plan without leaking planCheckedAt
  tier = "default_claude_max_20x"
  t.mock.timers.tick(900_000)
  const second = await quotaReport(proxy, "machine", false, cache)
  assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...second.report }).success)
  assert.equal(second.report.accounts[0].plan, "max5")
  assert.equal(second.report.accounts[0].credits, 2)
  assert.equal(second.report.accounts[0].creditKind, "Weekly")
  assert.equal(usageCalls, 2)
  assert.equal(profileCalls, 1)

  // After 6h TTL, profile is fetched again and updates plan
  t.mock.timers.tick(6 * 3600_000)
  const third = await quotaReport(proxy, "machine", false, cache)
  assert.ok(safeParse(DeviceQuotaBody, { action: "report", ...third.report }).success)
  assert.equal(third.report.accounts[0].plan, "max20")
  assert.equal(usageCalls, 3)
  assert.equal(profileCalls, 2)
})
