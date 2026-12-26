import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { createGzip, gzipSync } from "node:zlib"
import { createTar } from "nanotar"
import { defineHandler } from "h3"
import { user } from "../server/databases/default/auth.ts"
import {
  createWorkspace, deviceSync, machineFromToken, saveItem, setPrimary, updateMachine, type Db,
} from "../server/utils/everyplace.ts"
import { deviceQuota } from "../server/utils/teleproxy.ts"
import { manageReader, teleproxySummaryResponse } from "../server/utils/teleproxy-reader.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp, type BuiltInSkill } from "../server/utils/agent-mcp.ts"
import { saveUsage, setAgentUsageAccess } from "../server/utils/usage.ts"
import { organizationRequest } from "../server/utils/organizations.ts"
import { skillLibrary, skillRequest, skillTokenRequest } from "../server/utils/skill-library.ts"
import { importGithub, importNpm } from "../server/utils/skill-sources.ts"
import { ImportError, LIMITS, limitStream, parseSource, skillsInArchive, untar } from "../shared/skill-import.ts"
import { pairComputer, testAuth, testDb, testKeys } from "./helpers.ts"

function isSqlValue(value: unknown): value is SQLInputValue {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array
}

function getSqlite(db: Db): DatabaseSync {
  const client = Reflect.get(db, "$client")
  if (!client || typeof client !== "object" || !("prepare" in client)) {
    throw new Error("Expected node:sqlite client on testDb")
  }
  return client
}

function trackedD1() {
  let statements = 0
  let batchRpcs = 0
  let batchedStatements = 0
  let inBatch = false
  const queries: { sql: string; params: SQLInputValue[] }[] = []

  const baseDb = testDb({
    logQuery(sql, params) {
      statements++
      if (inBatch) batchedStatements++
      const safeParams: SQLInputValue[] = []
      for (const param of params) {
        if (isSqlValue(param)) safeParams.push(param)
      }
      queries.push({ sql, params: safeParams })
    },
  })
  const sqlite = getSqlite(baseDb)

  const batch = async (items: readonly unknown[]) => {
    batchRpcs++
    inBatch = true
    try {
      const out: unknown[] = []
      for (const item of items) {
        if (item && typeof item === "object" && "toSQL" in item && typeof item.toSQL === "function") {
          const built: unknown = item.toSQL()
          if (built && typeof built === "object" && "sql" in built && typeof built.sql === "string") {
            const names = sqlite.prepare(built.sql).columns().map(column => column.name)
            assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], built.sql)
          }
        }
        out.push(await item)
      }
      return out
    } finally {
      inBatch = false
    }
  }

  const d1 = new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop === "batch") return batch
      const value: unknown = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  return {
    baseDb,
    d1,
    sqlite,
    queries,
    get rpcs() { return batchRpcs + (statements - batchedStatements) },
    get statements() { return statements },
    reset() {
      statements = 0
      batchRpcs = 0
      batchedStatements = 0
      queries.length = 0
    },
  }
}

function makeAccount(i: number, checkedAt: number) {
  return {
    id: i.toString(16).padStart(32, "0"),
    name: `Account ${i}`,
    provider: "codex" as const,
    state: "ready" as const,
    checkedAt,
    session: { left: 80, renews: checkedAt + 3_600_000 },
    week: { left: 60, renews: checkedAt + 86_400_000 },
    models: [],
    plan: "plus" as const,
    credits: 2,
    creditExpiries: [checkedAt + 7_200_000],
    eligible: true,
    activity: Array.from({ length: 12 }, (_, j) => ({
      time: `${String(j).padStart(2, "0")}:00-${String(j).padStart(2, "0")}:10`,
      success: 5,
      failed: 0,
    })),
  }
}

