import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { sql } from "drizzle-orm"
import { generateKeyPair } from "jose"
import { session, user } from "../server/databases/default/auth.ts"
import { services } from "../server/databases/default/everyplace.ts"
import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { seededDb, testDb } from "./helpers.ts"
import { goOnline } from "./online-services.ts"
import { servicePeople } from "./service-people.ts"

// Loaded after the imports above, which decide where Connections looks for a service.
const { createDatabaseConnectionStore } = await import("@vite-hub/connections/server")
const { serviceConnections } = await import("../server/utils/service-connections.ts")

const key = () => randomBytes(32).toString("base64")
const status = (expected: number) => (error: { status: number }) => error.status === expected

/** Everything that the database keeps for a person and their services. */
const kept = (sqlite: Awaited<ReturnType<typeof servicePeople>>["sqlite"]) =>
  (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'vitehub%' OR name = 'services')").all() as { name: string }[])
    .flatMap(({ name }) => sqlite.prepare(`SELECT * FROM "${name}"`).all().map(row => ({ table: name, row })))

/** Ana connected `notes.example` and lets her assistant read with one of its tools. */
async function connected() {
  const notes = goOnline("notes.example"), people = await servicePeople()
  const ana = people.vault(people.browser("ana")), chat = people.vault(await people.assistant("ana"))
  const connect = async (host: string) => {
    const page = new URL(await ana.signIn(`https://${host}/mcp`)), id = new URL(page.searchParams.get("redirect_uri")!).pathname.split("/")[3]!
    assert.deepEqual(await ana.finishSignIn(id, { state: page.searchParams.get("state")!, code: "code" }), { connected: true })
    const { tools } = await ana.service(id)
    await ana.allow(id, tools.filter(tool => tool.reads), true)
    return id
  }
  return { ...people, notes, ana, chat, connect, id: await connect("notes.example") }
}

test("a person is signed in only to the services they signed in to", async () => {
  const db = testDb(), keys = key()
  const store = createDatabaseConnectionStore({ db, encryptionKeys: [Buffer.from(keys, "base64")], owner: "ana" })
  await db.run(sql`INSERT INTO user(id, name, email) VALUES ('ana', 'Ana', 'ana@example.org')`)
  await db.insert(services).values(["sv_1", "sv_2"].map(id => ({ id, userId: "ana", name: "Notes", url: "https://notes.example/mcp", createdAt: 1 })))
  const state = { scopes: [], updatedAt: new Date().toISOString() }
  await store.state.put({ ...state, name: "sv_1", status: "connected" })
  await store.state.put({ ...state, name: "sv_2", status: "revoked" })
  const connected = async (keys: string, person: string) =>
    Object.entries(await serviceConnections(db, keys, person).accounts(["sv_1", "sv_2", "sv_3"])).filter(([, { connected }]) => connected).map(([id]) => id)
  assert.deepEqual(await connected(keys, "ana"), ["sv_1"])
  assert.deepEqual(await connected(keys, "ben"), [])
  assert.deepEqual(await connected(`${key()}, ${keys}`, "ana"), ["sv_1"], "a new key can go before the old one")
})

test("nothing opens without a whole key and a person", () => {
  const db = testDb()
  for (const keys of ["", " , ", "short", `${key()},short`]) assert.throws(() => serviceConnections(db, keys, "ana"), /EVERYPLACE_SERVICES_KEYS/)
  for (const person of ["", " ", undefined as never]) assert.throws(() => serviceConnections(db, key(), person))
})

test("the vault opens only for a session or a token that Everyplace gave", async () => {
  const { db, vault, browser, assistant, id, chat } = await connected()
  const { privateKey } = await generateKeyPair("EdDSA")
  for (const caller of [{ session: "ana" }, { session: "session-ana" }, { token: "ana" }, await assistant("ana", undefined, undefined, privateKey), await assistant("ana", undefined, "https://everyplace.test/other")])
    await assert.rejects(vault(caller).services(), status(401))
  assert.equal((await chat.services())[0]!.id, id)
  await assert.rejects(vault(browser("ben")).service(id), status(404))
  await db.update(session).set({ expiresAt: new Date(0) })
  await assert.rejects(vault(browser("ana")).services(), status(401), "a session that ended")
})

