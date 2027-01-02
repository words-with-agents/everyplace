import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { test } from "node:test"
import { eq, sql } from "drizzle-orm"
import { webhookDeliveries, teleproxyReports, everyplaceWorkspaces } from "../server/databases/default/everyplace.ts"
import { deviceSync, machineFromToken, setPrimary } from "../server/utils/everyplace.ts"
import {
  claimDeliveriesFromToken, createWebhook, deleteWebhook, listWebhooks, passesFilters, providerHasQuota, readLimited, receiveWebhook,
  reportDeliveryFromToken, rotateWebhookToken, setWebhookEnabled, WebhookBody,
} from "../server/utils/webhooks.ts"
import * as v from "valibot"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"

const runners = { t3: true, claude: true, codex: true }
const base = { name: "Pull requests", prompt: "Review the pull request.", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "everyplace" }

async function setup() {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const pair = async (name: string) => machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, name)).token)
  const create = async (extra: Record<string, unknown> = {}) => {
    const input = v.parse(WebhookBody, { ...base, id: ws!.id, ...extra })
    const made = await createWebhook(db, "owner", input)
    const [, , , id, token] = new URL(made.url).pathname.split("/")
    return { ...made, params: { id, token: token! } }
  }
  return { db, ws: ws!, pair, create }
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.org/api/hooks/x", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) })

// The memory limiter captures Date.now when the first webhook arrives.
test("a new clock hour does not reset a webhook's quota", async (t) => {
  const { create, db } = await setup()
  const hook = await create({ maxPerHour: 1 })
  const send = () => receiveWebhook(db, hook.params, post({}))
  const clock = t.mock.method(Date, "now", () => Date.UTC(2026, 0, 1, 12, 59))
  try {
    assert.equal((await send()).status, 202)
    clock.mock.mockImplementation(() => Date.UTC(2026, 0, 1, 13, 1))
    assert.equal((await send()).status, 429)
    clock.mock.mockImplementation(() => Date.UTC(2026, 0, 1, 14))
    assert.equal((await send()).status, 202)
  } finally {
    clock.mock.restore()
  }
})

