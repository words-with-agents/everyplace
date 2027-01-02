import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { makeSignature } from "better-auth/crypto"
import { jwt } from "better-auth/plugins"
import { defineAuth } from "vite-hub/auth"
import { handleAuthRequest } from "@vite-hub/auth/internal/server"
import { signIn } from "@vite-hub/auth/test"
import * as v from "valibot"
import { authSchema, session as authSession, user as authUser } from "../server/databases/default/auth.ts"
import * as everyplaceSchema from "../server/databases/default/everyplace.ts"
import { webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import mcpOAuthMiddleware from "../server/middleware/mcp-oauth.ts"
import { createAuthDatabase, memberPolicy, parseMembers } from "../server/utils/access.ts"
import { apiKeys } from "../server/utils/machine-keys.ts"
import { organizationPlugin } from "../server/utils/organization-plugin.ts"
import { createTask, TaskBody } from "../server/utils/tasks.ts"
import { claimDeliveriesFromToken, KEEP_DELIVERIES_MS } from "../server/utils/webhooks.ts"
import { pairComputer, privateWorkspaces, testD1, testDb } from "./helpers.ts"

const SECRET = "test-only-auth-secret-2uz8en6tvw4m3ypq"
const ORIGIN = "https://everyplace.test"
const FULL_SCHEMA = { ...authSchema, ...everyplaceSchema }

async function makeSessionCookie(auth: ReturnType<typeof betterAuth>, userId: string) {
  const ctx = await auth.$context
  const { token } = await ctx.internalAdapter.createSession(userId)
  const signed = encodeURIComponent(`${token}.${await makeSignature(token, ctx.secret)}`)
  return {
    token,
    headers: new Headers({ cookie: `${ctx.authCookies.sessionToken.name}=${signed}` }),
  }
}

test("createAuthDatabase collapses auth.api.getSession() to 1 SQL JOIN with full parity and handles expiry/revocation", async () => {
  const queries: string[] = []
  const db = testDb({ logQuery(query) { queries.push(query) } })

  await db.insert(authUser).values({
    id: "u_alice",
    name: "Alice",
    email: "alice@example.com",
    emailVerified: true,
    image: "https://example.com/a.png",
  })

  const optimizedAuth = betterAuth({
    baseURL: ORIGIN,
    secret: SECRET,
    database: createAuthDatabase(db, FULL_SCHEMA),
    plugins: [organizationPlugin(), apiKeys()],
    logger: { disabled: true },
  })
  const baselineAuth = betterAuth({
    baseURL: ORIGIN,
    secret: SECRET,
    database: drizzleAdapter(db, { provider: "sqlite", schema: FULL_SCHEMA }),
    plugins: [organizationPlugin(), apiKeys()],
    logger: { disabled: true },
  })

  const { token, headers } = await makeSessionCookie(optimizedAuth, "u_alice")

  // Baseline drizzleAdapter executes 2 separate SQL queries (session + user).
  queries.length = 0
  const baselineResult = await baselineAuth.api.getSession({ headers })
  const baselineQueryCount = queries.length
  assert.ok(baselineResult)
  assert.equal(baselineQueryCount, 2, `expected baseline getSession to run 2 queries, got ${baselineQueryCount}`)

  // Optimized createAuthDatabase executes 1 single SQL JOIN query with deep-equal output.
  queries.length = 0
  const optimizedResult = await optimizedAuth.api.getSession({ headers })
  const optimizedQueryCount = queries.length
  assert.ok(optimizedResult)
  assert.equal(optimizedQueryCount, 1, `expected optimized getSession to run 1 query, got ${optimizedQueryCount}: ${queries.join(" | ")}`)
  assert.match(queries[0]!, /inner join/i)
  assert.deepEqual(optimizedResult, baselineResult)
  assert.ok(optimizedResult.session.expiresAt instanceof Date)
  assert.ok(optimizedResult.user.createdAt instanceof Date)

  // Expired session returns null.
  await db.update(authSession).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(authSession.token, token))
  const expired = await optimizedAuth.api.getSession({ headers })
  assert.equal(expired, null)

  // Revoked/deleted session returns null.
  const second = await makeSessionCookie(optimizedAuth, "u_alice")
  assert.ok(await optimizedAuth.api.getSession({ headers: second.headers }))
  await db.delete(authSession).where(eq(authSession.token, second.token))
  assert.equal(await optimizedAuth.api.getSession({ headers: second.headers }), null)
})