test("teleproxySummaryResponse SQL CASE 304 transfers 0 accounts bytes and preserves all ETag/auth semantics", async () => {
  const tracked = trackedD1()
  const db = tracked.d1

  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Personal")
  const { machineId } = await pairComputer(db, "owner", ws.id, "Primary")
  const { token } = await manageReader(db, "owner", ws.id, "owner", "create")
  const auth = `Bearer ${token}`

  // manageReader 403 & 404 preserved
  await assert.rejects(manageReader(db, "other", ws.id, "other", "create"), { status: 404 })
  await assert.rejects(manageReader(db, "owner", ws.id, "", "revoke"), { status: 403 })

  const req = (authorization: string | null, ifNoneMatch?: string, users = "owner", member = () => true) =>
    teleproxySummaryResponse(
      db,
      new Request("https://example.test/api/teleproxy/v1/summary", {
        headers: {
          ...(authorization ? { authorization } : {}),
          ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}),
        },
      }),
      users,
      member,
    )

  // 1. Empty report -> ETag "empty", 304 on exact, weak W/, list, and *
  const empty200 = await req(auth)
  assert.equal(empty200.status, 200)
  assert.equal(empty200.headers.get("cache-control"), "private, no-store")
  assert.equal(empty200.headers.get("etag"), '"empty"')
  assert.deepEqual(await empty200.json(), { updatedAt: null, accounts: [] })

  for (const inm of ['"empty"', 'W/"empty"', '"stale", W/"empty", "other"', "*"]) {
    const res = await req(auth, inm)
    assert.equal(res.status, 304, `expected 304 for ${inm}`)
    assert.equal(res.headers.get("etag"), '"empty"')
    assert.equal(res.headers.get("cache-control"), "private, no-store")
    assert.equal(await res.text(), "")
  }

  // 2. Populated report with many accounts (~10 KB JSON)
  await setPrimary(db, "owner", ws.id, machineId, null)
  const checkedAt = Date.parse("2026-12-26T20:00:00Z")
  const snap1 = crypto.randomUUID()
  const accounts1 = Array.from({ length: 20 }, (_, i) => makeAccount(i, checkedAt))
  await deviceQuota(db, machineId, { action: "report", snapshot: snap1, accounts: accounts1 })

  // Stale ETag ("empty") returns 200 with full accounts (eligible stripped) and new strong ETag
  tracked.reset()
  const full200 = await req(auth, '"empty"')
  assert.equal(full200.status, 200)
  assert.equal(full200.headers.get("cache-control"), "private, no-store")
  const etag1 = full200.headers.get("etag")!
  assert.ok(etag1.startsWith(`"${snap1}:`) && etag1.endsWith('"'))
  assert.equal(tracked.rpcs, 1)
  const q200 = tracked.queries[0]!
  const raw200 = tracked.sqlite.prepare(q200.sql).get(...q200.params)
  assert.ok(raw200 && typeof raw200 === "object" && "accounts" in raw200 && typeof raw200.accounts === "string")
  assert.ok(raw200.accounts.length > 5000, `expected >5 KB accounts on 200, got ${raw200.accounts.length}`)
  const body1: unknown = await full200.json()
  assert.ok(body1 && typeof body1 === "object" && "accounts" in body1 && Array.isArray(body1.accounts))
  assert.equal(body1.accounts.length, 20)
  assert.ok(!("eligible" in body1.accounts[0]))

  // 304 hits: exact, weak W/, comma-separated list, wildcard * -> 0 accounts bytes transferred from SQLite!
  for (const inm of [etag1, `W/${etag1}`, `"other", W/${etag1}, "another"`, "*"]) {
    tracked.reset()
    const res304 = await req(auth, inm)
    assert.equal(res304.status, 304, `expected 304 for ${inm}`)
    assert.equal(res304.headers.get("etag"), etag1)
    assert.equal(res304.headers.get("cache-control"), "private, no-store")
    assert.equal(tracked.rpcs, 1)
    const q304 = tracked.queries[0]!
    const raw304 = tracked.sqlite.prepare(q304.sql).get(...q304.params)
    assert.ok(raw304 && typeof raw304 === "object" && "accounts" in raw304)
    assert.equal(raw304.accounts, null, `SQL must return NULL accounts on 304 for ${inm}`)
  }

  // 3. Report update invalidates previous ETag
  const snap2 = crypto.randomUUID()
  await deviceQuota(db, machineId, { action: "report", snapshot: snap2, accounts: accounts1.slice(0, 2) })
  const afterUpdate = await req(auth, etag1)
  assert.equal(afterUpdate.status, 200)
  const etag2 = afterUpdate.headers.get("etag")!
  assert.notEqual(etag2, etag1)
  assert.equal((await req(auth, etag2)).status, 304)

  // 4. Auth checks STILL enforced before 304 (even with matching ETag or *)
  for (const inm of [etag2, "*"]) {
    await assert.rejects(req(null, inm), { status: 401 })
    await assert.rejects(req("Bearer epq_00000000-0000-0000-0000-000000000000", inm), { status: 401 })
    await assert.rejects(req(auth, inm, ""), { status: 401 })
    await assert.rejects(req(auth, inm, "owner", () => false), { status: 401 })
  }

  // 5. Unsetting primary invalidates etag2 -> returns 200 with "empty"
  await setPrimary(db, "owner", ws.id, null, machineId)
  const afterUnset = await req(auth, etag2)
  assert.equal(afterUnset.status, 200)
  assert.equal(afterUnset.headers.get("etag"), '"empty"')
  assert.deepEqual(await afterUnset.json(), { updatedAt: null, accounts: [] })
})