test("a failed delivery insert leaves the slot available for retry", async () => {
  const { create, db } = await setup()
  const hook = await create({ maxPerHour: 1 })
  const send = () => receiveWebhook(db, hook.params, post({}))
  await db.run("CREATE TRIGGER reject_delivery BEFORE INSERT ON webhook_deliveries BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  await assert.rejects(send(), /write failed|Failed query/)
  await db.run("DROP TRIGGER reject_delivery")
  assert.equal((await send()).status, 202)
})

test("the token is stored hashed, shown once and checked on every request", async () => {
  const { db, ws, create } = await setup()
  const hook = await create()
  assert.match(hook.url, /\/api\/hooks\/wh_[a-z0-9]+\/whk_[A-Za-z0-9_-]{43}$/)
  const listed = JSON.stringify(await listWebhooks(db, "owner", ws.id))
  assert.ok(!listed.includes(hook.params.token) && !listed.includes("tokenHash"))
  assert.equal((await receiveWebhook(db, hook.params, post({ a: 1 }))).status, 202)
  await assert.rejects(receiveWebhook(db, { ...hook.params, token: "whk_" + "a".repeat(43) }, post({})), { status: 404 })
  await assert.rejects(receiveWebhook(db, { id: "wh_nothing", token: hook.params.token }, post({})), { status: 404 })
  assert.equal((await db.select().from(webhookDeliveries)).length, 1)

  const rotated = await rotateWebhookToken(db, "owner", ws.id, hook.id)
  await assert.rejects(receiveWebhook(db, hook.params, post({})), { status: 404 })
  assert.equal((await receiveWebhook(db, { id: hook.id, token: new URL(rotated.url).pathname.split("/")[4]! }, post({}))).status, 202)
  await assert.rejects(rotateWebhookToken(db, "stranger", ws.id, hook.id), { status: 404 })
})

test("a filter compares every kind of value and reads it once however many options it has", () => {
  let serialized = 0
  const counted = { id: 7, toJSON: () => { serialized++; return { id: 7 } } }
  const source = { header: {}, body: { text: "x", empty: "", zero: 0, off: false, none: null, list: [1, 2], object: { a: 1 }, counted } }
  const passes = (path: string, equals?: unknown, not?: true) => passesFilters([{ path: `body.${path}`, equals, not } as Parameters<typeof passesFilters>[0][number]], source)
  const cases: [path: string, equals: unknown, matches: boolean][] = [
    ["text", undefined, true], ["empty", undefined, true], ["zero", undefined, true], ["off", undefined, true],
    ["none", undefined, false], ["missing", undefined, false], ["object", undefined, true],
    ["text", "x", true], ["text", ["y", "x"], true], ["text", ["y", "z"], false], ["text", [], false], ["missing", [], false],
    ["zero", 0, true], ["zero", "0", true], ["off", false, true], ["off", ["true", "false"], true],
    ["none", "", true], ["missing", "", true], ["missing", "x", false],
    ["list", "[1,2]", true], ["list", ["1", "2"], false], ["list.0", ["2", 1], true],
    ["object", "{\"a\":1}", true], ["object", ["a", "b"], false],
  ]
  for (const [path, equals, matches] of cases) {
    assert.equal(passes(path, equals), matches, `${path} ${JSON.stringify(equals)}`)
    assert.equal(passes(path, equals, true), !matches, `not ${path} ${JSON.stringify(equals)}`)
  }
  assert.equal(passes("counted"), true)
  assert.equal(serialized, 0, "a filter without options does not serialize the value")
  assert.equal(passes("counted", Array.from({ length: 16 }, (_, i) => `n${i}`)), false)
  assert.equal(serialized, 1)
})

test("a delivery has one outcome: accepted, duplicate, filtered, rate limited or disabled", async () => {
  const { db, ws, create } = await setup()
  const hook = await create({
    filters: [{ path: "body.action", equals: ["opened", "synchronize"] }, { path: "body.draft", equals: true, not: true }],
    replayKey: "{{header.x-github-delivery}}", maxPerHour: 3,
  })
  const send = (body: unknown, id?: string) => receiveWebhook(db, hook.params, post(body, id ? { "x-github-delivery": id } : {}))
  assert.equal((await send({ action: "opened" }, "d1")).outcome, "accepted")
  assert.equal((await send({ action: "opened" }, "d1")).outcome, "duplicate")
  assert.equal((await send({ action: "closed" }, "d2")).outcome, "filtered")
  assert.equal((await send({ action: "opened", draft: true }, "d3")).outcome, "filtered")
  assert.equal((await send("not json", "d4")).outcome, "filtered")
  assert.equal((await send({ action: "opened" }, "d5")).outcome, "accepted")
  assert.equal((await send({ action: "opened" })).outcome, "accepted")
  const limited = await send({ action: "opened" }, "d6")
  assert.deepEqual([limited.outcome, limited.status], ["rate_limited", 429])

  await setWebhookEnabled(db, "owner", { id: ws.id, webhookId: hook.id, enabled: false })
  assert.deepEqual((await send({ action: "opened" }, "d7")).status, 410)
  const outcomes = (await db.select().from(webhookDeliveries).orderBy(webhookDeliveries.at)).map(row => row.outcome)
  assert.deepEqual(outcomes.toSorted(), ["accepted", "accepted", "accepted", "disabled", "duplicate", "filtered", "filtered", "filtered", "rate_limited"])
  // Only accepted deliveries keep what the sender posted.
  const rows = await db.select().from(webhookDeliveries)
  assert.ok(rows.every(row => (row.outcome === "accepted") === (row.payload !== null)))
})

test("the signature is an HMAC of the raw body with a configurable header, encoding and prefix", async () => {
  const { db, create } = await setup()
  const github = await create({ signature: { header: "X-Hub-Signature-256", encoding: "hex", prefix: "sha256=", secret: "s".repeat(20) } })
  const body = JSON.stringify({ action: "opened" })
  const sign = (secret: string, encoding: "hex" | "base64", prefix: string, data = body) => prefix + createHmac("sha256", secret).update(data).digest(encoding)
  const send = (params: typeof github.params, headers: Record<string, string>, data = body) => receiveWebhook(db, params, post(data, headers))
  assert.equal((await send(github.params, { "x-hub-signature-256": sign("s".repeat(20), "hex", "sha256=") })).outcome, "accepted")
  for (const headers of [{}, { "x-hub-signature-256": sign("wrong".repeat(5), "hex", "sha256=") }, { "x-hub-signature-256": sign("s".repeat(20), "hex", "") }, { "x-hub-signature-256": "sha256=zz" }])
    assert.equal((await send(github.params, headers)).outcome, "rejected_signature")
  assert.equal((await send(github.params, { "x-hub-signature-256": sign("s".repeat(20), "hex", "sha256=", body) }, body + " ")).outcome, "rejected_signature")

  const generated = await create({ signature: { header: "x-signature", encoding: "base64", prefix: "" } })
  assert.ok(generated.signingSecret && generated.signingSecret.length >= 16)
  assert.equal((await send(generated.params, { "x-signature": sign(generated.signingSecret, "base64", "") })).outcome, "accepted")
  const stored = await listWebhooks(db, "owner", (await db.select().from(everyplaceWorkspaces))[0]!.id)
  assert.ok(!JSON.stringify(stored).includes(generated.signingSecret))
})

test("a body over 64 KiB is refused before it is stored", async () => {
  const { db, create } = await setup()
  const hook = await create()
  await assert.rejects(receiveWebhook(db, hook.params, post("x".repeat(64 * 1024 + 1))), { status: 413 })
  assert.equal((await receiveWebhook(db, hook.params, post(JSON.stringify({ pad: "x".repeat(64 * 1024 - 20) })))).status, 202)
  // The declared length can lie: the stream is cut at the limit.
  const stream = new Request("https://example.org/", { method: "POST", body: new Blob(["y".repeat(70_000)]), headers: { "content-length": "10" } })
  assert.equal(await readLimited(stream), null)
  assert.equal((await db.select().from(webhookDeliveries)).length, 1)
})

test("chosen fields become the data the agent sees, and the whole body otherwise", async () => {
  const { db, create } = await setup()
  const fields = await create({ fields: { title: "body.pull_request.title", event: "header.x-github-event", missing: "body.nothing.here" } })
  await receiveWebhook(db, fields.params, post({ pull_request: { title: "Fix it", secret: "ignored" } }, { "x-github-event": "pull_request" }))
  const whole = await create()
  await receiveWebhook(db, whole.params, post({ hello: "world" }))
  const payloads = (await db.select().from(webhookDeliveries)).map(row => row.payload)
  assert.deepEqual(JSON.parse(payloads[0]!), { title: "Fix it", event: "pull_request", missing: null })
  assert.equal(payloads[1], JSON.stringify({ hello: "world" }))
})

test("saved settings cannot be read as command options", async () => {
  const { ws } = await setup()
  for (const bad of [{ project: "--help" }, { model: "-x" }, { provider: "--provider" }, { worktreeBase: "-b" }, { options: { "-x": "1" } },
    { filters: Array.from({ length: 17 }, () => ({ path: "body.a" })) }, { fields: { x: "env.HOME" } }])
    assert.equal(v.safeParse(WebhookBody, { ...base, id: ws.id, ...bad }).success, false, JSON.stringify(bad))
})

test("a waiting delivery goes to one computer, and only one", async () => {
  const { db, ws, pair, create } = await setup()
  const [first, second] = [await pair("Laptop"), await pair("Office")]
  const any = await create()
  const only = await create({ machineId: second.id, provider: "codex" })
  for (let i = 0; i < 3; i++) await receiveWebhook(db, any.params, post({ i }, {}))
  await receiveWebhook(db, only.params, post({ for: "office" }))
  assert.equal((await deviceSync(db, first, { since: -1, applied: -1 })).hooks, true)

  const [a, b] = await Promise.all([claimDeliveriesFromToken(db, byId(first), runners), claimDeliveriesFromToken(db, byId(second), runners)])
  const ids = [...a.deliveries, ...b.deliveries].map(d => d.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(a.deliveries.length <= 2 && b.deliveries.length <= 2)
  assert.ok(a.deliveries.every(d => d.webhook.id === any.id), "the laptop never takes the office-only webhook")
  const claimed = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.state, "claimed"))
  assert.equal(claimed.length, ids.length)
  const mine = a.deliveries[0]!
  assert.deepEqual(mine, { ...mine, prompt: base.prompt, provider: "claudeAgent", project: "everyplace", options: {}, worktreeBase: null })

  // Only the claiming computer reports on it.
  assert.deepEqual(await reportDeliveryFromToken(db, byId(second), { action: "report", id: mine.id, status: "started" }), { recorded: false })
  assert.deepEqual(await reportDeliveryFromToken(db, byId(first), { action: "report", id: mine.id, status: "started", runner: "t3", sessionId: "thread-1" }), { recorded: true })
  assert.deepEqual(await reportDeliveryFromToken(db, byId(first), { action: "report", id: mine.id, status: "failed", detail: "t3 is not running" }), { recorded: true })
  assert.deepEqual(await reportDeliveryFromToken(db, byId(first), { action: "report", id: mine.id, status: "finished" }), { recorded: false })
  const [done] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, mine.id))
  assert.deepEqual([done!.state, done!.runner, done!.sessionId, done!.payload], ["failed", "t3", "thread-1", null])
  assert.equal((await listWebhooks(db, "owner", ws.id)).deliveries.find(d => d.id === mine.id)?.detail, "t3 is not running")
})

