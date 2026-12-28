import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { H3 } from "h3"
import { user } from "../server/databases/default/auth.ts"
import { services } from "../server/databases/default/everyplace.ts"
import { testDb } from "./helpers.ts"

const db = testDb()
const app = { services: undefined as string | undefined, servicesKeys: "", userId: "", loaded: [] as string[] }
Object.assign(globalThis, { servicesTestApp: Object.assign(app, { db }) })

// The build provides these three. `loaded` shows which of them a request reached.
const provided: Record<string, string> = {
  "vite-hub/env": "export const useServerEnv = () => ({ everyplace: { services: servicesTestApp.services, servicesKeys: { unseal: () => servicesTestApp.servicesKeys } } })",
  "vite-hub/database": "servicesTestApp.loaded.push('database'); export const db = servicesTestApp.db",
  "vite-hub/auth/server": "servicesTestApp.loaded.push('auth'); export const requireAuth = async () => ({ user: { id: servicesTestApp.userId } })",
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

const answer = async (path: string, method = "GET") => {
  const response = await server.request(path, { method })
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() }
}

test("while connected services are off, their addresses answer like an address that does not exist", async () => {
  for (const value of [undefined, "", "off", "true", "1", "ON", " on"]) {
    app.services = value
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const unknown = await answer("/api/no-such-thing", method)
      for (const path of ["/api/services", "/api/services/", "/api/services/sv_1", "/api/services/sv_1/approvals/1"])
        assert.deepEqual(await answer(path, method), unknown, `${method} ${path} with ${JSON.stringify(value)}`)
    }
  }
  assert.deepEqual(app.loaded, [], "neither the session nor the database is read")
})

test("a person sees only the services they connected", async () => {
  Object.assign(app, { services: "on", servicesKeys: randomBytes(32).toString("base64") })
  const now = new Date()
  await db.insert(user).values(["ana", "ben"].map(id => ({ id, name: id, email: `${id}@people.test`, emailVerified: true, createdAt: now, updatedAt: now })))
  await db.insert(services).values([
    { id: "sv_2", userId: "ana", name: "Notes", url: "https://notes.example/mcp", createdAt: 2 },
    { id: "sv_1", userId: "ana", name: "Mail", url: "https://mail.example/mcp", createdAt: 1 },
    { id: "sv_3", userId: "ben", name: "Files", url: "https://files.example/mcp", createdAt: 3 },
  ])
  const list = async (userId: string) => {
    app.userId = userId
    return JSON.parse((await answer("/api/services")).body).services.map((service: { id: string }) => service.id)
  }
  assert.deepEqual(await list("ana"), ["sv_1", "sv_2"])
  assert.deepEqual(await list("ben"), ["sv_3"])
  assert.equal(JSON.parse((await answer("/api/services")).body).services[0].connected, false)
  assert.equal((await answer("/api/services/no-such-thing")).headers["x-from"], "app")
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
