import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { drizzle } from "drizzle-orm/node-sqlite"
import { H3 } from "h3"
import { session, user, verification } from "../server/databases/default/auth.ts"
import { createWorkspace, restrictToSkillsFromToken } from "../server/utils/everyplace.ts"
import { byId, pairComputer, testD1 } from "./helpers.ts"
import { goOnline } from "./online-services.ts"

const origin = "https://everyplace.test"
const { db, sqlite } = testD1()
// Pairing writes its key through Better Auth, which needs the plain SQLite driver.
const pairing = drizzle({ client: sqlite })
const sealed = (value: string) => ({ unseal: () => value })
const keys = randomBytes(32).toString("base64")
const everyplace = { members: sealed(""), productAdmins: sealed(""), services: "on" as string | undefined, servicesKeys: sealed(keys) }
const limits: { name: string; key: string }[] = []
const limited = { now: false }
Object.assign(globalThis, { deviceServicesTest: { db, env: { everyplace }, limits, limited } })
// The build provides these.
const provided: Record<string, string> = {
  "vite-hub/env": "export const useServerEnv = () => deviceServicesTest.env",
  "vite-hub/database": "export const { db } = deviceServicesTest",
  "vite-hub/rate-limit": `export const useRateLimit = name => ({ async check(key) {
    deviceServicesTest.limits.push({ name, key })
    return [deviceServicesTest.limited.now ? { code: "RATE_LIMIT_LIMITED" } : undefined]
  } })`,
}
registerHooks({
  resolve(specifier, context, next) {
    const source = provided[specifier]
    if (source) return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith(".")) return next(specifier + ".ts", context)
      throw error
    }
  },
})
const { default: middleware } = await import("../server/middleware/services.ts")
const { default: sync } = await import("../server/api/device/sync.post.ts")
const { serveServices } = await import("../server/utils/services.ts")
const { openVault } = await import("../server/utils/open-vault.ts")
const app = new H3().use(middleware).post("/api/device/sync", sync)

const now = new Date()
await db.insert(user).values(["ana", "ben"].map(id => ({ id, name: id, email: `${id}@people.test`, emailVerified: true, createdAt: now, updatedAt: now })))
await db.insert(session).values({ id: "session-ana", token: "token-ana", userId: "ana", expiresAt: new Date("2100-01-01"), createdAt: now, updatedAt: now })
await db.insert(verification).values({ id: "ana", identifier: "passkey-check:session-ana", value: "", expiresAt: new Date("2100-01-01"), createdAt: now, updatedAt: now })

const post = async (token: string, path: string, body: unknown) => {
  const response = await app.request(origin + path, { method: "POST", headers: { "authorization": `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const use = (token: string, tool: string, input?: unknown) => post(token, "/api/device/services", { tool, input })
/** The browser of Ana, where she just used her passkey. */
const browser = async (path: string, body?: object) => {
  const pages = new H3().all("/**", event => serveServices(event, openVault(event, { session: "token-ana" })))
  const response = await pages.request(origin + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body) })
  return { location: response.headers.get("location"), ...await response.json().catch(() => ({})) }
}
const laptop = await pairComputer(pairing, "ana", (await createWorkspace(db, "ana", "Personal")).id, "Laptop")
const other = await pairComputer(pairing, "ben", (await createWorkspace(db, "ben", "Personal")).id, "Desk")

test("a paired computer reads the services of its owner with what they allowed, and gets a link for the rest", async () => {
  const notes = goOnline("notes.example")
  const page = new URL((await browser("/api/services", { address: "https://notes.example/mcp" })).url)
  await browser(new URL(page.searchParams.get("redirect_uri")!).pathname + `?code=code&state=${page.searchParams.get("state")}`)

  const [service] = (await use(laptop.token, "search_services", { query: "find notes" })).body.services
  assert.deepEqual(service.tools.map((tool: { name: string }) => tool.name), ["find_notes"])
  const read = () => use(laptop.token, "read_service", { service: service.id, tool: "find_notes" })
  assert.equal((await read()).body.status, "needs_person")
  assert.equal(notes.calls.length, 0)

  const [{ hash }] = (await browser(`/api/services/${service.id}`)).tools
  await browser(`/api/services/${service.id}/tools/find_notes`, { hash, allowed: true })
  assert.deepEqual((await read()).body, { status: "done", result: { content: [{ type: "text", text: "Done" }] } })
  assert.deepEqual(limits.at(-1), { name: "services", key: "ana" }, "a computer counts for its person, as everything else that leaves")

  const change = await use(laptop.token, "read_service", { service: service.id, tool: "add_note", input: { title: "Milk" } })
  assert.equal(new URL(change.body.url).searchParams.get("draft"), "add_note")
  assert.equal(notes.calls.length, 1, "the change was not sent")

  notes.run = () => new Response("", { headers: { "content-type": "text/event-stream" } })
  assert.equal((await read()).status, 502)
  assert.equal(notes.calls.length, 2, "a call whose reply was lost was not repeated")

  notes.run = () => Response.json({ jsonrpc: "2.0", id: 0, result: { content: [{ type: "text", text: "Unrelated" }] } })
  assert.equal((await read()).status, 502)
  assert.equal(notes.calls.length, 3, "a mismatched reply did not trigger a retry")

  // Only boolean true maps to failed. The gateway must still check the raw flag.
  const malformed = { content: [{ type: "text", text: "Failed" }], isError: "true" }
  notes.run = () => malformed
  assert.deepEqual((await read()).body, { status: "done", result: malformed })

  limited.now = true
  assert.equal((await read()).status, 429)
  assert.equal(notes.calls.length, 4)
  limited.now = false

  assert.deepEqual((await use(other.token, "search_services")).body.services, [])
  assert.equal((await use(other.token, "read_service", { service: service.id, tool: "find_notes" })).status, 404)
})

test("a computer can only search and read, with arguments that the tool takes", async () => {
  for (const [tool, input] of [["write_service", {}], ["check_approval", {}], ["read_service", {}], ["search_services", { query: 1 }]] as const)
    assert.equal((await use(laptop.token, tool, input)).status, 400, tool)
  assert.equal((await use(laptop.token, "search_services", { query: "a".repeat(70_000) })).status, 413)
})

test("the switch, the account and the pairing are checked on every use, and sync says when to offer it", async () => {
  const search = async (token = laptop.token) => (await use(token, "search_services")).status
  const offered = async (token = laptop.token) => (await post(token, "/api/device/sync", { applied: 0, since: 0 })).body.services
  assert.deepEqual([await search(), await offered()], [200, true])

  everyplace.services = undefined
  assert.deepEqual([await search(), await offered()], [404, undefined])
  everyplace.services = "on"

  everyplace.members = sealed("ben@people.test")
  assert.equal(await search(), 403)
  everyplace.members = sealed("")

  assert.equal(await search("lo_unknown"), 401)
  await restrictToSkillsFromToken(db, byId(laptop.machineId))
  assert.deepEqual([await search(), await offered()], [403, undefined])
})