test("a computer that cannot run the provider leaves the delivery for another", async () => {
  const { db, pair, create } = await setup()
  const [bare, capable] = [await pair("Bare"), await pair("Capable")]
  const hook = await create({ provider: "codex", model: "gpt-6.3" })
  await receiveWebhook(db, hook.params, post({}))
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(bare), { t3: false, claude: true, codex: false })).deliveries, [])
  assert.equal((await claimDeliveriesFromToken(db, byId(capable), { t3: false, claude: false, codex: true })).deliveries.length, 1)
})

test("a webhook that leaves the agent and project open waits for a computer that said it can fill them in", async () => {
  const { db, pair, create } = await setup()
  const [old, out, ready] = [await pair("Old CLI"), await pair("Signed out"), await pair("Ready")]
  const report = (id: string, runs?: object) => db.run(sql`UPDATE machines SET setup = ${JSON.stringify({ runs })} WHERE id = ${id}`)
  await report(old.id)
  await report(out.id, { on: true, agents: { claude: false } })
  await report(ready.id, { on: true, agents: { claude: false, codex: true } })
  const hook = await create({ provider: undefined, model: undefined, project: undefined })
  await receiveWebhook(db, hook.params, post({}))
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(old), runners)).deliveries, [])
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(out), { t3: false, claude: true, codex: false })).deliveries, [])
  const [taken] = (await claimDeliveriesFromToken(db, byId(ready), { t3: false, claude: true, codex: true })).deliveries
  assert.deepEqual([taken?.provider, taken?.model, taken?.project], ["", "", ""])
})