test("invite-only access policy runs 1 warm SQL JOIN on get-session and reflects member removal immediately", async () => {
  const queries: string[] = []
  const db = testDb({ logQuery(query) { queries.push(query) } })
  const database = createAuthDatabase(db, FULL_SCHEMA)

  let membersList = "alice@example.com"
  const cachedPolicies = new Map<string, ReturnType<typeof memberPolicy>>()
  const policyFor = (list: string) => {
    if (!cachedPolicies.has(list)) cachedPolicies.set(list, memberPolicy(parseMembers(list)))
    return cachedPolicies.get(list)
  }

  const definition = defineAuth(() => ({
    baseURL: ORIGIN,
    secret: SECRET,
    database,
    access: { policy: policyFor(membersList) },
  }))
  const handle = (request: Request) => handleAuthRequest(definition, request)

  const signed = await signIn({ email: "alice@example.com", name: "Alice", emailVerified: true }, definition)
  assert.equal(memberPolicy(parseMembers(membersList))?.recheck, "5m")

  // Both first (post-signIn) and repeat requests within 5m run 1 single JOIN query (down from 5 with recheck: "0s").
  queries.length = 0
  const warmRes1 = await handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: signed.headers }))
  assert.equal(warmRes1.status, 200)
  assert.equal((await warmRes1.json())?.user?.email, "alice@example.com")
  assert.equal(queries.length, 1, `expected 1 query on warm invite-only get-session, got ${queries.length}: ${queries.join(" | ")}`)
  assert.match(queries[0]!, /inner join/i)

  queries.length = 0
  const warmRes2 = await handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: signed.headers }))
  assert.equal(warmRes2.status, 200)
  assert.equal((await warmRes2.json())?.user?.email, "alice@example.com")
  assert.equal(queries.length, 1, `expected 1 query on repeat warm invite-only get-session, got ${queries.length}`)

  // Removing Alice from EVERYPLACE_MEMBERS builds a new policy (mirroring authParts memoization) and takes effect immediately.
  membersList = "bob@example.com"
  const removedRes = await handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: signed.headers }))
  assert.equal(removedRes.status, 200)
  assert.equal(await removedRes.json(), null, "removed member must be signed out immediately")

  // Revoking a warm session while still in EVERYPLACE_MEMBERS still returns null (no cookie cache).
  membersList = "alice@example.com"
  const secondSignIn = await signIn({ email: "alice@example.com", name: "Alice", emailVerified: true }, definition)
  const warmRes = await handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: secondSignIn.headers }))
  assert.equal((await warmRes.json())?.user?.email, "alice@example.com")
  await db.delete(authSession).where(eq(authSession.token, secondSignIn.session.token))
  const revokedRes = await handle(new Request(`${ORIGIN}/api/auth/get-session`, { headers: secondSignIn.headers }))
  assert.equal(await revokedRes.json(), null, "revoked session must return null even during 5m policy window")
})

test("verifyJWT accepts a new signing key from another instance after warming the list", async () => {
  const db = testDb()
  const options = { baseURL: ORIGIN, secret: SECRET, logger: { disabled: true } }
  const reader = betterAuth({ ...options, database: createAuthDatabase(db, FULL_SCHEMA), plugins: [jwt()] })
  const writer = betterAuth({ ...options, database: drizzleAdapter(db, { provider: "sqlite", schema: FULL_SCHEMA }), plugins: [jwt()] })
  const body = { payload: { sub: "member" } }
  const first = await writer.api.signJWT({ body })
  assert.equal((await reader.api.verifyJWT({ body: first })).payload?.sub, "member")
  await db.delete(authSchema.jwks)
  const rotated = await writer.api.signJWT({ body })
  assert.equal((await reader.api.verifyJWT({ body: rotated })).payload?.sub, "member")
})