test("agentMcp returns 413 for a chunked body over 2 MiB", { timeout: 5000 }, async () => {
  const handler = defineHandler(agentMcp(trackedD1().d1, {
    user: { id: "owner", email: "owner@example.org", emailVerified: true },
    scopes: [],
    clientId: "test",
    clientName: "test",
  }, "", []))
  const request = new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2 * 1024 * 1024))
        controller.enqueue(new Uint8Array(1))
        controller.enqueue(new Uint8Array(2))
        controller.close()
      },
    }),
    duplex: "half",
  } as RequestInit)
  assert.equal(request.headers.has("content-length"), false)
  assert.equal((await handler.fetch(request)).status, 413)
})

test("agentMcp skips upfront workspaces scan on explicit-id read calls while preserving gating and CUA instructions", async () => {
  const tracked = trackedD1()
  const db = tracked.d1

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "other", name: "Other", email: "other@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(db, "owner", "Personal")
  const roWs = await createWorkspace(db, "owner", "ReadOnly")
  const offWs = await createWorkspace(db, "owner", "Disabled")
  const otherWs = await createWorkspace(db, "other", "Foreign")

  await setAgentAccess(db, "owner", ws.id, "publish")
  await setAgentAccess(db, "owner", roWs.id, "read")
  await setAgentAccess(db, "other", otherWs.id, "publish")

  const skill = await saveItem(db, "owner", ws.id, {
    kind: "skill",
    name: "deploy-notes",
    body: "---\nname: deploy-notes\ndescription: Deploy checklist\n---\nSteps here",
  })
  const offSkill = await saveItem(db, "owner", offWs.id, {
    kind: "skill",
    name: "secret-skill",
    body: "---\nname: secret-skill\ndescription: Hidden\n---\nSecret",
  })
  const otherSkill = await saveItem(db, "other", otherWs.id, {
    kind: "skill",
    name: "foreign-skill",
    body: "---\nname: foreign-skill\ndescription: Foreign\n---\nPrivate",
  })
  await saveItem(db, "owner", ws.id, { kind: "connection", name: "GitHub", body: "https://gh.example" })

  const { machineId } = await pairComputer(db, "owner", ws.id, "Laptop")
  await updateMachine(db, "owner", ws.id, machineId, { cua: { preference: "preferred", instructions: "Use work profile" } })
  const machine = await machineFromToken(db, `Bearer ${(await pairComputer(db, "owner", roWs.id, "Desk")).token}`)
  await deviceSync(db, machine, { applied: 0, since: 0 })

  const builtIn: BuiltInSkill = {
    id: "it_builtinsheet",
    name: "design-sheet",
    body: "---\nname: design-sheet\ndescription: Draw a design system\n---\nBuilt-in body",
    files: {},
  }

  function makeRpc(userId: string, admins = "") {
    const handler = defineHandler(agentMcp(db, {
      user: { id: userId, email: `${userId}@example.org`, emailVerified: true },
      scopes: [],
      clientId: "test",
      clientName: "test",
    }, admins, [builtIn]))
    return async (method: string, params: Record<string, unknown> = {}, id: number | null = 1) => {
      const payload = id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }
      const res = await handler.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify(payload),
      }))
      if (id === null) return { status: res.status, result: null, error: null }
      const json: unknown = await res.json()
      const msg = json && typeof json === "object" ? json : {}
      return {
        status: res.status,
        result: "result" in msg ? msg.result : null,
        error: "error" in msg ? msg.error : null,
      }
    }
  }

  const ownerRpc = makeRpc("owner")
  const otherRpc = makeRpc("other")

  // 1. Explicit-id get_skill runs ONLY 1 D1 query (no upfront workspaces scan!)
  tracked.reset()
  const getSkill = await ownerRpc("tools/call", { name: "get_skill", arguments: { id: ws.id, itemId: skill.id } })
  assert.equal(getSkill.status, 200)
  assert.equal(getSkill.error, null)
  assert.equal(tracked.rpcs, 1)
  assert.equal(tracked.statements, 1)
  assert.ok(!tracked.queries.some(q => q.sql.includes("exists (select")))
  assert.match(JSON.stringify(getSkill.result), /Steps here/)

  // Built-in get_skill runs 0 D1 queries!
  tracked.reset()
  const getBuiltIn = await ownerRpc("tools/call", { name: "get_skill", arguments: { itemId: builtIn.id } })
  assert.equal(getBuiltIn.status, 200)
  assert.equal(tracked.rpcs, 0)
  assert.match(JSON.stringify(getBuiltIn.result), /Built-in body/)

  // Explicit-id search_skills, list_connections, list_computers each run ONLY 1 D1 query
  for (const [name, args] of [
    ["search_skills", { id: ws.id, query: "deploy" }],
    ["list_connections", { id: ws.id }],
    ["list_computers", { id: ws.id }],
  ] as const) {
    tracked.reset()
    const res = await ownerRpc("tools/call", { name, arguments: args })
    assert.equal(res.status, 200)
    assert.equal(res.error, null)
    assert.equal(tracked.rpcs, 1, `${name} with explicit id should take 1 D1 trip`)
    assert.equal(tracked.statements, 1, `${name} with explicit id should execute 1 SQL statement`)
  }

  // ping and notifications take 0 D1 queries
  tracked.reset()
  assert.equal((await ownerRpc("ping")).status, 200)
  assert.equal((await ownerRpc("notifications/initialized", {}, null)).status, 202)
  assert.equal(tracked.rpcs, 0)

  // 2. initialize still loads CUA and includes computerUseInstructions
  tracked.reset()
  const init = await ownerRpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  assert.equal(tracked.rpcs, 1)
  assert.ok(tracked.queries[0]?.sql.includes('"machines"'), "initialize must query CUA machines")
  assert.match(JSON.stringify(init.result), /list_computers/)

  // 3. tools/list skips CUA subquery on machines while returning exact tool set
  tracked.reset()
  const listed = await ownerRpc("tools/list")
  assert.equal(tracked.rpcs, 1)
  assert.ok(!tracked.queries[0]?.sql.includes('"machines"'), "tools/list must skip CUA subquery on machines")
  assert.match(JSON.stringify(listed.result), /"create_skill"/)
  assert.doesNotMatch(JSON.stringify(listed.result), /"report_limitation"/)
  assert.doesNotMatch(JSON.stringify(listed.result), /"get_my_limitations"/)

  // 4. Security & bad conditions: off workspace, stranger workspace, read-only workspace, omitted id
  // agent_access = 'off' with explicit id
  const offRead = await ownerRpc("tools/call", { name: "get_skill", arguments: { id: offWs.id, itemId: offSkill.id } })
  assert.match(JSON.stringify(offRead.result), /"isError":true/)
  assert.doesNotMatch(JSON.stringify(offRead.result), /Secret/)
  const offConns = await ownerRpc("tools/call", { name: "list_connections", arguments: { id: offWs.id } })
  assert.match(JSON.stringify(offConns.result), /"\[\]"/)

  // Stranger workspace with explicit id
  const strangerRead = await ownerRpc("tools/call", { name: "get_skill", arguments: { id: otherWs.id, itemId: otherSkill.id } })
  assert.match(JSON.stringify(strangerRead.result), /"isError":true/)
  assert.doesNotMatch(JSON.stringify(strangerRead.result), /Private/)

  // Read-only workspace write attempt (user has another publish workspace, so tool exists but handler rejects with 403)
  const roCreate = await ownerRpc("tools/call", { name: "create_skill", arguments: { id: roWs.id, name: "nope", body: "Nope" } })
  assert.match(JSON.stringify(roCreate.result), /"isError":true/)
  assert.match(JSON.stringify(roCreate.result), /Read and publish/)

  // User with ONLY read-only workspace cannot call publish tools -> Unknown tool JSON-RPC error
  await setAgentAccess(db, "owner", ws.id, "off")
  const roOnlyCreate = await ownerRpc("tools/call", { name: "create_skill", arguments: { id: roWs.id, name: "nope", body: "Nope" } })
  assert.ok(roOnlyCreate.error && typeof roOnlyCreate.error === "object" && "message" in roOnlyCreate.error)
  assert.match(String(roOnlyCreate.error.message), /Unknown tool/)
  const roListed = await ownerRpc("tools/list")
  assert.doesNotMatch(JSON.stringify(roListed.result), /"create_skill"/)

  // Omitted id now resolves single remaining enabled workspace (roWs) lazily
  const implicitComputers = await ownerRpc("tools/call", { name: "list_computers", arguments: {} })
  assert.match(JSON.stringify(implicitComputers.result), /Desk/)

  // Usage-gated tools still enforce usage access on both discovery and call
  await setAgentAccess(db, "owner", ws.id, "publish")
  const noUsage = await ownerRpc("tools/call", { name: "get_my_limitations", arguments: { id: ws.id } })
  assert.ok(noUsage.error && typeof noUsage.error === "object" && "message" in noUsage.error)
  assert.match(String(noUsage.error.message), /Unknown tool/)
  await setAgentUsageAccess(db, "owner", ws.id, true)
  const now = Date.now()
  await saveUsage(db, machineId, { day: new Date(now).toISOString().slice(0, 10), updatedAt: now, rows: [] }, now)
  const withUsage = await ownerRpc("tools/call", { name: "get_usage", arguments: { id: ws.id } })
  assert.equal(withUsage.error, null)
  assert.doesNotMatch(JSON.stringify(withUsage.result), /"isError":true/)
  // Stranger cannot call get_usage on owner's workspace
  const strangerUsage = await otherRpc("tools/call", { name: "get_usage", arguments: { id: ws.id } })
  assert.match(JSON.stringify(strangerUsage.result), /"isError":true/)
})