test("deliveries a computer cannot run do not hide the ones it can", async () => {
  const { db, pair, create } = await setup()
  const laptop = await pair("Laptop")
  const codex = await create({ provider: "codex", maxPerHour: 30 })
  const claude = await create()
  const at = Date.now()
  for (let i = 0; i < 25; i++) await receiveWebhook(db, codex.params, post({ i }), at + i)
  const wanted = await receiveWebhook(db, claude.params, post({}), at + 100)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(laptop), { t3: false, claude: true, codex: false }, at + 200)).deliveries.map(d => d.id), [wanted.id])
})

test("a computer that syncs skills only never gets a delivery", async () => {
  const { db, ws, create } = await setup()
  const { token, machineId } = await pairComputer(db, "owner", ws.id, "Shared", true)
  const shared = await machineFromToken(db, "Bearer " + token)
  const hook = await create()
  await receiveWebhook(db, hook.params, post({ private: true }))
  assert.equal("hooks" in await deviceSync(db, shared, { since: -1, applied: -1 }), false)
  await assert.rejects(claimDeliveriesFromToken(db, byId(shared), runners), { status: 409 })
  await assert.rejects(create({ machineId }), { status: 409 })
})

test("refused requests stop adding rows, and old ones are pruned without an accepted request", async () => {
  const { db, create } = await setup()
  const hook = await create({ signature: { header: "x-signature", encoding: "hex" } })
  const at = Date.now()
  for (let i = 0; i < 110; i++) assert.equal((await receiveWebhook(db, hook.params, post({ i }), at)).status, 401)
  assert.equal((await db.select().from(webhookDeliveries)).length, 100)
  assert.equal((await receiveWebhook(db, hook.params, post({}), at + 15 * 86_400_000)).status, 401)
  assert.equal((await db.select().from(webhookDeliveries)).length, 1)
})