test("createAuthDatabase caches JWKS per DB, invalidates on mutations, handles rotated kid, and isolates DBs", async () => {
  const queriesA: string[] = []
  const queriesB: string[] = []
  const dbA = testDb({ logQuery(query) { queriesA.push(query) } })
  const dbB = testDb({ logQuery(query) { queriesB.push(query) } })

  const authA = betterAuth({
    baseURL: ORIGIN,
    secret: SECRET,
    database: createAuthDatabase(dbA, FULL_SCHEMA),
    plugins: [jwt()],
    logger: { disabled: true },
  })
  const authB = betterAuth({
    baseURL: ORIGIN,
    secret: SECRET,
    database: createAuthDatabase(dbB, FULL_SCHEMA),
    plugins: [jwt()],
    logger: { disabled: true },
  })

  const ctxA = await authA.$context
  const ctxB = await authB.$context

  // Seed one JWK in dbA via adapter.create so both findMany and findOne are exercised.
  const createdA = await ctxA.adapter.create<{ id: string; publicKey: string; privateKey: string; createdAt: Date }>({
    model: "jwks",
    data: {
      publicKey: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "key-a" }),
      privateKey: "priv-a",
      createdAt: new Date(),
    },
  })
  const createdB = await ctxB.adapter.create<{ id: string; publicKey: string; privateKey: string; createdAt: Date }>({
    model: "jwks",
    data: {
      publicKey: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "key-b" }),
      privateKey: "priv-b",
      createdAt: new Date(),
    },
  })

  // Cold read populates cache (1 query).
  queriesA.length = 0
  const list1 = await ctxA.adapter.findMany<{ id: string }>({ model: "jwks" })
  assert.deepEqual(list1.map(row => row.id), [createdA.id])
  assert.equal(queriesA.length, 1)

  // Caller mutating returned array must not corrupt cache.
  list1.pop()

  // Lists must stay fresh, but a subsequent ID lookup needs no extra query.
  queriesA.length = 0
  const list2 = await ctxA.adapter.findMany<{ id: string }>({ model: "jwks" })
  assert.equal(queriesA.length, 1)
  queriesA.length = 0
  const byId = await ctxA.adapter.findOne<{ id: string }>({ model: "jwks", where: [{ field: "id", value: createdA.id }] })
  assert.deepEqual(list2.map(row => row.id), [createdA.id])
  assert.equal(byId?.id, createdA.id)
  assert.equal(queriesA.length, 0, `expected 0 queries on warm JWKS reads, got ${queriesA.length}`)

  // Separate DB instance is completely isolated (zero cross-DB leakage).
  queriesB.length = 0
  const listB = await ctxB.adapter.findMany<{ id: string }>({ model: "jwks" })
  assert.deepEqual(listB.map(row => row.id), [createdB.id])
  assert.equal(queriesB.length, 1)

  // Cross-isolate key rotation: row inserted directly into dbA bypassing adapter is still found on findOne miss.
  await dbA.insert(authSchema.jwks).values({
    id: "jwk_rotated_remote",
    publicKey: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "key-remote" }),
    privateKey: "priv-remote",
    createdAt: new Date(),
  })
  queriesA.length = 0
  const remoteHit = await ctxA.adapter.findOne<{ id: string }>({ model: "jwks", where: [{ field: "id", value: "jwk_rotated_remote" }] })
  assert.equal(remoteHit?.id, "jwk_rotated_remote")
  assert.ok(queriesA.length >= 1)

  // Adapter write (create / update / delete) invalidates cache immediately.
  await ctxA.adapter.findMany({ model: "jwks" })
  const createdA2 = await ctxA.adapter.create<{ id: string }>({
    model: "jwks",
    data: {
      publicKey: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "key-a2" }),
      privateKey: "priv-a2",
      createdAt: new Date(),
    },
  })
  queriesA.length = 0
  const afterCreate = await ctxA.adapter.findMany<{ id: string }>({ model: "jwks" })
  assert.equal(queriesA.length, 1, "create must invalidate JWKS cache")
  assert.ok(afterCreate.some(row => row.id === createdA2.id))

  await ctxA.adapter.delete({ model: "jwks", where: [{ field: "id", value: createdA2.id }] })
  queriesA.length = 0
  const afterDelete = await ctxA.adapter.findOne({ model: "jwks", where: [{ field: "id", value: createdA2.id }] })
  assert.equal(queriesA.length, 1, "delete must invalidate JWKS cache")
  assert.equal(afterDelete, null)
})

