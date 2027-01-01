import assert from "node:assert/strict"
import type { SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { drizzle } from "drizzle-orm/node-sqlite"
import { eq } from "drizzle-orm"
import * as v from "valibot"
import { user } from "../server/databases/default/auth.ts"
import { webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { history } from "../server/databases/default/history.ts"
import { createWorkspace } from "../server/utils/everyplace.ts"
import { historyPage, HistoryQuery, recordHistory, workspaceHistoryResponse } from "../server/utils/history.ts"
import { installOrganizationSkill } from "../server/utils/organization-install.ts"
import { organizationRequest } from "../server/utils/organizations.ts"
import { serveCatalog } from "../server/utils/skill-catalog.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { claimDeliveries, createWebhook, receiveWebhook, WebhookBody } from "../server/utils/webhooks.ts"
import { testAuth, testD1 } from "./helpers.ts"

/** Production's D1 driver with its trips, the bytes it returned and the bytes it was sent. `before` runs ahead of each trip. */
async function setup() {
  const seen = { trips: 0, read: 0, sent: 0, statements: [] as string[], before: undefined as ((trip: number) => unknown) | undefined }
  const { db, sqlite } = testD1(async () => {
    seen.trips++
    await seen.before?.(seen.trips)
  })
  const prepare = sqlite.prepare.bind(sqlite)
  sqlite.prepare = (query: string) => {
    const statement = prepare(query)
    const all = statement.all.bind(statement) as (...params: SQLInputValue[]) => Record<string, unknown>[]
    statement.all = ((...params: SQLInputValue[]) => {
      const rows = all(...params)
      seen.statements.push(query)
      seen.read += JSON.stringify(rows).length
      seen.sent += params.reduce<number>((sum, value) => sum + String(value).length, 0)
      return rows
    }) as typeof statement.all
    return statement
  }
  const track = async <T>(run: () => T, before = (_trip: number): unknown => undefined) => {
    Object.assign(seen, { trips: 0, read: 0, sent: 0, statements: [], before })
    try {
      return { result: await run(), ...seen, statements: [...seen.statements] }
    } finally {
      seen.before = undefined
    }
  }
  const account = async (id: string) => {
    const email = `${id}@example.test`
    await db.insert(user).values({ id, name: id, email, emailVerified: true })
    const { id: workspace } = await createWorkspace(db, id, "Work")
    return { id, workspace, library: await skillLibrary(db, id, workspace, { email, emailVerified: true }) }
  }
  return { db, sqlite, track, account, prepare }
}

const folder = (name = "review", extra = "") => ({
  name, body: `---\nname: ${name}\ndescription: Check a page\n---\n${extra}`, files: { "refs/a.md": "one" } as Record<string, string>,
})
const heavy = "x".repeat(200_000)

// --- Webhook claims -----------------------------------------------------------------------------

const runners = { t3: true, claude: true, codex: true }
const secret = "s".repeat(32)

async function hooks() {
  const env = await setup()
  const owner = await env.account("owner")
  env.sqlite.prepare("INSERT INTO machines(id,workspace_id,name,token_hash,last_seen,created_at) VALUES ('mc_1',?,'pc','x',1,1)").run(owner.workspace)
  const create = async (name: string, extra: Partial<v.InferInput<typeof WebhookBody>> = {}) => {
    const { url } = await createWebhook(env.db, "owner", v.parse(WebhookBody, {
      id: owner.workspace, name, prompt: name + "p".repeat(60_000), provider: "claudeAgent", model: "claude-sonnet-5-5", project: "app", ...extra,
    }))
    const [id, token] = url.split("/").slice(-2) as [string, string]
    await env.db.update(webhooks).set({ machineId: "mc_1" }).where(eq(webhooks.id, id))
    return { id, token }
  }
  const now = Date.now()
  const queue = (id: string, webhookId: string, age: number, payload: string | null) => env.db.insert(webhookDeliveries)
    .values({ id, webhookId, at: now - age, outcome: "accepted", state: "queued", replayKey: id, payload })
  const claim = (limit?: number) => claimDeliveries(env.db, { id: "mc_1", workspaceId: owner.workspace, skillsOnly: false }, runners, now, limit)
  return { ...env, create, queue, claim, now }
}

test("a claim reads the prompt and payload of the deliveries it won only, however many wait", async () => {
  const { sqlite, track, create, queue, claim } = await hooks()
  const plain = await create("plain")
  const signed = await create("signed", { signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret } })
  const payload = (number: number) => JSON.stringify({ repository: { full_name: "Team/App" }, pull_request: { number }, text: "y".repeat(60_000) })
  for (let i = 0; i < 20; i++) await queue("wd_" + String(i).padStart(2, "0"), i % 2 ? signed.id : plain.id, 60_000 - i, payload(i))

  const first = await track(() => claim(2))
  assert.deepEqual(first.result.deliveries.map(d => d.id), ["wd_00", "wd_01"])
  assert.equal(first.trips, 3)
  assert.ok(first.read < 260_000, `read ${first.read} bytes for two deliveries of 120 KB`)
  const [a, b] = first.result.deliveries
  assert.equal(a!.prompt, "plain" + "p".repeat(60_000))
  assert.equal(a!.payload, payload(0))
  assert.equal("pullRequest" in a!.webhook, false)
  assert.equal(b!.prompt, "signed" + "p".repeat(60_000))
  assert.equal(b!.payload, payload(1))
  assert.equal(b!.webhook.pullRequest, "team/app#1")

  const ids = [...first.result.deliveries]
  for (let i = 0; i < 9; i++) ids.push(...(await claim(2)).deliveries)
  assert.equal(new Set(ids.map(d => d.id)).size, 20)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE state = 'queued'").get()!.n, 0)
  assert.deepEqual((await claim(2)).deliveries, [])
})

test("a delivery with no stored payload, such as a task's run, still carries its prompt", async () => {
  const { create, queue, claim } = await hooks()
  const { id } = await create("empty")
  await queue("wd_empty", id, 1000, null)
  const [delivery] = (await claim()).deliveries
  assert.equal(delivery!.payload, "")
  assert.equal(delivery!.prompt, "empty" + "p".repeat(60_000))
})

test("a webhook edited while a computer claims never mixes the new prompt with the old settings", async () => {
  const { sqlite, track, create, queue, claim } = await hooks()
  const edited = await create("edited")
  const other = await create("other")
  await queue("wd_edited", edited.id, 2000, "{}")
  await queue("wd_other", other.id, 1000, "{}")
  const { result } = await track(claim, trip => {
    if (trip === 3) sqlite.prepare("UPDATE webhooks SET prompt = 'New prompt', project = 'site' WHERE id = ?").run(edited.id)
  })
  assert.deepEqual(result.deliveries.map(d => d.id), ["wd_other"])
  const [next] = (await claim()).deliveries
  assert.deepEqual([next!.id, next!.prompt, next!.project], ["wd_edited", "New prompt", "site"])
})

test("an incoming request does not read the webhook's prompt", async () => {
  const { db, track, create } = await hooks()
  const hook = await create("incoming", { signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secret }, fields: { title: "body.title" } })
  const send = (headers: Record<string, string>) => track(() => receiveWebhook(db, hook,
    new Request("https://example.test/hook", { method: "POST", body: JSON.stringify({ title: "Fix it" }), headers })))
  const refused = await send({ "x-hub-signature-256": "sha256=" + "00".repeat(32) })
  assert.equal(refused.result.outcome, "rejected_signature")
  assert.ok(refused.read < 1000, `read ${refused.read} bytes`)

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signature = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(JSON.stringify({ title: "Fix it" })))).toString("hex")
  const accepted = await send({ "x-hub-signature-256": "sha256=" + signature })
  assert.equal(accepted.result.outcome, "accepted")
  assert.ok(accepted.read < 1000, `read ${accepted.read} bytes`)
  assert.equal((await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, accepted.result.id)))[0]!.payload, '{"title":"Fix it"}')
})