test("an expired delivery keeps its slot of the hour and frees its replay key", async () => {
  const { db, create } = await setup()
  const hook = await create({ maxAgeSeconds: 60, maxPerHour: 2, replayKey: "{{header.X-Delivery}}" })
  const at = Date.now()
  const send = (after: number) => receiveWebhook(db, hook.params, post({}, { "x-delivery": "d1" }), at + after)
  assert.equal((await send(0)).outcome, "accepted")
  assert.equal((await send(1000)).outcome, "duplicate")
  assert.equal((await send(61_000)).outcome, "accepted")
  assert.equal((await send(122_000)).outcome, "rate_limited")
})

test("only requests with the same replay values are duplicates", async () => {
  const { db, create } = await setup()
  const hook = await create({ replayKey: "issue-{{body.id}}" })
  const send = async (body: unknown) => (await receiveWebhook(db, hook.params, post(body))).outcome
  assert.deepEqual([await send({}), await send({})], ["accepted", "accepted"])
  const long = "x".repeat(300)
  assert.deepEqual([await send({ id: long + "1" }), await send({ id: long + "2" }), await send({ id: long + "1" })], ["accepted", "accepted", "duplicate"])
})

test("nested fields are stored without growing past the body limit", async () => {
  const { db, create } = await setup()
  const hook = await create({ fields: { data: "body.data" } })
  const body = `{"data":${"[".repeat(1000)}${"0,".repeat(10_000)}0${"]".repeat(1000)}}`
  assert.equal((await receiveWebhook(db, hook.params, post(body))).status, 202)
  assert.ok((await db.select().from(webhookDeliveries))[0]!.payload!.length <= 64 * 1024)
})

test("a delivery waits while Teleproxy reports no quota, then runs once quota is back", async () => {
  const { db, ws, pair, create } = await setup()
  const laptop = await pair("Laptop")
  await setPrimary(db, "owner", ws.id, laptop.id, null)
  const account = (left: number, renews: number | null) => ({
    id: "a".repeat(32), name: "Max", provider: "claude" as const, state: "ready" as const, checkedAt: 0, session: { left, renews }, week: { left: 90, renews: null },
    models: [], plan: "max5" as const, credits: null, eligible: true, activity: [],
  })
  const report = (accounts: unknown[]) => db.insert(teleproxyReports).values({ machineId: laptop.id, snapshot: "s", updatedAt: Date.now(), accounts: accounts as never })
    .onConflictDoUpdate({ target: teleproxyReports.machineId, set: { accounts: accounts as never } })
  const now = Date.now()
  await report([account(0, now + 3_600_000)])
  const hook = await create({ maxAgeSeconds: 7200 })
  await receiveWebhook(db, hook.params, post({}), now)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(laptop), runners, now + 60_000)).deliveries, [])
  assert.equal((await deviceSync(db, laptop, { since: -1, applied: -1 })).hooks, true, "it keeps waiting, so the computer keeps asking")
  await report([account(40, now + 3_600_000)])
  assert.equal((await claimDeliveriesFromToken(db, byId(laptop), runners, now + 120_000)).deliveries.length, 1)

  // Other providers are not held back by it, and an exhausted window that has renewed counts as back.
  assert.equal(providerHasQuota([account(0, now + 1000)] as never, "codex", now), true)
  assert.equal(providerHasQuota([account(0, now - 1000)] as never, "claudeAgent", now), true)
  assert.equal(providerHasQuota([account(0, now + 1000)] as never, "claudeAgent", now), false)
  assert.equal(providerHasQuota([], "claudeAgent", now), true)
})