test("server/auth.ts wires createAuthDatabase and mcp-oauth middleware lazy-imports vite-hub/auth/mcp", () => {
  const authSource = readFileSync(new URL("../server/auth.ts", import.meta.url), "utf8")
  assert.ok(authSource.includes("createAuthDatabase(db, schema)"), "server/auth.ts must use createAuthDatabase")
  assert.equal(authSource.includes("drizzleAdapter("), false, "server/auth.ts must not call bare drizzleAdapter")

  const mwSource = readFileSync(new URL("../server/middleware/mcp-oauth.ts", import.meta.url), "utf8")
  assert.equal(/^import\s+.*vite-hub\/auth\/mcp/m.test(mwSource), false, "mcp-oauth middleware must not statically import vite-hub/auth/mcp")
  assert.ok(mwSource.includes('await import("vite-hub/auth/mcp")'), "mcp-oauth middleware must dynamically import vite-hub/auth/mcp")

  // Non-well-known request returns undefined synchronously without touching vite-hub/auth/mcp.
  const nonWellKnown = mcpOAuthMiddleware(Reflect.get({
    event: {
      url: new URL("https://everyplace.test/api/workspaces"),
      req: new Request("https://everyplace.test/api/workspaces"),
    },
  }, "event"))
  assert.equal(nonWellKnown, undefined)
})

const runners = { t3: true, claude: true, codex: true }
const hourly = { every: "hour", timeZone: "UTC" }
const T0 = Date.parse("2026-01-15T10:20:00Z")
const SLOT = Date.parse("2026-01-15T11:00:00Z")

test("claimDeliveriesFromToken collapses 10 due tasks to 10 SQL statements with idempotency, guards, and 100-row cap", async () => {
  const queries: string[] = []
  const db = testDb({ logQuery(query) { queries.push(query) } })
  const [ws] = await privateWorkspaces(db, "owner")
  const paired = await pairComputer(db, "owner", ws!.id, "Workstation")
  const auth = `Bearer ${paired.token}`

  const taskIds: string[] = []
  for (let i = 0; i < 10; i++) {
    const task = await createTask(db, "owner", v.parse(TaskBody, {
      id: ws!.id,
      name: `Task ${i}`,
      prompt: `Run task ${i}.`,
      provider: "claudeAgent",
      model: "claude-sonnet-5-5",
      project: "everyplace",
      schedule: hourly,
    }), T0)
    taskIds.push(task.id)
  }

  // Simulate crash before advance on task 3: delivery already exists for schedule:${SLOT}.
  await db.insert(webhookDeliveries).values({
    id: "wd_existing_3",
    webhookId: taskIds[3]!,
    at: SLOT,
    outcome: "accepted",
    state: "queued",
    replayKey: `schedule:${SLOT}`,
  })

  // Seed 125 expired deliveries (> 14 days old) across due tasks to verify 100-row expiry cap.
  const now = SLOT + 5_000
  const expiredAt = now - KEEP_DELIVERIES_MS - 1_000
  await db.insert(webhookDeliveries).values(
    Array.from({ length: 125 }, (_, i) => ({
      id: `wd_old_${String(i).padStart(3, "0")}`,
      webhookId: taskIds[i % taskIds.length]!,
      at: expiredAt - i,
      outcome: "accepted" as const,
      state: "finished" as const,
    })),
  )

  queries.length = 0
  const claimed = await claimDeliveriesFromToken(db, auth, runners, now, 2)
  const statementCount = queries.length

  assert.equal(claimed.deliveries.length, 2)
  assert.ok(statementCount <= 12, `expected <= 12 SQL statements for 10 due tasks, got ${statementCount}`)
  assert.equal(statementCount, 10, `expected exactly 10 SQL statements for 10 due tasks, got ${statementCount}`)

  // Every task advanced next_run_at to SLOT + 1h.
  const updatedTasks = await db.select({ id: webhooks.id, nextRunAt: webhooks.nextRunAt }).from(webhooks)
  assert.equal(updatedTasks.length, 10)
  for (const row of updatedTasks) {
    assert.equal(row.nextRunAt, SLOT + 3_600_000, `task ${row.id} should advance nextRunAt`)
  }

  // ON CONFLICT DO NOTHING: exactly 10 deliveries exist for SLOT (9 newly inserted + 1 pre-existing wd_existing_3).
  const allDeliveries = await db.select().from(webhookDeliveries)
  const slotDeliveries = allDeliveries.filter(row => row.replayKey === `schedule:${SLOT}`)
  assert.equal(slotDeliveries.length, 10)
  assert.ok(slotDeliveries.some(row => row.id === "wd_existing_3"))
  assert.equal(slotDeliveries.filter(row => row.webhookId === taskIds[3]).length, 1)

  // Bounded DELETE pruned at most 100 of the 125 expired deliveries (leaving 25 old rows).
  const remainingOld = allDeliveries.filter(row => row.id.startsWith("wd_old_"))
  assert.equal(remainingOld.length, 25, `expected 25 expired rows remaining after LIMIT 100 prune, got ${remainingOld.length}`)
})