// --- Shared skills ------------------------------------------------------------------------------

async function organization() {
  const env = await setup()
  const owner = await env.account("owner")
  const auth = testAuth(env.db).as("owner")
  const run = (input: Parameters<typeof organizationRequest>[4]) => organizationRequest(env.db, auth, "owner", owner.workspace, input)
  await run({ action: "create", slug: "acme" })
  const { itemId } = await run({ action: "skills", slug: "acme", input: { action: "publish", ...folder("review", heavy) } }) as { itemId: string }
  await run({ action: "skills", slug: "acme", input: { action: "publish", itemId, version: 1, ...folder("review", "two" + heavy) } })
  const self = env.sqlite.prepare("SELECT id, organization_id AS orgId FROM member").get() as { id: string; orgId: string }
  const install = (input: { name?: string; version?: number } = {}) =>
    installOrganizationSkill(env.db, owner.workspace, self, { action: "install", slug: "acme", name: "review", ...input })
  const count = (table: string) => env.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n
  return { ...env, owner, run, install, self, itemId, count }
}

test("an organization install copies the release inside the database in one trip", async () => {
  const { sqlite, track, install, itemId, self, owner, count } = await organization()
  const { result, trips, read, sent } = await track(() => install())
  assert.equal(trips, 1)
  assert.ok(read < 1000 && sent < 1000, `read ${read}, sent ${sent} bytes`)
  assert.equal(result.version, 2)
  const row = sqlite.prepare(`SELECT i.*, g.member_id, g.item_id AS original, g.email, g.role FROM items i
    JOIN skill_grants g ON g.id = i.grant_id WHERE i.id = ?`).get(result.itemId)!
  const release = sqlite.prepare("SELECT name, version, body, files, digest FROM skill_releases WHERE item_id = ? AND version = 2").get(itemId)!
  for (const column of ["name", "version", "body", "files", "digest"]) assert.equal(row[column], release[column], column)
  assert.deepEqual([row.workspace_id, row.kind, row.opt_in, row.source, row.following, row.publisher, row.authorship],
    [owner.workspace, "skill", 1, "org:acme", 0, null, null])
  assert.deepEqual([row.member_id, row.original, row.email, row.role], [self.id, itemId, owner.workspace, "propose"])

  // The same install again answers the same and adds nothing. Another version is refused.
  const again = await track(() => install())
  assert.deepEqual(again.result, result)
  assert.equal(again.trips, 1)
  await assert.rejects(install({ version: 1 }), { status: 409, message: "Already installed. Use skills update or choose a version in Versions." })
  assert.equal(count("skill_grants"), 1)
})