test("a delivery nobody picked up in time expires, and a lost claim goes back in the queue", async () => {
  const { db, pair, create } = await setup()
  const [first, second] = [await pair("Laptop"), await pair("Office")]
  const hook = await create({ maxAgeSeconds: 60 })
  const at = Date.now()
  const old = await receiveWebhook(db, hook.params, post({ old: true }), at)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(first), runners, at + 61_000)).deliveries, [])
  const [expired] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, old.id))
  assert.deepEqual([expired!.outcome, expired!.state, expired!.payload], ["expired", null, null])

  const fresh = await receiveWebhook(db, hook.params, post({ fresh: true }), at + 70_000)
  assert.equal((await claimDeliveriesFromToken(db, byId(first), runners, at + 71_000)).deliveries[0]?.id, fresh.id)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(second), runners, at + 72_000)).deliveries, [])
  // The computer died before it started the session: after the lease, the other one gets it.
  const wide = await create({ maxAgeSeconds: 7200 })
  const kept = await receiveWebhook(db, wide.params, post({}), at)
  await claimDeliveriesFromToken(db, byId(first), runners, at + 1000)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(second), runners, at + 5 * 60_000)).deliveries, [])
  assert.equal((await claimDeliveriesFromToken(db, byId(second), runners, at + 11 * 60_000)).deliveries[0]?.id, kept.id)
})

test("a webhook belongs to its owner's workspace and goes away with its deliveries", async () => {
  const { db, ws, create } = await setup()
  const hook = await create()
  await receiveWebhook(db, hook.params, post({}))
  await assert.rejects(listWebhooks(db, "stranger", ws.id), { status: 404 })
  await assert.rejects(setWebhookEnabled(db, "stranger", { id: ws.id, webhookId: hook.id, enabled: false }), { status: 404 })
  await assert.rejects(deleteWebhook(db, "stranger", ws.id, hook.id), { status: 404 })
  await assert.rejects(createWebhook(db, "owner", v.parse(WebhookBody, { ...base, id: ws.id, machineId: "mc_unknown" })), { status: 404 })
  assert.deepEqual(await deleteWebhook(db, "owner", ws.id, hook.id), { id: hook.id, removed: true })
  assert.deepEqual(await db.select().from(webhookDeliveries), [])
})

test("receiveWebhook validates before writes, skips COUNT on accepted, and bounds prune deletes to 100", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [ws] = await privateWorkspaces(db, "owner")
  const made = await createWebhook(db, "owner", v.parse(WebhookBody, {
    ...base, id: ws!.id,
    signature: { header: "x-sig", encoding: "hex", prefix: "sha256=", secret: "s".repeat(20) },
    filters: [{ path: "body.ok", equals: true }],
  }))
  const [, , , id, token] = new URL(made.url).pathname.split("/")
  const params = { id: id!, token: token! }
  const sign = (body: string) => "sha256=" + createHmac("sha256", "s".repeat(20)).update(body).digest("hex")

  // Invalid token & >64KiB body do zero writes
  logged.length = 0
  await assert.rejects(receiveWebhook(db, { id: id!, token: "whk_" + "a".repeat(43) }, post({ ok: true })), { status: 404 })
  assert.equal(logged.filter(q => /^(insert|update|delete)/i.test(q.sql)).length, 0)
  logged.length = 0
  await assert.rejects(receiveWebhook(db, params, post("x".repeat(65 * 1024))), { status: 413 })
  assert.equal(logged.filter(q => /^(insert|update|delete)/i.test(q.sql)).length, 0)

  // Accepted webhook skips COUNT(*) and uses LIMIT 100 on prune delete
  const goodBody = JSON.stringify({ ok: true })
  logged.length = 0
  assert.equal((await receiveWebhook(db, params, post(goodBody, { "x-sig": sign(goodBody) }))).outcome, "accepted")
  assert.equal(logged.some(q => /count\(\*\)/i.test(q.sql)), false)
  const del = logged.find(q => /^delete /i.test(q.sql))!
  assert.match(del.sql, /rowid IN \(SELECT rowid FROM .* LIMIT 100\)/i)

  // Refusals also clear overdue payloads while the computer is offline.
  const later = Date.now() + 3_600_001
  assert.equal((await receiveWebhook(db, params, post(goodBody, { "x-sig": "sha256=deadbeef" }), later)).outcome, "rejected_signature")
  const [expired] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.outcome, "expired"))
  assert.equal(expired?.payload, null)
})