test("claimDeliveriesFromToken handles 0, 1, and 18 (>batch size) due tasks cleanly", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const paired = await pairComputer(db, "owner", ws!.id, "Runner")
  const auth = `Bearer ${paired.token}`

  // 0 due tasks.
  const empty = await claimDeliveriesFromToken(db, auth, runners, SLOT + 1_000, 2)
  assert.deepEqual(empty.deliveries, [])

  // 1 due task.
  const first = await createTask(db, "owner", v.parse(TaskBody, {
    id: ws!.id, name: "Single", prompt: "One.", provider: "claudeAgent", model: "claude-sonnet-5-5",
    project: "everyplace", schedule: hourly,
  }), T0)
  const oneClaim = await claimDeliveriesFromToken(db, auth, runners, SLOT + 1_000, 2)
  assert.equal(oneClaim.deliveries.length, 1)
  assert.equal(oneClaim.deliveries[0]!.webhook.id, first.id)

  // 18 due tasks (spans 2 chunks of 15 + 3, staying well under D1's 100-param cap).
  const nextSlot = SLOT + 3_600_000
  const batchIds: string[] = [first.id]
  for (let i = 0; i < 17; i++) {
    const t = await createTask(db, "owner", v.parse(TaskBody, {
      id: ws!.id, name: `Batch ${i}`, prompt: "Many.", provider: "claudeAgent", model: "claude-sonnet-5-5",
      project: "everyplace", schedule: hourly,
    }), SLOT + 10_000)
    batchIds.push(t.id)
  }
  await db.insert(webhookDeliveries).values(Array.from({ length: 108 }, (_, i) => ({
    id: `wd_expired_${i}`,
    webhookId: batchIds[i % batchIds.length]!,
    at: nextSlot - KEEP_DELIVERIES_MS - 1,
    outcome: "accepted" as const,
    state: "finished" as const,
  })))
  const manyClaim = await claimDeliveriesFromToken(db, auth, runners, nextSlot + 1_000, 2)
  assert.equal(manyClaim.deliveries.length, 2)
  assert.equal((await db.select().from(webhookDeliveries)).some(row => row.at < nextSlot - KEEP_DELIVERIES_MS), false)
  const rows = await db.select({ id: webhooks.id, nextRunAt: webhooks.nextRunAt }).from(webhooks)
  assert.equal(rows.length, 18)
  for (const row of rows) {
    assert.equal(row.nextRunAt, nextSlot + 3_600_000, `task ${row.id} in 18-task batch should advance`)
  }
  const queuedForSlot = (await db.select().from(webhookDeliveries)).filter(r => r.replayKey === `schedule:${nextSlot}`)
  assert.equal(queuedForSlot.length, 18)
})

test("concurrent claimDeliveriesFromToken calls on 10 due tasks queue each slot once without double-claiming", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const [first, second] = [
    await pairComputer(db, "owner", ws!.id, "MacA"),
    await pairComputer(db, "owner", ws!.id, "MacB"),
  ]
  for (let i = 0; i < 10; i++) {
    await createTask(db, "owner", v.parse(TaskBody, {
      id: ws!.id, name: `Race ${i}`, prompt: "Race.", provider: "claudeAgent", model: "claude-sonnet-5-5",
      project: "everyplace", schedule: hourly,
    }), T0)
  }

  const [a, b] = await Promise.all([
    claimDeliveriesFromToken(db, `Bearer ${first.token}`, runners, SLOT + 1_000, 2),
    claimDeliveriesFromToken(db, `Bearer ${second.token}`, runners, SLOT + 1_000, 2),
  ])
  const claimedIds = [...a.deliveries, ...b.deliveries].map(d => d.id)
  assert.equal(new Set(claimedIds).size, claimedIds.length, "no delivery may be claimed twice")
  assert.equal(claimedIds.length, 4)

  const deliveriesForSlot = (await db.select().from(webhookDeliveries)).filter(r => r.replayKey === `schedule:${SLOT}`)
  assert.equal(deliveriesForSlot.length, 10, "each due task queues exactly one delivery under concurrency")
  const rows = await db.select({ nextRunAt: webhooks.nextRunAt }).from(webhooks)
  assert.ok(rows.every(row => row.nextRunAt === SLOT + 3_600_000))
})