test("an assistant does what the person lets it do now, and never decides", async () => {
  const { vault, assistant, id, chat, ana } = await connected()
  const asked = await chat.ask(id, "add_note", { title: "Milk" })
  assert.ok("approval" in asked)
  for (const decide of [() => chat.decide(asked.approval, true), () => chat.allow(id, [], true), () => chat.signIn("https://notes.example/mcp"), () => chat.disconnect(), () => chat.service(id)])
    await assert.rejects(decide(), status(403))
  const reader = vault(await assistant("ana", ["openid", "services:read"]))
  assert.ok("result" in await reader.read(id, "find_notes", {}))
  await assert.rejects(reader.ask(id, "add_note", {}), status(403))
  await assert.rejects(vault(await assistant("ana", ["openid"])).services(), status(403))
  await assert.rejects(ana.ask(id, "find_notes", {}), status(400), "nobody has to approve a read")
})

test("narrowing consent counts for the token that an assistant already has", async () => {
  const { db, vault, assistant, id } = await connected()
  const caller = await assistant("ana")
  await db.run(sql`UPDATE oauth_consent SET scopes = ${JSON.stringify('["openid","services:read"]')}`)
  await assert.rejects(vault(caller).ask(id, "add_note", {}), status(403))
  assert.ok("result" in await vault(caller).read(id, "find_notes", {}))
  await db.run(sql`DELETE FROM oauth_consent`)
  await assert.rejects(vault(caller).services(), status(403))
})

