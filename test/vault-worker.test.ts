import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { drizzle } from "drizzle-orm/d1"
import type { H3Event } from "h3"
import { createTestHarness, unstable_splitSqlQuery as splitSqlQuery } from "wrangler"
import type { Db } from "../server/utils/everyplace.ts"
import type { VaultAnswer, VaultWorker } from "../server/utils/open-vault.ts"
import type { Caller } from "../server/utils/service-access.ts"
import { HOSTED_ORIGIN } from "../shared/origin.ts"
import { goOnline } from "./online-services.ts"
import { peopleIn } from "./service-people.ts"

// Everyplace itself has no key here, so nothing passes unless the other Worker does it.
const provided: Record<string, string> = {
  "vite-hub/env": "export const useServerEnv = () => ({ everyplace: { servicesKeys: { unseal: () => '' } } })",
  "vite-hub/database": "export const db = undefined",
  "vite-hub/rate-limit": "export const useRateLimit = () => { throw new Error('The other Worker counts.') }",
}
registerHooks({
  resolve: (specifier, context, next) => provided[specifier] ? { url: `data:text/javascript,${encodeURIComponent(provided[specifier])}`, shortCircuit: true } : next(specifier, context),
})
type D1 = Parameters<typeof drizzle>[0]
const { openVault } = await import("../server/utils/open-vault.ts")

// The Worker as its configuration deploys it, in the program that runs it at Cloudflare, and an app that is bound to it. All
// that they send out comes to `fetch` here.
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const workers = createTestHarness({
  workers: [
    { config: { name: "everyplace", main: file("fixtures/vault-caller.js"), compatibility_date: "2026-07-17", services: [{ binding: "SERVICES_VAULT", service: "everyplace-services" }] } },
    { configPath: file("../server/vault-worker/wrangler.jsonc"), secrets: { EVERYPLACE_SERVICES_KEYS: randomBytes(32).toString("base64") } },
  ],
})
await workers.listen()
after(() => workers.close())
const { DB: d1 } = await workers.getWorker<{ DB: D1 }>("everyplace-services").getEnv()
const app = workers.getWorker("everyplace")
const SERVICES_VAULT: VaultWorker = {
  run: async (...call) => await (await app.fetch("https://everyplace.test/", { method: "POST", body: JSON.stringify(call) })).json() as VaultAnswer,
}

const migrations = new URL("../server/databases/default/migrations/", import.meta.url)
const names = readdirSync(migrations, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
await d1.batch(names.flatMap(name => splitSqlQuery(readFileSync(new URL(`${name}/migration.sql`, migrations), "utf8"))).map(query => d1.prepare(query)))
const people = await peopleIn(drizzle(d1) as unknown as Db, HOSTED_ORIGIN)
const vault = (caller: Caller) => openVault({ req: { runtime: { cloudflare: { env: { SERVICES_VAULT } } } } } as unknown as H3Event, caller)
const count = async (table: string) => await d1.prepare(`SELECT count(*) AS rows FROM ${table}`).first("rows")
const status = (expected: number, message?: RegExp) => (error: { status: number; message: string }) => error.status === expected && (!message || message.test(error.message))

test("a person uses a service whose key only the other Worker has", async () => {
  const notes = goOnline("notes.example"), ana = vault(people.browser("ana")), chat = vault(await people.assistant("ana"))
  const page = new URL(await ana.signIn("https://notes.example/mcp")), id = new URL(page.searchParams.get("redirect_uri")!).pathname.split("/")[3]!
  assert.deepEqual(await ana.finishSignIn(id, { state: page.searchParams.get("state")!, code: "code" }), { connected: true })
  assert.deepEqual(await chat.read(id, "find_notes", {}), { stopped: "not allowed" })
  await ana.allow(id, (await ana.service(id)).tools.filter(tool => tool.reads), true)
  assert.deepEqual(await chat.read(id, "find_notes", { words: "milk" }), { result: { content: [{ type: "text", text: "Done" }] } })
  const asked = await chat.ask(id, "add_note", { title: "Milk" })
  assert("approval" in asked)
  await assert.rejects(chat.decide(asked.approval, true), status(403))
  assert.deepEqual(await ana.decide(asked.approval, true), { status: "done" })
  assert.deepEqual(notes.calls, [{ tool: "find_notes", input: { words: "milk" } }, { tool: "add_note", input: { title: "Milk" } }])
  await assert.rejects(vault(people.browser("ben")).service(id), status(404))

  assert.deepEqual(await ana.disconnect(id), { unconfirmed: [], failed: [] })
  for (const table of ["services", "vitehub_owned_connection_state", "vitehub_owned_connection_approvals", "vitehub_env_secrets", "vitehub_env_activity"]) assert.equal(await count(table), 0, table)
})

test("the other Worker asks who calls, and does nothing else", async () => {
  await assert.rejects(vault({ session: "made-up" }).services(), status(401))
  await assert.rejects(vault({ token: "made-up" }).services(), status(401))
  for (const name of ["constructor", "toString", "__proto__", "then"])
    assert.deepEqual(await SERVICES_VAULT.run(people.browser("ana"), name, []), { refused: { status: 404, message: "The vault does not do this." } })
  await assert.rejects(app.fetch("https://everyplace.test/"), /does not define a fetch/, "it answers no web request")
})

test("what a person has to do with a passkey arrives", async () => {
  await d1.prepare("DELETE FROM verification").run()
  goOnline("tasks.example")
  const ben = vault(people.browser("ben")), page = new URL(await ben.signIn("https://tasks.example/mcp")), id = new URL(page.searchParams.get("redirect_uri")!).pathname.split("/")[3]!
  await ben.finishSignIn(id, { state: page.searchParams.get("state")!, code: "code" })
  await assert.rejects(ben.allow(id, (await ben.service(id)).tools, true), (error: { status: number; data: unknown }) => {
    assert.deepEqual([error.status, error.data], [403, { passkey: "add" }])
    return true
  })
})

test("the other Worker counts what leaves for each person", async () => {
  // Nobody signed in to this one, so each call is counted and then fails without writing anything.
  await d1.prepare("INSERT INTO services(id, user_id, name, url, created_at) VALUES ('sv_out', 'ben', 'out.example', 'https://out.example/mcp', 0)").run()
  const ben = vault(people.browser("ben"))
  // Twice the limit, because a new minute can start in between.
  const answers = await Promise.all(Array.from({ length: 241 }, () => ben.tools("sv_out").then(() => 200, (error: { status: number }) => error.status)))
  assert(answers.includes(429))
  assert(answers.filter(answer => answer !== 429).length >= 110, "about 120 of them pass first")
  assert(await vault(people.browser("ana")).signIn("https://tasks.example/mcp"), "another person goes on")
})