test("verifiedUser with checkOwnership cuts 1 serial D1 trip in organizations & skills while keeping strict 404/403", async () => {
  const tracked = trackedD1()
  const db = tracked.d1
  const auth = testAuth(tracked.baseDb)
  const keys = testKeys(tracked.baseDb)

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "other", name: "Other", email: "other@example.org", emailVerified: true },
    { id: "pending", name: "Pending", email: "pending@example.org", emailVerified: false },
  ])
  const ownerWs = await createWorkspace(db, "owner", "Personal")
  const pendingWs = await createWorkspace(db, "pending", "Pending")
  const otherWs = await createWorkspace(db, "other", "Other")
  const ownerVerified = { email: "owner@example.org", emailVerified: true, checkOwnership: true }
  const otherVerified = { email: "other@example.org", emailVerified: true, checkOwnership: true }
  const pendingVerified = { email: "pending@example.org", emailVerified: false, checkOwnership: true }

  const ownerAuth = auth.as("owner")
  const otherAuth = auth.as("other")
  const pendingAuth = auth.as("pending")

  await organizationRequest(db, ownerAuth, "owner", ownerWs.id, { action: "create", slug: "acme" }, ownerVerified)

  // 1. organizationRequest list: 1 D1 RPC with verifiedUser+checkOwnership vs 2 without
  tracked.reset()
  const orgListFast = await organizationRequest(db, ownerAuth, "owner", ownerWs.id, { action: "list" }, ownerVerified)
  const orgListFastRpcs = tracked.rpcs
  assert.equal(orgListFastRpcs, 1, "organizationRequest(list) with verifiedUser should take 1 D1 batch RPC")
  assert.ok(!tracked.queries.some(q => q.sql.includes('left join "user"')))

  tracked.reset()
  const orgListOld = await organizationRequest(db, ownerAuth, "owner", ownerWs.id, { action: "list" })
  assert.equal(tracked.rpcs, 2)
  assert.deepEqual(orgListFast, orgListOld)

  // organizationRequest members: 2 D1 RPCs with verifiedUser+checkOwnership vs 3 without
  tracked.reset()
  const membersFast = await organizationRequest(db, ownerAuth, "owner", ownerWs.id, { action: "members", slug: "acme" }, ownerVerified)
  assert.equal(tracked.rpcs, 2)
  tracked.reset()
  const membersOld = await organizationRequest(db, ownerAuth, "owner", ownerWs.id, { action: "members", slug: "acme" })
  assert.equal(tracked.rpcs, 3)
  assert.deepEqual(membersFast, membersOld)

  // Bad conditions for organizationRequest with checkOwnership: stranger 404, missing 404, unverified owner 403, unverified stranger 404
  await assert.rejects(organizationRequest(db, otherAuth, "other", ownerWs.id, { action: "list" }, otherVerified), { status: 404 })
  await assert.rejects(organizationRequest(db, otherAuth, "other", ownerWs.id, { action: "members", slug: "acme" }, otherVerified), { status: 404 })
  await assert.rejects(organizationRequest(db, otherAuth, "other", "ws_missing", { action: "list" }, otherVerified), { status: 404 })
  await assert.rejects(organizationRequest(db, pendingAuth, "pending", pendingWs.id, { action: "list" }, pendingVerified), { status: 403 })
  await assert.rejects(organizationRequest(db, pendingAuth, "pending", ownerWs.id, { action: "list" }, pendingVerified), { status: 404 })

  // 2. skillRequest / skillLibrary / skillTokenRequest
  const folder = {
    name: "review-flow",
    body: "---\nname: review-flow\ndescription: Review code\n---\nSteps",
    files: { "refs/a.md": "Ref A" },
  }
  const pub = await skillRequest(db, "owner", ownerWs.id, { action: "publish", ...folder }, ownerVerified)
  assert.ok("itemId" in pub && typeof pub.itemId === "string")
  const itemId = pub.itemId

  // skillRequest(list): 1 D1 batch RPC with verifiedUser+checkOwnership vs 2 without
  tracked.reset()
  const skillListFast = await skillRequest(db, "owner", ownerWs.id, { action: "list" }, ownerVerified)
  assert.equal(tracked.rpcs, 1, "skillRequest(list) with verifiedUser should take 1 D1 batch RPC")
  assert.ok(!tracked.queries.some(q => q.sql.includes('left join "user"')))

  tracked.reset()
  const skillListOld = await skillRequest(db, "owner", ownerWs.id, { action: "list" })
  assert.equal(tracked.rpcs, 2)
  assert.deepEqual(skillListFast, skillListOld)

  // skillLibrary.show(): 2 D1 RPCs with verifiedUser+checkOwnership vs 3 without
  tracked.reset()
  const showFast = await (await skillLibrary(db, "owner", ownerWs.id, ownerVerified)).show(itemId, undefined, true)
  assert.equal(tracked.rpcs, 2)
  tracked.reset()
  const showOld = await (await skillLibrary(db, "owner", ownerWs.id)).show(itemId, undefined, true)
  assert.equal(tracked.rpcs, 3)
  assert.deepEqual(showFast, showOld)

  // skillTokenRequest revoke-token: 1 D1 batch RPC and stranger gets 404 without deleting owner's token
  const tok = await skillTokenRequest(db, keys, "owner", ownerWs.id, { action: "token", itemId }, ownerVerified)
  assert.ok("id" in tok && typeof tok.id === "string")
  await assert.rejects(
    skillTokenRequest(db, keys, "other", ownerWs.id, { action: "revoke-token", tokenId: tok.id }, otherVerified),
    { status: 404 },
  )
  assert.equal((await (await skillLibrary(db, "owner", ownerWs.id, ownerVerified)).list()).tokens.length, 1)
  tracked.reset()
  await skillTokenRequest(db, keys, "owner", ownerWs.id, { action: "revoke-token", tokenId: tok.id }, ownerVerified)
  assert.equal(tracked.rpcs, 1)
  assert.equal((await (await skillLibrary(db, "owner", ownerWs.id, ownerVerified)).list()).tokens.length, 0)

  // Stranger gets 404 on every skill action with checkOwnership
  await assert.rejects(skillRequest(db, "other", ownerWs.id, { action: "list" }, otherVerified), { status: 404 })
  await assert.rejects((await skillLibrary(db, "other", ownerWs.id, otherVerified)).show(itemId, undefined, true), { status: 404 })
  await assert.rejects(skillRequest(db, "other", ownerWs.id, { action: "publish", ...folder, name: "hijack" }, otherVerified), { status: 404 })
  await assert.rejects(skillRequest(db, "pending", ownerWs.id, { action: "accept", invitationId: "gr_none", version: 1 }, pendingVerified), { status: 404 })
  await assert.rejects(skillRequest(db, "pending", pendingWs.id, { action: "accept", invitationId: "gr_none", version: 1 }, pendingVerified), { status: 403 })

  // Read-only shared skill still returns 403 on write actions with checkOwnership
  await skillRequest(db, "owner", ownerWs.id, { action: "share", itemId, email: "other@example.org", role: "read" }, ownerVerified)
  const otherList = await (await skillLibrary(db, "other", otherWs.id, otherVerified)).list()
  const inv = otherList.invitations[0]!
  const accepted = await skillRequest(db, "other", otherWs.id, { action: "accept", invitationId: inv.id, version: 1 }, otherVerified)
  assert.ok("itemId" in accepted && typeof accepted.itemId === "string")
  await assert.rejects(
    skillRequest(db, "other", otherWs.id, { action: "propose", itemId: accepted.itemId, version: 1, ...folder }, otherVerified),
    { status: 403 },
  )
})