test("an accepted replay key past retention cannot block delivery behind a cleanup backlog", async () => {
  const { db, create } = await setup()
  const hook = await create({ replayKey: "{{body.id}}" })
  const now = Date.now()
  const old = now - 15 * 86_400_000
  for (let i = 0; i < 101; i++) {
    await db.insert(webhookDeliveries).values({
      id: String(i), webhookId: hook.params.id!, at: old + i, outcome: "accepted", replayKey: String(i), finishedAt: old + i,
    })
  }
  const send = () => receiveWebhook(db, hook.params, post({ id: "100" }), now)
  assert.equal((await send()).outcome, "accepted")
  assert.equal((await db.select().from(webhookDeliveries)).length, 2)
  assert.equal((await send()).outcome, "duplicate")
})

test("claimDeliveries claims atomically in 1 UPDATE trip uncontended and under 6-row contention without over-claiming or double-claiming", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  let onClaimUpdate: (() => void) | undefined
  const db = testDb({
    logQuery(sql, params) {
      logged.push({ sql, params })
      if (/^update "webhook_deliveries" set "state" = \?, "machine_id" = \?, "claimed_at" = \?.*returning/i.test(sql)) {
        const hook = onClaimUpdate
        onClaimUpdate = undefined
        hook?.()
      }
    },
  })
  const [ws] = await privateWorkspaces(db, "owner")
  const pair = async (name: string) => machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, name)).token)
  const [first, second] = [await pair("Laptop"), await pair("Office")]
  const made = await createWebhook(db, "owner", v.parse(WebhookBody, { ...base, id: ws!.id, maxPerHour: 100 }))
  const [, , , id, token] = new URL(made.url).pathname.split("/")
  const params = { id: id!, token: token! }
  const at = Date.now()

  // 1. Uncontended: 2 queued deliveries claimed in 1 UPDATE trip (down from 2), FIFO order preserved.
  const u1 = await receiveWebhook(db, params, post({ n: 1 }), at + 1)
  const u2 = await receiveWebhook(db, params, post({ n: 2 }), at + 2)
  logged.length = 0
  const uncontended = await claimDeliveriesFromToken(db, byId(first), runners, at + 10, 2)
  const uncontendedUpdates = logged.filter((q) => /^update "webhook_deliveries".*returning/i.test(q.sql))
  assert.deepEqual(uncontended.deliveries.map((d) => d.id), [u1.id, u2.id])
  assert.equal(uncontendedUpdates.length, 1)

  // 2. 6-row contention: 8 queued deliveries where another machine claims the first 6 right before our UPDATE.
  const batch8: string[] = []
  for (let i = 0; i < 8; i++) batch8.push((await receiveWebhook(db, params, post({ c: i }), at + 100 + i)).id)
  const sqlite = db.$client
  onClaimUpdate = () => {
    const placeholders = batch8.slice(0, 6).map(() => "?").join(", ")
    sqlite.prepare(`UPDATE webhook_deliveries SET state = 'claimed', machine_id = ?, claimed_at = ? WHERE id IN (${placeholders})`).run(second.id, at + 200, ...batch8.slice(0, 6))
  }
  logged.length = 0
  const contested = await claimDeliveriesFromToken(db, byId(first), runners, at + 200, 2)
  const contestedUpdates = logged.filter((q) => /^update "webhook_deliveries".*returning/i.test(q.sql))
  assert.deepEqual(contested.deliveries.map((d) => d.id), batch8.slice(6, 8))
  assert.equal(contestedUpdates.length, 1)

  // Verify the claim UPDATE query plan uses PK search without full table scans.
  const planRows = sqlite.prepare(`EXPLAIN QUERY PLAN ${contestedUpdates[0]!.sql}`).all(...contestedUpdates[0]!.params.map((p) => (typeof p === "string" || typeof p === "number" ? p : null)))
  const plan = planRows.map((row) => String(row.detail)).join("; ")
  assert.doesNotMatch(plan, /SCAN webhook_deliveries/, plan)

  // 3. Never over-claims past limit (6 queued, limit=2 -> exactly 2 claimed; limit=1 -> exactly 1 claimed).
  const batch6: string[] = []
  for (let i = 0; i < 6; i++) batch6.push((await receiveWebhook(db, params, post({ lim: i }), at + 300 + i)).id)
  const lim2 = await claimDeliveriesFromToken(db, byId(first), runners, at + 400, 2)
  assert.deepEqual(lim2.deliveries.map((d) => d.id), batch6.slice(0, 2))
  const lim1 = await claimDeliveriesFromToken(db, byId(first), runners, at + 401, 1)
  assert.deepEqual(lim1.deliveries.map((d) => d.id), batch6.slice(2, 3))

  // 4. Two racing machines across remaining 3 deliveries: zero double-claims, each within limit.
  const [raceA, raceB] = await Promise.all([
    claimDeliveriesFromToken(db, byId(first), runners, at + 402, 2),
    claimDeliveriesFromToken(db, byId(second), runners, at + 402, 2),
  ])
  const raceIds = [...raceA.deliveries, ...raceB.deliveries].map((d) => d.id)
  assert.equal(raceIds.length, 3)
  assert.equal(new Set(raceIds).size, 3)
  assert.ok(raceA.deliveries.length <= 2 && raceB.deliveries.length <= 2)
})