test("an organization install that fails leaves neither a grant nor a copy", async () => {
  const { sqlite, run, install, owner, count } = await organization()
  const items = count("items")
  await assert.rejects(install({ name: "missing" }), { status: 404, message: "Skill unavailable." })
  await assert.rejects(install({ version: 9 }), { status: 404, message: "Skill or release unavailable." })
  assert.deepEqual([count("skill_grants"), count("items")], [0, items])

  const { itemId } = await owner.library.run({ action: "publish", ...folder() })
  await assert.rejects(run({ action: "install", slug: "acme", name: "review" }), { status: 409 })
  assert.deepEqual([count("skill_grants"), count("items")], [0, Number(items) + 1])

  // Once the name is free, the install works.
  sqlite.prepare("DELETE FROM items WHERE id = ?").run(itemId)
  assert.equal((await install({ version: 1 })).version, 1)
})

test("a local SQLite name conflict rolls back the organization grant", async () => {
  const { sqlite, owner, count, prepare } = await organization()
  sqlite.prepare = prepare
  const db = drizzle({ client: sqlite })
  const auth = testAuth(db).as("owner")
  await owner.library.run({ action: "publish", ...folder() })
  const items = count("items")
  await assert.rejects(organizationRequest(db, auth, "owner", owner.workspace, {
    action: "install", slug: "acme", name: "review",
  }), { status: 409 })
  assert.deepEqual([count("skill_grants"), count("items")], [0, items])
})