test("streaming skillsInArchive and skill-sources match buffered output and abort oversized streams mid-flight", async t => {
  const skillMd = (name: string, text = "Body") => `---\nname: ${name}\ndescription: Use for ${name}\n---\n\n${text}\n`
  const entries: { name: string; data: string }[] = []
  for (let i = 0; i < 60; i++) {
    entries.push({ name: `repo-sha/src/file-${i}.ts`, data: `export const v${i} = "${"x".repeat(400)}"\n` })
  }
  entries.push(
    { name: "repo-sha/skills/alpha/SKILL.md", data: skillMd("alpha", "Alpha body") },
    { name: "repo-sha/skills/beta/SKILL.md", data: skillMd("beta", "Beta body") },
    { name: "repo-sha/.agents/skills/alpha/SKILL.md", data: skillMd("alpha", "Duplicate copy") },
    { name: "repo-sha/node_modules/pkg/skills/gamma/SKILL.md", data: skillMd("gamma") },
  )
  const tarBytes = createTar(entries)
  const gzBytes = gzipSync(tarBytes)

  // 1. Streaming (including 1-byte first chunks!) matches buffered Uint8Array bit-for-bit
  const streamFromBytes = (bytes: Uint8Array, chunkSize: number) => {
    let at = 0
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.byteLength) {
          controller.close()
          return
        }
        const next = Math.min(at + chunkSize, bytes.byteLength)
        controller.enqueue(bytes.subarray(at, next))
        at = next
      },
    })
  }

  const opts = { base: "", stripTop: true, source: (dir: string) => `github:o/r/${dir}` }
  const buffered = await skillsInArchive(gzBytes, opts)
  const streamed64k = await skillsInArchive(limitStream(streamFromBytes(gzBytes, 64 * 1024), LIMITS.download, "archive"), opts)
  const streamed1b = await skillsInArchive(limitStream(streamFromBytes(gzBytes, 1), LIMITS.download, "archive"), opts)
  const streamedRaw = await skillsInArchive(limitStream(streamFromBytes(tarBytes, 7), LIMITS.download, "archive"), opts)
  assert.deepEqual(streamed64k, buffered)
  assert.deepEqual(streamed1b, buffered)
  assert.deepEqual(streamedRaw, buffered)

  // 2. Oversized valid gzip stream rejects with 413 mid-stream without pulling the whole download
  const limit = 256 * 1024
  const chunkSize = 64 * 1024
  const bigRandomTar = createTar([{ name: "repo-sha/assets/blob.bin", data: randomBytes(512 * 1024) }])
  const bigGzip = gzipSync(bigRandomTar, { level: 1 })
  assert.ok(bigGzip.byteLength > limit + 128 * 1024, `expected >384 KB compressed gzip, got ${bigGzip.byteLength}`)
  let chunksPulled = 0
  let cancelled = false
  let bigAt = 0
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (bigAt >= bigGzip.byteLength) {
        controller.close()
        return
      }
      chunksPulled++
      const next = Math.min(bigAt + chunkSize, bigGzip.byteLength)
      controller.enqueue(bigGzip.subarray(bigAt, next))
      bigAt = next
    },
    cancel() {
      cancelled = true
    },
  })
  await assert.rejects(
    skillsInArchive(limitStream(hugeStream, limit, "huge"), opts),
    (err: unknown) => err instanceof ImportError && err.status === 413,
  )
  assert.ok(chunksPulled <= 6, `expected early abort near ${Math.ceil(limit / chunkSize) + 1} chunks, pulled ${chunksPulled}`)
  assert.equal(cancelled, true, "underlying response stream must be cancelled on 413")

  // 3. Empty, null, 1-byte, corrupt gzip, and truncated tar streams
  assert.deepEqual(await skillsInArchive(null, opts), [])
  assert.deepEqual(await skillsInArchive(limitStream(null, LIMITS.download, "empty"), opts), [])
  assert.deepEqual(await skillsInArchive(limitStream(streamFromBytes(new Uint8Array(0), 1), LIMITS.download, "empty"), opts), [])
  await assert.rejects(
    untar(limitStream(streamFromBytes(new Uint8Array([0x41]), 1), LIMITS.download, "tiny"), () => true),
    (err: unknown) => err instanceof ImportError && err.status === 422,
  )
  await assert.rejects(
    untar(limitStream(streamFromBytes(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]), 2), LIMITS.download, "corrupt"), () => true),
    (err: unknown) => err instanceof ImportError && err.status === 422,
  )
  await assert.rejects(
    untar(limitStream(streamFromBytes(tarBytes.subarray(0, 700), 64), LIMITS.download, "trunc"), () => true),
    (err: unknown) => err instanceof ImportError && err.status === 422,
  )

  // 4. importNpm and importGithub stream Response.body and reject > LIMITS.download with 413 mid-stream
  let npmPulled = 0
  let npmCancelled = false
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    const href = String(url)
    if (href === "https://registry.npmjs.org/bigpkg/latest") {
      return Response.json({ dist: { tarball: "https://registry.npmjs.org/bigpkg/-/bigpkg-1.0.0.tgz" } })
    }
    if (href === "https://registry.npmjs.org/bigpkg/-/bigpkg-1.0.0.tgz") {
      // Stream a valid gzipped tar holding a 20 MB non-skill blob until cancelled at LIMITS.download (16 MB).
      const header = new Uint8Array(512)
      const te = new TextEncoder()
      te.encodeInto("bigpkg/assets/huge.bin", header.subarray(0, 100))
      te.encodeInto("0000644\0", header.subarray(100, 108))
      te.encodeInto("0001750\0", header.subarray(108, 116))
      te.encodeInto("0001750\0", header.subarray(116, 124))
      te.encodeInto(`${(20 * 1024 * 1024).toString(8).padStart(11, "0")}\0`, header.subarray(124, 136))
      te.encodeInto("14500000000\0", header.subarray(136, 148))
      header.fill(0x20, 148, 156)
      header[156] = 0x30
      te.encodeInto("ustar\0", header.subarray(257, 263))
      te.encodeInto("00", header.subarray(263, 265))
      let sum = 0
      for (let i = 0; i < 512; i++) sum += header[i]!
      te.encodeInto(`${sum.toString(8).padStart(6, "0")}\0 `, header.subarray(148, 156))

      const gzip = createGzip({ level: 0 })
      const block = randomBytes(512 * 1024)
      let wroteHeader = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          gzip.on("data", (chunk: Buffer) => {
            npmPulled += chunk.byteLength
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          })
          gzip.on("end", () => controller.close())
        },
        pull() {
          if (!wroteHeader) {
            wroteHeader = true
            gzip.write(header)
          }
          gzip.write(block)
        },
        cancel() {
          npmCancelled = true
          gzip.destroy()
        },
      })
      return new Response(stream)
    }
    if (href === "https://codeload.github.com/o/repo/tar.gz/HEAD") {
      return new Response(streamFromBytes(gzBytes, 4096))
    }
    return new Response("not found", { status: 404 })
  })

  const npmSrc = parseSource("npm:bigpkg")
  if (npmSrc.kind !== "npm") throw new Error("expected npm source")
  await assert.rejects(importNpm(npmSrc), (err: unknown) => err instanceof ImportError && err.status === 413)
  assert.ok(npmPulled < LIMITS.download + 4 * 1024 * 1024, `expected npm download to abort near 16 MB, pulled ${npmPulled} bytes`)
  assert.equal(npmCancelled, true, "importNpm must cancel underlying response stream on 413")

  const ghSrc = parseSource("github:o/repo")
  if (ghSrc.kind !== "github") throw new Error("expected github source")
  const ghSkills = await importGithub(ghSrc)
  assert.deepEqual(ghSkills.map(s => s.name), ["alpha", "beta"])
})