test("webhook write helpers reject non-owners without modifying rows or recording history", async () => {
  const { db, ws, pair, create } = await setup()
  const laptop = await pair("Laptop")
  const hook = await create({ machineId: laptop.id })
  await assert.rejects(createWebhook(db, "stranger", v.parse(WebhookBody, { ...base, id: ws.id, machineId: laptop.id })), { status: 404 })
  await assert.rejects(setWebhookEnabled(db, "stranger", { id: ws.id, webhookId: hook.id, enabled: false }), { status: 404 })
  await assert.rejects(rotateWebhookToken(db, "stranger", ws.id, hook.id), { status: 404 })
  await assert.rejects(deleteWebhook(db, "stranger", ws.id, hook.id), { status: 404 })
  assert.equal((await listWebhooks(db, "owner", ws.id)).webhooks.length, 1)
  assert.equal((await listWebhooks(db, "owner", ws.id)).webhooks[0]?.enabled, true)
})

test("a default folder still needs the chosen agent signed in", async () => {
  const { db, pair, create } = await setup()
  const machine = await pair("Laptop")
  const hook = await create({ project: "" })
  await receiveWebhook(db, hook.params, post({}))
  const local = { t3: false, claude: true, codex: true }
  for (const claude of [false, true]) {
    const runs = { on: true, agents: { claude, codex: true } }
    await db.run(sql`UPDATE machines SET setup = ${JSON.stringify({ runs })} WHERE id = ${machine.id}`)
    assert.equal((await claimDeliveriesFromToken(db, byId(machine), local)).deliveries.length, claude ? 1 : 0)
  }
})

test("reported readiness applies to explicit settings and only T3 claims worktrees and options", async () => {
  const { db, pair, create } = await setup()
  const machine = await pair("Laptop")
  for (const extra of [{}, { worktreeBase: "main" }, { options: { effort: "high" } }]) {
    const hook = await create("worktreeBase" in extra || "options" in extra ? { ...extra, provider: "", model: "" } : extra)
    await receiveWebhook(db, hook.params, post({}))
  }
  const runs = { on: true, agents: { claude: false, codex: true } }
  await db.run(sql`UPDATE machines SET setup = ${JSON.stringify({ runs })} WHERE id = ${machine.id}`)
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(machine), { ...runners, t3: false })).deliveries, [])
})