/** Tasks due together on D1, which refuses a compound SELECT of more than 5 terms. `hooks.before` runs ahead of each request. */
async function dueOnD1(count: number) {
  const hooks: { before?: () => void } = {}
  const { db, sqlite } = testD1(async () => hooks.before?.())
  // Pairing needs the SQLite driver. Claims go through the driver of production, on the same database.
  const local = drizzle({ client: sqlite })
  const [ws] = await privateWorkspaces(local, "owner")
  const pair = async (name: string) => `Bearer ${(await pairComputer(local, "owner", ws!.id, name)).token}`
  const laptop = await pair("Laptop")
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    ids.push((await createTask(local, "owner", v.parse(TaskBody, {
      id: ws!.id, name: `Due ${i}`, prompt: "Due.", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "everyplace", schedule: hourly,
    }), T0)).id)
  }
  sqlite.limits.compoundSelect = 5
  const claim = (auth: string) => claimDeliveriesFromToken(db, auth, runners, SLOT)
  const drain = async (auth: string) => {
    const taken: string[] = []
    for (;;) {
      const { deliveries } = await claim(auth)
      if (!deliveries.length) return taken
      taken.push(...deliveries.map(delivery => delivery.webhook.id))
    }
  }
  const runs = () => db.select().from(webhookDeliveries)
  const slots = async () => new Map((await db.select({ id: webhooks.id, next: webhooks.nextRunAt }).from(webhooks)).map(row => [row.id, row.next]))
  return { db, sqlite, hooks, ids: ids.sort(), pair, laptop, claim, drain, runs, slots }
}

for (const count of [1, 5, 6, 16, 40]) test(`${count} due at once: each task runs once within D1's compound SELECT limit`, async () => {
  const { ids, laptop, drain, runs, slots } = await dueOnD1(count)
  assert.deepEqual((await drain(laptop)).sort(), ids)
  const queued = await runs()
  assert.deepEqual(queued.map(run => run.webhookId).sort(), ids)
  for (const run of queued) assert.deepEqual([run.replayKey, run.outcome, run.at], [`schedule:${SLOT}`, "accepted", SLOT])
  assert.deepEqual([...(await slots()).values()], ids.map(() => SLOT + 3_600_000))
})

for (const change of ["row_version = row_version + 1", "next_run_at = next_run_at - 1"]) test(`an edit (${change}) keeps only that task out of 16 due at once`, async () => {
  const { ids, sqlite, hooks, laptop, claim, runs, slots } = await dueOnD1(16)
  const edited = ids[7]!, others = ids.filter(id => id !== edited)
  let trips = 0
  // The first request finds the due tasks and the second queues them.
  hooks.before = () => {
    if (++trips === 2) sqlite.prepare(`UPDATE webhooks SET ${change} WHERE id = ?`).run(edited)
  }
  await claim(laptop)
  hooks.before = undefined
  assert.deepEqual((await runs()).map(run => run.webhookId).sort(), others)
  const next = await slots()
  assert.ok(next.get(edited)! <= SLOT)
  for (const id of others) assert.equal(next.get(id), SLOT + 3_600_000)
  await claim(laptop)
  assert.equal((await runs()).filter(run => run.webhookId === edited).length, 1)
})

test("two computers asking at once share 16 due tasks without running one twice", async () => {
  const { ids, pair, laptop, drain, runs } = await dueOnD1(16)
  const office = await pair("Office")
  const taken = await Promise.all([drain(laptop), drain(office)])
  assert.ok(taken.every(list => list.length))
  assert.deepEqual(taken.flat().sort(), ids)
  assert.equal((await runs()).length, 16)
})

test("16 runs queued before a crash are not queued again, and every slot still advances", async () => {
  const { db, ids, laptop, drain, runs, slots } = await dueOnD1(16)
  for (const [i, webhookId] of ids.entries()) await db.insert(webhookDeliveries).values({ id: `wd_crashed${i}`, webhookId, at: SLOT, outcome: "accepted", state: "queued", replayKey: `schedule:${SLOT}` })
  assert.deepEqual((await drain(laptop)).sort(), ids)
  const queued = await runs()
  assert.equal(queued.length, 16)
  assert.ok(queued.every(run => run.id.startsWith("wd_crashed")))
  assert.ok([...(await slots()).values()].every(next => next === SLOT + 3_600_000))
})