test("an organization install reports a recipient that belongs to another membership", async () => {
  const { sqlite, install, itemId, owner, count } = await organization()
  sqlite.prepare("INSERT INTO skill_grants(id,item_id,email,role) VALUES ('gr_other',?,?,'read')").run(itemId, owner.workspace)
  await assert.rejects(install(), { status: 404, message: "Membership unavailable." })
  assert.equal(count("skill_grants"), 1)
})

test("a shared skill changes version without its contents leaving the database, and only a change is recorded", async () => {
  const { db, sqlite, track, account } = await setup()
  const owner = await account("owner")
  const guest = await account("guest")
  const { itemId } = await owner.library.run({ action: "publish", ...folder("review", heavy) })
  await owner.library.run({ action: "share", itemId, email: "guest@example.test", role: "read" })
  const { id: invitationId } = (await guest.library.list()).invitations[0]!
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId, version: 1 })
  await owner.library.run({ action: "publish", itemId, version: 1, ...folder("review", "two" + heavy), files: {} })
  const actions = async () => (await historyPage(db, guest.workspace, v.parse(HistoryQuery, { type: "skill.action" }))).entries.map(entry => entry.text)
  const copy = () => sqlite.prepare("SELECT name, version, body, files, digest FROM items WHERE id = ?").get(local)
  const release = (version: number) => sqlite.prepare("SELECT name, version, body, files, digest FROM skill_releases WHERE item_id = ? AND version = ?").get(itemId, version)
  const update = (version: number, following: boolean) => guest.library.run({ action: "update", itemId: local, version, following }, true)

  assert.deepEqual(copy(), release(1))
  const { trips, read, sent } = await track(() => update(2, true))
  assert.equal(trips, 2)
  assert.ok(read < 1500 && sent < 1500, `read ${read}, sent ${sent} bytes`)
  assert.deepEqual(copy(), release(2))
  assert.equal(sqlite.prepare("SELECT following FROM items WHERE id = ?").get(local)!.following, 1)
  const recorded = await actions()
  assert.deepEqual(recorded, ["Update v2"])

  await assert.rejects(update(9, false), { status: 404 })
  await assert.rejects(update(1, true), { status: 409 })
  assert.deepEqual(copy(), release(2))
  assert.deepEqual(await actions(), recorded)

  await update(1, false)
  assert.deepEqual(copy(), release(1))
  assert.equal((await actions()).length, 2)

  // The owner publishes between the read and the write, so the version to follow is no longer the latest.
  await assert.rejects(track(() => update(2, true), trip => {
    if (trip === 2) sqlite.prepare("UPDATE items SET version = 3 WHERE id = ?").run(itemId)
  }), { status: 409 })
  assert.deepEqual(copy(), release(1))
  assert.equal((await actions()).length, 2)
})

// --- Public catalog -----------------------------------------------------------------------------

