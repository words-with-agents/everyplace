import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { H3 } from "h3"
import { session, user, verification } from "../server/databases/default/auth.ts"
import { services } from "../server/databases/default/everyplace.ts"
import { testD1 } from "./helpers.ts"
import { goOnline } from "./online-services.ts"

const { db, sqlite } = testD1()
const app = { services: undefined as string | undefined, servicesKeys: "", userId: "", loaded: [] as string[], limited: null as { code: string } | null }
Object.assign(globalThis, { servicesTestApp: Object.assign(app, { db }) })

// The build provides these four. `loaded` shows which of them a request reached.
const provided: Record<string, string> = {
  "vite-hub/env": "export const useServerEnv = () => ({ everyplace: { services: servicesTestApp.services, servicesKeys: { unseal: () => servicesTestApp.servicesKeys }, productAdmins: { unseal: () => 'operator' } } })",
  "vite-hub/database": "servicesTestApp.loaded.push('database'); export const db = servicesTestApp.db",
  "vite-hub/rate-limit": "export const useRateLimit = () => ({ check: async () => [servicesTestApp.limited, null] })",
  "vite-hub/auth/server": "servicesTestApp.loaded.push('auth'); export const requireAuth = async () => ({ session: { token: servicesTestApp.userId, userId: servicesTestApp.userId } })",
}
registerHooks({
  resolve(specifier, context, next) {
    const source = provided[specifier]
    return source ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : next(specifier, context)
  },
})
const { default: middleware } = await import("../server/middleware/services.ts")

// What Everyplace answers when no route matches.
const server = new H3().use(middleware).all("/**", () => new Response("<html>Everyplace</html>", { headers: { "x-from": "app" } }))

const answer = async (path: string, method = "GET", body?: unknown) => {
  const response = await server.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() }
}

test("while connected services are off, their addresses answer like an address that does not exist", async () => {
  for (const value of [undefined, "", "off", "true", "1", "ON", " on"]) {
    app.services = value
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const unknown = await answer("/api/no-such-thing", method)
      for (const path of ["/api/services", "/api/services/", "/api/services/sv_1", "/api/services/sv_1/tools", "/api/services/sv_1/approvals", "/api/services/approvals/1"])
        assert.deepEqual(await answer(path, method), unknown, `${method} ${path} with ${JSON.stringify(value)}`)
    }
  }
  assert.deepEqual(app.loaded, [], "neither the session nor the database is read")
})

test("a person sees only the services they connected", async () => {
  Object.assign(app, { services: "on", servicesKeys: randomBytes(32).toString("base64") })
  const now = new Date()
  await db.insert(user).values(["ana", "ben"].map(id => ({ id, name: id, email: `${id}@people.test`, emailVerified: true, createdAt: now, updatedAt: now })))
  await db.insert(session).values(["ana", "ben"].map(id => ({ id, token: id, userId: id, expiresAt: new Date("2100-01-01"), createdAt: now, updatedAt: now })))
  await db.insert(verification).values(["ana", "ben"].map(id => ({ id, identifier: `passkey-check:${id}`, value: "", expiresAt: new Date("2100-01-01"), createdAt: now, updatedAt: now })))
  await db.insert(services).values([
    { id: "sv_2", userId: "ana", name: "Notes", url: "https://notes.example/mcp", tools: [], createdAt: 2 },
    { id: "sv_1", userId: "ana", name: "Mail", url: "https://mail.example/mcp", tools: [], createdAt: 1 },
    { id: "sv_3", userId: "ben", name: "Files", url: "https://files.example/mcp", tools: [], createdAt: 3 },
    { id: "sv_4", userId: "ana", name: "Not finished", url: "https://later.example/mcp", createdAt: 4 },
  ])
  const list = async (userId: string) => {
    app.userId = userId
    return JSON.parse((await answer("/api/services")).body).services.map((service: { id: string }) => service.id)
  }
  assert.deepEqual(await list("ana"), ["sv_1", "sv_2"])
  assert.deepEqual(await list("ben"), ["sv_3"])
  assert.equal(JSON.parse((await answer("/api/services")).body).services[0].connected, false)
  assert.equal((await answer("/api/services/sv_1/no-such-thing")).headers["x-from"], "app")
  await db.delete(services)
})