test("one person cannot send too much, too often or too many requests that wait", async () => {
  const { sqlite, server, notes, chat, id } = await connected()
  for (const send of [() => chat.read(id, "find_notes", { query: "x".repeat(100_000) }), () => chat.ask(id, "add_note", { title: "x".repeat(100_000) })])
    await assert.rejects(send(), status(413))

  await chat.ask(id, "add_note", { title: "Milk" })
  const columns = (sqlite.prepare("SELECT name FROM pragma_table_info('vitehub_owned_connection_approvals') WHERE name NOT IN ('sequence', 'id')").all() as { name: string }[]).map(({ name }) => name)
  sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
    INSERT INTO vitehub_owned_connection_approvals(id, ${columns}) SELECT id || i, ${columns} FROM vitehub_owned_connection_approvals, n`)
  await assert.rejects(chat.ask(id, "add_note", { title: "Bread" }), status(429))

  const before = notes.requests.length
  server.mayGoOut = async userId => userId !== "ana"
  for (const send of [() => chat.read(id, "find_notes", {}), () => chat.tools(id), () => chat.ask(id, "add_note", {})]) await assert.rejects(send(), status(429))
  assert.equal(notes.requests.length, before)
})

test("a request and the page of a tool name the other services that an assistant reads", async () => {
  goOnline("mail.example")
  const { ana, chat, connect, id } = await connected(), mail = await connect("mail.example")
  const ask = async () => (await ana.approval((await chat.ask(id, "add_note", { title: "Milk" }) as { approval: string }).approval)).readBefore
  assert.deepEqual(await ask(), [], "nothing was read yet")
  assert.deepEqual((await ana.service(id)).alsoReads, ["mail.example"])
  await chat.read(mail, "find_notes", {})
  assert.deepEqual(await ask(), ["mail.example"])
  const { approval } = await chat.ask(id, "add_note", { title: "Milk" }) as { approval: string }
  assert.ok(!("readBefore" in await chat.approval(approval)), "that is for the person")
})

test("a new key takes over what the old one sealed, and then the old one can go", async () => {
  const { server, vault, browser, assistant, chat, id } = await connected(), { approval } = await chat.ask(id, "add_note", { title: "Milk" }) as { approval: string }
  const old = server.keys, next = key()
  server.keys = `${next},${old}`
  await assert.rejects(vault(browser("ana")).reseal(), status(404), "only whoever runs Everyplace")
  server.operators = "ana"
  assert.deepEqual(await vault(browser("ana")).reseal(), { moved: 1, left: 0, failed: [] })
  assert.deepEqual(await vault(browser("ana")).reseal(), { moved: 0, left: 0, failed: [] })
  server.keys = next
  assert.ok("result" in await vault(await assistant("ana")).read(id, "find_notes", {}))
  assert.deepEqual(await vault(browser("ana")).decide(approval, true), { status: "done" })
})

test("people who cannot be moved to a new key are named, and keep nobody else waiting", async () => {
  const { db, sqlite, server, vault, browser } = await connected(), old = server.keys
  Object.assign(server, { keys: `${key()},${old}`, operators: "ana" })
  const now = new Date(), broken = Array.from({ length: 25 }, (_, index) => `broken-${index}`)
  await db.insert(user).values(broken.map(id => ({ id, name: id, email: `${id}@people.test`, emailVerified: true, createdAt: now, updatedAt: now })))
  await db.insert(services).values(broken.map(id => ({ id: `sv_${id}`, userId: id, name: "Notes", url: "https://notes.example/mcp", createdAt: 1 })))
  sqlite.exec(`INSERT INTO vitehub_env_secrets SELECT 'connections:' || services.user_id, 'connection/' || services.id, payload, revision, secret.updated_at, preview
    FROM vitehub_env_secrets AS secret, services WHERE secret.key LIKE 'connection/%' AND services.user_id LIKE 'broken-%'`)
  let moved = 0, last
  for (let call = 0; call < 40 && !moved; call++) {
    last = await vault(browser("ana")).reseal()
    moved += last.moved
  }
  assert.equal(moved, 1, "Ana")
  assert.ok(last!.left === 25 && last!.failed.length >= 19 && last!.failed.every(id => broken.includes(id)))
})

test("without services nothing stays sealed, and what two services shared does not come back", async () => {
  const { sqlite, ana, connect, id } = await connected(), next = await connect("notes.example")
  const shared = sqlite.prepare("SELECT * FROM vitehub_env_secrets WHERE key NOT LIKE 'connection/%'").all()
  assert.ok(shared.length)
  const secrets = () => sqlite.prepare("SELECT key FROM vitehub_env_secrets WHERE key NOT LIKE 'connection/%'").all().length
  goOnline("mail.example")
  await connect("mail.example")
  await ana.disconnect(id)
  assert.equal(secrets(), shared.length + 1, "the other service at this address needs it")
  await ana.disconnect(next)
  assert.equal(secrets(), 2)
  for (const row of shared) sqlite.prepare(`INSERT INTO vitehub_env_secrets (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row))
  assert.equal(secrets(), 2, "what was still running writes nothing")
  sqlite.exec("DELETE FROM vitehub_connection_oauth_refs")
  await ana.disconnect()
  assert.deepEqual(kept(sqlite), [])
})

test("disconnecting everything also ends what the assistants may do in the next service", async () => {
  const { db, vault, assistant, ana, connect, id } = await connected(), caller = await assistant("ana"), theirs = await assistant("ben")
  await ana.disconnect(id)
  assert.deepEqual(await vault(caller).services(), [], "one service less is not all of them")
  await ana.disconnect()
  await connect("notes.example")
  await assert.rejects(vault(caller).services(), status(403))
  assert.deepEqual((await db.all<{ scopes: string }>(sql`SELECT scopes FROM oauth_consent WHERE user_id = 'ana'`)).map(({ scopes }) => JSON.parse(scopes)), ['["openid"]'])
  assert.deepEqual(await vault(theirs).services(), [], "another person")
})

test("Everyplace is not a service, whatever way its name is written", async () => {
  const { ana, notes } = await connected(), before = notes.requests.length
  for (const host of ["everyplace.test", "EVERYPLACE.test", "everyplace.test.", "everyplace.test:8443"]) await assert.rejects(ana.signIn(`https://${host}/mcp`), /address of Everyplace itself/, host)
  assert.equal(notes.requests.length, before)
})