test("an unchanged catalog is confirmed from its digests, and a changed or legacy one is read in full", async () => {
  const { db, sqlite, track, account } = await setup()
  const { library } = await account("owner")
  const url = "https://example.test/.well-known/agent-skills/index.json"
  const read = (etag?: string) => track(async () => (await serveCatalog(db, new Request(url, etag ? { headers: { "if-none-match": etag } } : {})))!)
  const empty = (await read()).result.headers.get("etag")!
  assert.equal((await read(empty)).result.status, 304)
  for (const name of ["zeta", "alpha"]) {
    const { itemId } = await library.run({ action: "publish", ...folder(name) })
    await library.run({ action: "visibility", itemId, version: 1, public: true })
  }

  const full = await read()
  const etag = full.result.headers.get("etag")!
  const same = await read(etag)
  assert.equal(same.result.status, 304)
  assert.equal(same.result.headers.get("etag"), etag)
  assert.equal(same.trips, 1)
  assert.ok(same.read < full.read / 2, `read ${same.read} of ${full.read} bytes`)
  assert.equal((await read(`"other", W/${etag}`)).result.status, 304)
  assert.equal((await read("*")).result.status, 304)

  const changed = await read(empty)
  assert.equal(changed.result.status, 200)
  assert.equal(changed.result.headers.get("etag"), etag)
  assert.equal(await changed.result.text(), await full.result.text())

  // A row from before discovery was stored: its digest comes from the release, so the entity tag stays the same.
  for (const legacy of ["NULL", "json_set(discovery, '$.version', 7)"]) {
    sqlite.exec(`UPDATE public_skills SET discovery = ${legacy} WHERE name = 'alpha'`)
    const fallback = await read(etag)
    assert.equal(fallback.result.status, 304)
    assert.equal(fallback.trips, 2)
    assert.equal((await read(empty)).result.status, 200)
  }
})

// --- History ------------------------------------------------------------------------------------

test("a changed history page is read by the IDs just found, and again if one of them merged meanwhile", async () => {
  const { db, sqlite, track, account } = await setup()
  const { workspace } = await account("owner")
  const at = Date.now() - 1_000_000
  for (let i = 0; i < 12; i++) await recordHistory(db, {
    workspaceId: workspace, type: "item.created", data: { kind: "skill", version: 1 }, subject: `item:${i}`, label: i % 2 ? `rare ${i}` : `other ${i}`, at: at + i,
  }, "owner")
  const read = (query: Record<string, string>, before?: (trip: number) => unknown, etag = 'W/"old"') =>
    track(() => workspaceHistoryResponse(db, "owner", workspace, v.parse(HistoryQuery, query), [], etag), before)
  const body = async (query: Record<string, string>) => {
    const response = await workspaceHistoryResponse(db, "owner", workspace, v.parse(HistoryQuery, query))
    assert.equal(response.status, 200)
    return response
  }
  const searches = (statements: string[]) => statements.filter(statement => statement.includes("instr(lower(")).length

  for (const query of [{ q: "rare" }, { q: "rare", limit: "4" }, { limit: "5" }, { area: "config", limit: "3" }, { area: "config", q: "rare" }] as Record<string, string>[]) {
    const { result, trips, statements } = await read(query)
    assert.deepEqual(result, await body(query))
    assert.equal(trips, 2)
    assert.ok(statements.at(-1)!.includes("json_each"))
    assert.ok(searches(statements) <= 1, "the search runs once")
    assert.equal((await read(query, undefined, result.etag)).result.status, 304)
  }

  const none = await read({ q: "nothing" })
  assert.deepEqual(none.result, await body({ q: "nothing" }))
  assert.equal(none.trips, 1)

  // A merge replaces an event's ID, so one of the IDs is gone when the page is read.
  const [newest] = await db.select({ id: history.id }).from(history).where(eq(history.label, "rare 11"))
  const merged = newest!.id.slice(0, -1) + (newest!.id.endsWith("Z") ? "Y" : "Z")
  const { result, trips } = await read({ q: "rare" }, trip => {
    if (trip === 2) sqlite.prepare("UPDATE history SET id = ?, label = 'rare merged' WHERE id = ?").run(merged, newest!.id)
  })
  assert.ok(trips > 2)
  assert.deepEqual(result, await body({ q: "rare" }))
  assert.ok(result.status === 200 && result.body.entries.length === 6 && result.body.entries.some(entry => entry.id === merged))
  await assert.rejects(workspaceHistoryResponse(db, "stranger", workspace, v.parse(HistoryQuery, {}), [], 'W/"old"'), { status: 404 })
})