const connect = (address: string) => answer("/api/services", "POST", { address })
const list = async () => JSON.parse((await answer("/api/services")).body).services
const toolsOf = async (id: string) => JSON.parse((await answer(`/api/services/${id}`)).body).tools as { name: string; reads: boolean }[]
/** The person signs in at the page that the service showed them, which sends them back. */
const signIn = async ({ body }: { body: string }, result: Record<string, string> = { code: "code" }) => {
  const page = new URL(JSON.parse(body).url)
  const back = new URL(page.searchParams.get("redirect_uri")!)
  back.search = new URLSearchParams({ state: page.searchParams.get("state")!, ...result }).toString()
  const { status, headers } = await answer(back.pathname + back.search)
  assert.equal(status, 302)
  return headers.location!
}
/** Everything in the database that a person could own, as text. */
const everything = () => JSON.stringify((sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
  .map(({ name }) => sqlite.prepare(`SELECT * FROM "${name}"`).all()))

test("a tool that says it only reads and also that it can destroy asks every time", async () => {
  const annotations = { readOnlyHint: true, destructiveHint: true }
  goOnline("both.example", { tools: [{ name: "clean_notes", description: "Clean notes", inputSchema: { type: "object" }, annotations }] })
  await signIn(await connect("https://both.example/mcp"))
  const [{ id }] = await list(), tools = await toolsOf(id)
  await answer("/api/services", "DELETE")
  assert.deepEqual(tools.map(tool => tool.reads), [false])
})

test("a person connects a service with its address, and disconnects it", async () => {
  app.userId = "ana"
  const notes = goOnline("notes.example")
  const started = await connect(" https://notes.example/mcp ")
  assert.equal(new URL(JSON.parse(started.body).url).origin, "https://notes.example")
  assert.deepEqual(await list(), [], "it shows up once the person signed in")

  const page = await signIn(started)
  const [service] = await list()
  assert.equal(page, `/services?service=${service.id}`)
  assert.deepEqual(service, { id: service.id, name: "notes.example", account: "ana@work.test", connected: true }, "the list leaves out the tools")
  assert.deepEqual((await toolsOf(service.id)).map(tool => [tool.name, tool.reads]), [["find_notes", true], ["add_note", false]])
  assert.ok(!everything().includes("kept-secret"), "no key is readable in the database")

  app.userId = "ben"
  assert.deepEqual(await list(), [])
  assert.equal((await answer(`/api/services/${service.id}`, "DELETE")).status, 404)
  assert.equal(JSON.parse((await answer("/api/services", "DELETE")).body).failed.length, 0)

  app.userId = "ana"
  assert.equal((await list()).length, 1, "only its owner disconnects it")
  assert.equal(await signIn(started), `/services?service=${service.id}`, "coming back again changes nothing")
  assert.equal((await list()).length, 1)
  assert.deepEqual(JSON.parse((await answer(`/api/services/${service.id}`, "DELETE")).body), { unconfirmed: [], failed: [] })
  assert.deepEqual(await db.select().from(services), [])
  assert.ok(notes.requests.includes("POST /revoke"))
})

test("a service can answer with a stream, and may not say which account it is", async () => {
  goOnline("stream.example", { streams: true, account: null })
  await signIn(await connect("https://stream.example/mcp"))
  const [service] = await list()
  assert.equal(service.account, null)
  assert.equal((await toolsOf(service.id)).length, 2)
})

test("a person disconnects everything, and learns which service did not confirm it", async () => {
  goOnline("deaf.example", { revokeStatus: 500 })
  await signIn(await connect("https://deaf.example/mcp"))
  assert.equal((await list()).length, 2)
  assert.deepEqual(JSON.parse((await answer("/api/services", "DELETE")).body), { unconfirmed: ["deaf.example"], failed: [] })
  assert.deepEqual(await db.select().from(services), [])
  assert.deepEqual(sqlite.prepare("SELECT key FROM vitehub_env_secrets").all(), [], "nothing sealed is left")
  await signIn(await connect("https://deaf.example/mcp"))
  assert.equal((await list())[0].connected, true, "it can be connected again")
  await answer("/api/services", "DELETE")
})

test("a sign-in that does not finish leaves no service", async () => {
  goOnline("notes.example")
  assert.match(await signIn(await connect("https://notes.example/mcp"), { error: "access_denied" }), /problem=cancelled/)
  const started = await connect("https://notes.example/mcp")
  assert.match(await signIn(started, { state: "another" }), /problem=failed/)
  assert.match(await signIn(started, { state: "another", error: "access_denied" }), /problem=cancelled/)
  assert.match(await signIn(started), /service=sv_/, "an answer that Everyplace did not wait for ends nothing")
  await answer("/api/services", "DELETE")
  goOnline("broken.example", { tools: [{ name: "no-schema" }] })
  assert.match(await signIn(await connect("https://broken.example/mcp")), /connect=https.+problem=failed/)
  const broken = goOnline("broken.example", { tools: [{ name: "no-schema" }], revokeStatus: 500 })
  const redirect = new URL(await signIn(await connect("https://broken.example/mcp")), "https://everyplace.dev")
  assert.ok(broken.requests.includes("POST /revoke"))
  assert.equal(redirect.searchParams.get("problem"), "failed")
  assert.equal(redirect.searchParams.get("unconfirmed"), "broken.example")
  assert.deepEqual(await db.select().from(services), [])

  await connect("https://notes.example/mcp")
  await db.update(services).set({ createdAt: Date.now() - 11 * 60_000 })
  await connect("https://notes.example/mcp")
  assert.equal((await db.select().from(services)).length, 1, "starting again removes the one that nobody finished")
  assert.deepEqual(JSON.parse((await answer("/api/services", "DELETE")).body), { unconfirmed: [], failed: [] }, "nobody signed in there")
})

test("an address that cannot be connected says so and leaves nothing", async () => {
  goOnline("elsewhere.example", { signInAt: "https://notes.example" })
  for (const address of ["https://elsewhere.example/mcp", "https://offline.example/mcp"]) {
    const { status, body } = await connect(address)
    assert.equal(status, 502, address)
    assert.ok(body.includes(new URL(address).host), body)
  }
  for (const address of ["notes.example", "http://notes.example/mcp", "https://me:pass@notes.example/mcp", "https://notes.example/mcp?key=1", "https://notes.example/mcp?", "https://notes.example/mcp#", undefined])
    assert.equal((await connect(address as string)).status, 400, address)
  assert.deepEqual(await db.select().from(services), [])
})

test("a person has at most 50 services", async () => {
  const row = (index: number, userId: string) => ({ id: `sv_${userId}${index}`, userId, name: "Notes", url: "https://notes.example/mcp", tools: [], createdAt: index })
  await db.insert(services).values(Array.from({ length: 49 }, (_, index) => row(index, "ana")))
  await db.insert(services).values(Array.from({ length: 50 }, (_, index) => row(index, "ben")))
  assert.deepEqual((await Promise.all([connect("https://notes.example/mcp"), connect("https://notes.example/mcp")])).map(({ status }) => status).sort(), [200, 409])
  await db.delete(services)
})

test("a person who sends too much waits, and an error of the counter stops too", async () => {
  app.limited = { code: "RATE_LIMIT_LIMITED" }
  assert.equal((await connect("https://notes.example/mcp")).status, 429)
  app.limited = null
  const started = await connect("https://notes.example/mcp"), back = new URL(JSON.parse(started.body).url).searchParams
  app.limited = { code: "RATE_LIMIT_LIMITED" }
  assert.equal((await answer(`${new URL(back.get("redirect_uri")!).pathname}?code=code&state=${back.get("state")}`)).status, 429)
  app.limited = null
  assert.match(await signIn(started), /service=sv_/, "the same sign-in works a minute later")
  await answer("/api/services", "DELETE")
  app.limited = { code: "RATE_LIMIT_DRIVER_FAILED" }
  assert.equal((await connect("https://notes.example/mcp")).status, 500)
  app.limited = null
  assert.deepEqual(await db.select().from(services), [])
})

test("only who runs Everyplace moves what people have to a new key", async () => {
  assert.equal((await answer("/api/services/keys", "POST")).status, 404)
  const now = new Date()
  await db.insert(user).values({ id: "operator", name: "operator", email: "operator@people.test", emailVerified: true, createdAt: now, updatedAt: now })
  await db.insert(session).values({ id: "operator", token: "operator", userId: "operator", expiresAt: new Date("2100-01-01"), createdAt: now, updatedAt: now })
  app.userId = "operator"
  assert.deepEqual(JSON.parse((await answer("/api/services/keys", "POST")).body), { moved: 0, left: 0, failed: [] })
})

test("without the key that seals them, connected services answer an error", async () => {
  Object.assign(app, { services: "on", servicesKeys: "", userId: "ana" })
  const { status, body } = await answer("/api/services")
  assert.equal(status, 500)
  assert.ok(!body.includes("Mail") && !body.includes("EVERYPLACE"), body)
})

test("a service always has an owner, and leaves with them", async () => {
  await assert.rejects(async () => db.insert(services).values({ id: "sv_4", userId: null as never, name: "Nobody", url: "https://nobody.example/mcp", createdAt: 4 }))
  await assert.rejects(async () => db.insert(services).values({ id: "sv_5", userId: "nobody", name: "Nobody", url: "https://nobody.example/mcp", createdAt: 5 }))
  await db.delete(user)
  assert.deepEqual(await db.select().from(services), [])
})