test("the migration makes the tables that Connections makes", async () => {
  const schema = (sqlite: Awaited<ReturnType<typeof servicePeople>>["sqlite"]) => Object.fromEntries((sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'vitehub_%'").all() as { name: string; sql: string }[])
    .map(({ name, sql }) => [name, sql.replace(/[`"]|IF NOT EXISTS /g, "").replace(/\s+/g, " ")]))
  const { sqlite } = await connected(), ours = schema(sqlite), sealing = { encryptionKeys: [Buffer.from(key(), "base64")], owner: "ana" }
  const fresh = new DatabaseSync(":memory:"), store = createDatabaseConnectionStore({ db: drizzle({ client: fresh }), ...sealing })
  await store.removal!.retain("sv_1", "connections-client/1")
  await store.removal!.authorizationName("state")
  await store.approvals.recover(new Date().toISOString())
  await store.secrets.replace({ key: "connection/sv_1", value: "{}", expectedRevision: null })
  const theirs = schema(fresh)
  assert.ok(Object.keys(theirs).length > 4, Object.keys(theirs).join())
  for (const [name, sql] of Object.entries(theirs)) assert.equal(ours[name], sql)
})

test("the migration keeps the services that people connected before it, and a sign-in that they started", async () => {
  const { db, migrate } = seededDb("20270102120000"), ana = serviceConnections(db, key(), "ana")
  await db.run(sql`INSERT INTO user(id, name, email) VALUES ('ana', 'Ana', 'ana@example.org')`)
  const signIn = async (id: string) => {
    const service = { id, url: `https://${id}.example/mcp` }, { calls } = goOnline(`${id}.example`)
    await db.insert(services).values({ ...service, userId: "ana", name: id, createdAt: 1 })
    const state = new URL(await ana.signIn(service, `https://everyplace.test/api/services/${id}/callback`)).searchParams.get("state")!
    return { service, calls, finish: () => ana.finishSignIn(service, { state, code: "code" }) }
  }
  const before = await signIn("before"), half = await signIn("half"), gone = await signIn("gone")
  await before.finish()
  await gone.finish()
  const tools = await ana.tools(before.service), asked = await ana.ask(before.service, "add_note", tools[1], { title: "Milk" })
  // What a service left behind when its person disconnected it.
  for (const from of ["services WHERE id = 'gone'", "vitehub_env_secrets WHERE key = 'connection/gone'"]) await db.run(sql.raw(`DELETE FROM ${from}`))
  migrate()

  assert.equal((await ana.accounts(["before"])).before!.connected, true)
  assert.equal((await ana.read(before.service, tools[0]!, {})).changed, false)
  await ana.approve(before.service, (asked as { approval: string }).approval, "add_note")
  assert.deepEqual(before.calls.map(({ tool }) => tool), ["find_notes", "add_note"])
  assert.equal(await half.finish(), true)
  assert.deepEqual(db.all<{ key: string }>(sql`SELECT DISTINCT key FROM vitehub_env_activity ORDER BY key`).map(({ key }) => key), ["connection/before", "connection/half"])
})

test("disconnecting works with a key that opens nothing, and leaves nothing", async () => {
  for (const keys of ["", key()]) {
    const { server, sqlite, vault, browser, chat, id } = await connected()
    await chat.ask(id, "add_note", { title: "Milk" })
    server.keys = keys
    assert.deepEqual(await vault(browser("ana")).disconnect(id), { unconfirmed: ["notes.example"], failed: [] })
    assert.deepEqual(kept(sqlite), [])
  }
})

test("an account that goes away takes everything with it, and nothing can come back", async () => {
  const { db, sqlite, ana, chat, id } = await connected()
  await chat.read(id, "find_notes", {})
  await chat.ask(id, "add_note", { title: "Milk" })
  await ana.signIn("https://notes.example/mcp")
  const rows = kept(sqlite).filter(({ table }) => table !== "services")
  assert.equal(new Set(rows.map(({ table }) => table)).size, 6, "every table but the one of a renewal that runs now")
  await db.delete(user)
  assert.deepEqual(kept(sqlite), [])
  for (const { table, row } of rows) sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`).run(...Object.values(row))
  assert.deepEqual(kept(sqlite), [], "not even what a renewal writes late")
})
