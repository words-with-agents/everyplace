import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { registerHooks } from "node:module"
import { test } from "node:test"
import { drizzle } from "drizzle-orm/node-sqlite"
import { H3 } from "h3"
import * as everyplaceSchema from "../server/databases/default/everyplace.ts"
import { authSchema } from "../server/databases/default/auth.ts"
import { DEVICE_CLIENT_ID } from "../shared/device-pairing.ts"
import { claimDevice, createWorkspace } from "../server/utils/everyplace.ts"
import { testD1, testKeys } from "./helpers.ts"
import { goOnline } from "./online-services.ts"

const origin = "https://everyplace.test"
const { db, sqlite } = testD1()
// Pairing writes its key through Better Auth, which needs the plain SQLite driver.
const pairing = drizzle({ client: sqlite })
const sealed = (value: string) => ({ unseal: () => value })
const everyplace = { members: sealed(""), productAdmins: sealed(""), services: "on" as string | undefined, servicesKeys: sealed(randomBytes(32).toString("base64")) }
const provider = { clientId: sealed("id"), clientSecret: sealed("secret") }
const env = { auth: { secret: sealed("a-secret-of-this-test-0123456789"), github: provider, google: provider }, everyplace }
Object.assign(globalThis, { recentPasskeyTest: { db, schema: { ...authSchema, ...everyplaceSchema }, env } })

// The build provides these. Everything else is what production runs, with its sessions and its passkeys.
const provided: Record<string, string> = {
  "vite-hub/env": "export const useServerEnv = () => recentPasskeyTest.env",
  "vite-hub/database": "export const { db, schema } = recentPasskeyTest",
  "nuxt/server": "export const useRuntimeConfig = () => ({ everyplaceHosted: false, public: {} })",
  "#vitehub/auth/definition": `export { default, default as definition } from ${JSON.stringify(new URL("../server/auth.ts", import.meta.url).href)}; export const getAuthApp = () => undefined`,
}
registerHooks({
  resolve(specifier, context, next) {
    const source = provided[specifier]
    if (specifier.endsWith("?raw")) return { url: "data:text/javascript,export default ''", shortCircuit: true }
    if (source) return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith(".")) return next(specifier + ".ts", context)
      throw error
    }
  },
})
const { setAuthRuntimeEnvResolver } = await import("@vite-hub/auth/runtime/server")
setAuthRuntimeEnvResolver(() => env)
const { handleAuth } = await import("vite-hub/auth/server")
const { default: middleware } = await import("../server/middleware/services.ts")
const [{ default: removeLost }, { default: approve }, { default: change }, { default: operations }, { default: mcp }] = await Promise.all([
  import("../server/api/passkeys.delete.ts"),
  import("../server/api/device/approve.post.ts"), import("../server/api/workspaces/[id]/machines/[machineId].patch.ts"), import("../server/operations/everyplace.ts"), import("../server/routes/mcp.ts"),
])
const app = new H3().use(middleware).all("/api/auth/**", event => handleAuth(event)).post("/api/device/approve", approve).patch("/api/workspaces/:id/machines/:machineId", change).delete("/api/passkeys", removeLost).all("/mcp", mcp)

// GitHub, where the code of a sign-in is the name of the person.
const others = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init), { host, pathname } = new URL(request.url)
  if (host === "github.com") return Response.json({ access_token: new URLSearchParams(await request.text()).get("code"), token_type: "bearer" })
  if (host !== "api.github.com") return others(input, init)
  const name = request.headers.get("authorization")!.split(" ")[1]!, email = `${name}@people.test`
  return Response.json(pathname === "/user/emails" ? [{ email, primary: true, verified: true }] : { id: createHash("sha256").update(name).digest().readUInt32BE(), login: name, name, email })
}

/** A passkey, as the device of a person keeps it. */
function device() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), id = randomBytes(16), { x, y } = publicKey.export({ format: "jwk" })
  const sha = (text: string | Buffer) => createHash("sha256").update(text).digest()
  const answer = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  const about = (flags: number) => Buffer.concat([sha("everyplace.test"), Buffer.from([flags, 0, 0, 0, 0])])
  const credential = (response: Record<string, unknown>) => ({ response: { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key", clientExtensionResults: {}, response } })
  return {
    add({ challenge }: { challenge: string }) {
      // The public key and the answer around it in CBOR, the format of a passkey.
      const key = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x!, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y!, "base64url")])
      const data = Buffer.concat([about(0x45), Buffer.alloc(16), Buffer.from([0, id.length]), id, key])
      const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a068617574684461746158", "hex"), Buffer.from([data.length]), data])
      return credential({ clientDataJSON: answer("webauthn.create", challenge).toString("base64url"), attestationObject: attestation.toString("base64url"), transports: ["internal"] })
    },
    use({ challenge }: { challenge: string }) {
      const data = about(0x05), client = answer("webauthn.get", challenge)
      return credential({ clientDataJSON: client.toString("base64url"), authenticatorData: data.toString("base64url"), signature: sign("sha256", Buffer.concat([data, sha(client)]), privateKey).toString("base64url") })
    },
  }
}

/** A person in their browser, who signed in with GitHub. */
async function person(name: string) {
  const cookies = new Map<string, string>()
  const ask = async (path: string, body?: object, method = body ? "POST" : "GET") => {
    const request = new Request(origin + path, { method, body: body && JSON.stringify(body), headers: { origin, ...(body ? {} : { accept: "text/html" }), "content-type": "application/json", "cookie": [...cookies].map(pair => pair.join("=")).join("; ") } })
    // Better Auth limits the sign-ins of one address, so every person has their own.
    const response = await app.request(Object.assign(request, { ip: createHash("sha256").update(name).digest().subarray(0, 4).join(".") }))
    for (const line of response.headers.getSetCookie()) {
      const [, key, value] = /^([^=]+)=([^;]*)/.exec(line)!
      cookies.set(key!, value!)
    }
    return { status: response.status, location: response.headers.get("location"), ...await response.json().catch(() => ({})) }
  }
  const signIn = async () => {
    const { url } = await ask("/api/auth/sign-in/social", { provider: "github", callbackURL: "/" })
    await ask(`/api/auth/callback/github?code=${name}&state=${new URL(url).searchParams.get("state")}`)
  }
  const add = async (key: ReturnType<typeof device>) => {
    const options = await ask("/api/auth/passkey/generate-register-options")
    return options.status === 200 ? ask("/api/auth/passkey/verify-registration", key.add(options)) : options
  }
  const use = async (key: ReturnType<typeof device>) => ask("/api/auth/passkey/verify-authentication", key.use(await ask("/api/auth/passkey/generate-authenticate-options")))
  await signIn()
  return { ask, signIn, add, use }
}
type Person = Awaited<ReturnType<typeof person>>

/** What the person gets when they start to connect a service: its page, or what they have to do with a passkey first. */
const start = async ({ ask }: Person, host: string) => {
  const { url, data } = await ask("/api/services", { address: `https://${host}/mcp` })
  return data?.passkey ?? url
}

/** Connects a service. What it returns decides about it, and answers what the person gets. */
async function connect(person: Person, host: string) {
  const { ask } = person, online = goOnline(host), page = new URL(await start(person, host))
  const { location } = await ask(new URL(page.searchParams.get("redirect_uri")!).pathname + `?code=code&state=${page.searchParams.get("state")}`)
  const id = new URL(location!, origin).searchParams.get("service")!
  const answer = async (approve: boolean) => {
    const { approval } = await ask(`/api/services/${id}/approvals`, { tool: "add_note", input: { title: "Milk" } })
    const { status, data } = await ask(`/api/services/approvals/${approval}`, { approve })
    return data?.passkey ?? status
  }
  /** Allows the tool that only reads, on its own page or with everything that only reads, or stops allowing it. */
  const allow = async (how: "one" | "all" | "stop") => {
    const page = `/api/services/${id}`, { name, hash } = (await ask(page)).tools.find((tool: { reads: boolean }) => tool.reads)
    const { status, data } = how === "all" ? await ask(`${page}/tools`, { allow: [{ name, hash }] }) : await ask(`${page}/tools/${name}`, { hash, allowed: how === "one" })
    return data?.passkey ?? status
  }
  const allowed = async () => (await ask(`/api/services/${id}`)).tools.some((tool: { allowed?: boolean }) => tool.allowed)
  return { id, online, answer, allow, allowed }
}

test("an approval needs a passkey that the person used in this browser in the last minutes", async context => {
  const ana = await person("ana"), key = device()
  assert.equal((await ana.add(key)).status, 200)
  const notes = await connect(ana, "notes.example")
  assert.equal(await notes.answer(true), "done", "after making a passkey")

  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.equal(await notes.answer(true), "check", "six minutes later")
  await ana.signIn()
  assert.equal(await notes.answer(true), "check", "after a new sign-in with GitHub")
  assert.equal(await notes.answer(false), "denied", "no passkey is needed to deny")

  const phone = await person("ana")
  assert.equal((await phone.use(key)).status, 200)
  assert.equal(await notes.answer(true), "check", "after a passkey in another browser")
  assert.equal((await ana.use(key)).status, 200)
  assert.deepEqual([await notes.answer(true), await notes.answer(true)], ["done", "done"], "one passkey covers several")
  assert.equal(notes.online.calls.length, 3)
})

test("connecting a service needs a recent passkey, and nothing leaves before it", async context => {
  const lou = await person("lou"), key = device(), { requests } = goOnline("lou.example")
  assert.equal(await start(lou, "lou.example"), "add", "with GitHub alone")
  await lou.add(key)
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.equal(await start(lou, "lou.example"), "check", "six minutes after making a passkey")
  assert.deepEqual([requests, (await lou.ask("/api/services")).services], [[], []])
  await lou.use(key)
  const notes = await connect(lou, "lou.example")

  const { 0: { id } } = await lou.ask("/api/auth/passkey/list-user-passkeys")
  await lou.ask("/api/auth/passkey/delete-passkey", { id })
  context.mock.timers.tick(6 * 60_000)
  assert.deepEqual([await start(lou, "lou.example"), await notes.answer(true), await notes.allow("one"), await notes.allow("all")], ["add", "add", "add", "add"], "without a passkey again")
  assert.equal(await notes.answer(false), "denied")
  assert.deepEqual(notes.online.calls, [])
})

/** Where an answer of Better Auth sends an assistant: back with a code, back with an error, or to its page. */
const landed = ({ location, url }: { location?: string | null; url?: string }) => {
  const to = new URL(location ?? url!, origin)
  return to.searchParams.has("code") ? "in" : to.searchParams.get("error") ?? (to.pathname === "/oauth" ? "page" : to.pathname)
}

/** An assistant that asks the person for these permissions. `consent` answers it, as the page does, and tells what came of it. */
async function assistant({ ask }: Person, scope: string) {
  const redirect = "https://chat.example/callback"
  const client = (await ask("/api/auth/oauth2/register", { client_name: "Chat", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] })).client_id
  const verifier = randomBytes(32).toString("base64url"), resource = `${origin}/mcp`
  const asked = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: redirect, state: "state", scope, resource, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })
  /** Signs in again in a browser of this person: `in` when it gets its access at once, or `page`. */
  const again = async (browser = ask, more = "") => landed(await browser(`/api/auth/oauth2/authorize?${asked}${more}`))
  const consent = async (body: object = { accept: true }) => {
    const { location } = await ask(`/api/auth/oauth2/authorize?${asked}`)
    const { passkey, code, url } = await ask("/api/auth/oauth2/consent", { ...body, oauth_query: new URL(location!, origin).search.slice(1) })
    return passkey ? [passkey, code] : new URL(url).searchParams.get("error") ?? "done"
  }
  /** Signs in and keeps its access, to call the tools of Everyplace. Without a tool, it gets their names. */
  const connect = async () => {
    const { location } = await ask(`/api/auth/oauth2/authorize?${asked}`)
    const body = new URLSearchParams({ grant_type: "authorization_code", client_id: client, redirect_uri: redirect, resource, code_verifier: verifier, code: new URL(location!).searchParams.get("code")! })
    const { access_token } = await (await app.request(`${origin}/api/auth/oauth2/token`, { method: "POST", body })).json()
    return async (tool?: string, input: object = {}) => {
      const response = await app.request(resource, {
        method: "POST", headers: { "authorization": `Bearer ${access_token}`, "content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: tool ? "tools/call" : "tools/list", params: tool ? { name: tool, arguments: input } : {} }),
      })
      const { result } = await response.json()
      return tool ? JSON.parse(result.content[0].text) : result.tools.map(({ name }: { name: string }) => name)
    }
  }
  const kept = () => sqlite.prepare("SELECT id, scopes FROM oauth_consent WHERE client_id = ?").get(client) as { id: string; scopes: string } | undefined
  return { asked, again, consent, connect, scopes: () => JSON.parse(JSON.parse(kept()?.scopes ?? '"[]"')) as string[], widen: async (scopes: string[]) => (await ask("/api/auth/oauth2/update-consent", { id: kept()!.id, update: { scopes } })).code }
}

test("an assistant that may ask for changes needs a recent passkey, now and when it is allowed later", async context => {
  const max = await person("max"), key = device()
  for (const scope of ["openid services:write", "services:write"]) {
    const chat = await assistant(max, scope)
    assert.deepEqual([await chat.consent(), chat.scopes()], [["add", "PASSKEY_CHECK_NEEDED"], []], scope)
    assert.equal(await chat.consent({ accept: false }), "access_denied", "no passkey is needed to refuse")
  }
  const chat = await assistant(max, "openid services:write")
  assert.equal(await chat.consent({ accept: true, scope: "openid" }), "done", "the person keeps the permission")
  assert.equal(await chat.widen(["openid", "services:write"]), "PASSKEY_CHECK_NEEDED")
  assert.deepEqual(chat.scopes(), ["openid"])

  await max.add(key)
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.deepEqual(await chat.consent(), ["check", "PASSKEY_CHECK_NEEDED"])
  assert.equal(await chat.widen(["openid", "services:write"]), "PASSKEY_CHECK_NEEDED")
  assert.deepEqual(chat.scopes(), ["openid"])

  await max.use(key)
  assert.equal(await chat.widen(["openid", "services:write"]), undefined)
  assert.deepEqual(chat.scopes(), ["openid", "services:write"])
  context.mock.timers.tick(6 * 60_000)
  assert.equal(await chat.widen(["openid"]), undefined, "taking it back needs none")
  await max.use(key)
  assert.equal(await chat.consent(), "done")
  assert.deepEqual(chat.scopes(), ["openid", "services:write"])
})

test("an assistant that the person lets ask for changes asks for one, and it runs once after a passkey", async context => {
  const zoe = await person("zoe"), key = device()
  await zoe.add(key)
  const notes = await connect(zoe, "zoe.example")
  const chat = await assistant(zoe, "openid offline_access services:write")
  assert.equal(await chat.consent(), "done")
  const call = await chat.connect(), change = { service: notes.id, tool: "add_note", input: { title: "Milk" } }
  const asks = async (client = call) => (await client()).filter((name: string) => name === "write_service" || name === "check_approval")
  assert.deepEqual(await asks(), ["write_service", "check_approval"])

  const { approval } = await call("write_service", change), page = `/api/services/approvals/${approval}`
  assert.deepEqual([(await call("check_approval", { approval })).status, notes.online.calls], ["waiting", []])
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.equal((await zoe.ask(page, { approve: true })).data.passkey, "check")
  await zoe.use(key)
  assert.equal((await zoe.ask(page, { approve: true })).status, "done")
  await zoe.ask(page, { approve: true })
  assert.equal((await call("check_approval", { approval })).status, "done")
  assert.deepEqual(notes.online.calls, [{ tool: "add_note", input: change.input }])

  chat.asked.set("scope", "openid offline_access")
  assert.deepEqual(await asks(await chat.connect()), [], "an access that does not include changes")
  chat.asked.set("prompt", "consent")
  assert.equal(await chat.consent(), "done")
  assert.deepEqual(await asks(), [], "the access from before keeps nothing that the person took away")
})

test("an assistant that asks for nothing in online services connects as before, until the person has one", async context => {
  const eli = await person("eli"), key = device()
  const library = await assistant(eli, "openid")
  assert.equal(await library.consent(), "done", "without a passkey")
  assert.equal(await library.widen(["openid"]), undefined)

  await eli.add(key)
  goOnline("unfinished.example")
  assert.match(await start(eli, "unfinished.example"), /^https:/)
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.equal(await (await assistant(eli, "openid")).consent(), "done", "an unfinished sign-in is not a connected service")
  await eli.use(key)
  await connect(eli, "eli.example")
  context.mock.timers.tick(6 * 60_000)
  const reader = await assistant(eli, "openid")
  assert.deepEqual([await reader.consent(), reader.scopes()], [["check", "PASSKEY_CHECK_NEEDED"], []])
  await eli.use(key)
  assert.equal(await reader.consent(), "done")
  await eli.ask("/api/services", undefined, "DELETE")
  context.mock.timers.tick(6 * 60_000)
  assert.equal(await (await assistant(eli, "openid")).consent(), "done", "without services again")
})

test("a computer that syncs everything needs a recent passkey once the person has services", async context => {
  const lea = await person("lea"), key = device(), { user } = await lea.ask("/api/auth/get-session")
  const workspaceId = (await createWorkspace(db, user.id, "Work")).id
  /** A computer asks to join, and the person approves it. Answers what they have to do with a passkey first, or what the computer got. */
  const pair = async (skillsOnly: boolean) => {
    const code = await lea.ask("/api/auth/device/code", { client_id: DEVICE_CLIENT_ID })
    await lea.ask(`/api/auth/device?user_code=${code.user_code}`)
    const { data } = await lea.ask("/api/device/approve", { userCode: code.user_code, workspaceId, skillsOnly })
    const paired = await claimDevice(pairing, testKeys(pairing), code.device_code, "Laptop")
    if (data) assert.deepEqual(paired, { pending: true })
    return data?.passkey ?? paired
  }
  const scope = async (machineId: string, skillsOnly: boolean) => {
    const { status, data } = await lea.ask(`/api/workspaces/${workspaceId}/machines/${machineId}`, { skillsOnly }, "PATCH")
    return data?.passkey ?? status
  }
  const before = await pair(false)
  assert.equal(before.skillsOnly, false, "without services")
  assert.deepEqual([await scope(before.machineId, true), await scope(before.machineId, false)], [200, 200], "without services")

  await lea.add(key)
  await connect(lea, "lea.example")
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.equal(await pair(false), "check")
  const { machineId, skillsOnly } = await pair(true)
  assert.equal(skillsOnly, true, "a computer that syncs skills only needs none")
  const kept = () => sqlite.prepare("SELECT skills_only FROM machines WHERE id = ?").get(machineId)!.skills_only
  assert.deepEqual([await scope(machineId, false), kept()], ["check", 1])
  const byAgent = (skillsOnly: boolean) => operations.find(({ name }) => name === "everyplace.sync-scope")!.run({ id: workspaceId, machineId, skillsOnly },
    { app: { access: { via: "console" }, user: { id: "console-lea", email: "lea@people.test", emailVerified: true }, event: {} } } as never)
  await assert.rejects(async () => byAgent(false), /needs a passkey.*settings of the computer/)
  await byAgent(true)
  assert.equal(kept(), 1)

  everyplace.services = "off"
  assert.equal((await pair(false)).skillsOnly, false, "while services are off")
  everyplace.services = "on"
  await lea.use(key)
  assert.equal((await pair(false)).skillsOnly, false)
  assert.deepEqual([await scope(machineId, false), kept()], [200, 0])
})

test("an assistant that the person already allowed shows its page again, unless they used their passkey in the last minutes", async context => {
  const mia = await person("mia"), key = device()
  await mia.add(key)
  const writer = await assistant(mia, "openid services:write"), reader = await assistant(mia, "openid")
  assert.deepEqual([await writer.consent(), await reader.consent()], ["done", "done"])
  assert.deepEqual([await writer.again(), await reader.again()], ["in", "in"])

  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.deepEqual([await writer.again(), await reader.again()], ["page", "in"], "only the one that may ask for changes")
  await mia.use(key)
  await connect(mia, "mia.example")
  context.mock.timers.tick(6 * 60_000)
  assert.deepEqual([await writer.again(), await reader.again()], ["page", "page"], "both, now that the person has a service")
  assert.equal(await reader.again(mia.ask, "&prompt=none"), "interaction_required", "one that cannot show a page")
  const { location } = await mia.ask(`/api/auth/oauth2/authorize?${reader.asked}`), oauth_query = new URL(location!, origin).search.slice(1)
  const press = () => mia.ask("/api/auth/oauth2/consent", { accept: true, oauth_query })
  assert.equal((await press()).code, "PASSKEY_CHECK_NEEDED")
  await mia.use(key)
  assert.equal(landed(await press()), "in", "after the passkey, on the same page")
  assert.deepEqual([await writer.again(), await reader.again()], ["in", "in"])
})

test("every way to sign in ends at the page of the assistant without a recent passkey", async context => {
  const noa = await person("noa"), key = device()
  await noa.add(key)
  const chat = await assistant(noa, "openid services:write")
  await chat.consent()
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  // The page of a browser without a session has a signed request, and every sign-in there sends it along.
  const { headers } = await app.request(Object.assign(new Request(`${origin}/api/auth/oauth2/authorize?${chat.asked}`), { ip: "192.0.2.1" }))
  const oauth_query = new URL(headers.get("location")!, origin).search.slice(1)
  for (const step of ["selected", "created"])
    assert.equal(landed(await noa.ask("/api/auth/oauth2/continue", { [step]: true, oauth_query })), "page", step)
  assert.equal(landed(await noa.ask("/api/auth/update-user", { name: "Noa", oauth_query })), "page", "a request that renews the session")

  const phone = await person("noa"), { url } = await phone.ask("/api/auth/sign-in/social", { provider: "github", callbackURL: "/", oauth_query })
  assert.equal(landed(await phone.ask(`/api/auth/callback/github?code=noa&state=${new URL(url).searchParams.get("state")}`)), "page", "with GitHub")
  const tablet = await person("noa"), options = await tablet.ask("/api/auth/passkey/generate-authenticate-options")
  assert.equal(landed(await tablet.ask("/api/auth/passkey/verify-authentication", { ...key.use(options), oauth_query })), "in", "with the passkey")
})

test("Everyplace is not a service of itself", async () => {
  const ivy = await person("ivy")
  await ivy.add(device())
  for (const host of ["everyplace.test", "EVERYPLACE.test.", "everyplace.test:8443"])
    assert.match((await ivy.ask("/api/services", { address: `https://${host}/mcp` })).message, /address of Everyplace itself/, host)
})

for (const how of ["one", "all"] as const) test(`allowing ${how === "one" ? "one tool" : "all that reads"} needs a recent passkey, and stopping needs none`, async context => {
  const fay = await person(`fay-${how}`), key = device()
  await fay.add(key)
  const notes = await connect(fay, `${how}.example`)
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  assert.deepEqual([await notes.allow(how), await notes.allowed()], ["check", false], "six minutes after making a passkey")
  await fay.use(key)
  assert.deepEqual([await notes.allow(how), await notes.allowed()], [200, true], "after using it")
  context.mock.timers.tick(6 * 60_000)
  assert.deepEqual([await notes.allow("stop"), await notes.allowed()], [200, false], "six minutes later")
})

test("a passkey of another account decides nothing for either account", async context => {
  const gil = await person("gil"), hal = await person("hal"), key = device(), other = device()
  await gil.add(key)
  await hal.add(other)
  const notes = await connect(gil, "gil.example"), theirs = await connect(hal, "hal.example")
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  const passkeys = (who: Person) => who.ask("/api/auth/passkey/list-user-passkeys"), { 0: { id } } = await passkeys(gil)
  const signedIn = async () => (await gil.ask("/api/auth/get-session")).user.name

  // Better Auth asks the browser only for passkeys of this account. This browser answers with another one anyway.
  assert.equal((await gil.ask("/api/auth/passkey/generate-authenticate-options")).allowCredentials.length, 1)
  const { status, code, message } = await gil.use(other)
  assert.deepEqual([status, code, await signedIn()], [403, "PASSKEY_OF_ANOTHER_ACCOUNT", "gil"])
  assert.match(message, /belongs to another account/)
  assert.deepEqual([await notes.answer(true), await notes.allow("one"), await notes.allow("all")], ["check", "check", "check"])
  assert.equal((await gil.ask("/api/auth/passkey/delete-passkey", { id })).code, "PASSKEY_CHECK_NEEDED")
  assert.deepEqual([await theirs.answer(true), await theirs.allow("one"), await theirs.allow("all")], ["check", "check", "check"])
  assert.deepEqual([notes.online.calls, theirs.online.calls, await notes.allowed(), await theirs.allowed()], [[], [], false, false])
  assert.ok((await passkeys(gil))[0] && (await passkeys(hal))[0])

  await gil.use(key)
  assert.equal(await notes.answer(true), "done", "their own passkey still works")
})

test("somebody who has a passkey uses it before they add, rename or remove one", async context => {
  const ben = await person("ben"), key = device()
  assert.equal((await ben.add(key)).status, 200)
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  const list = () => ben.ask("/api/auth/passkey/list-user-passkeys"), { 0: { id } } = await list()
  const remove = () => ben.ask("/api/auth/passkey/delete-passkey", { id }), rename = () => ben.ask("/api/auth/passkey/update-passkey", { id, name: "Old laptop" })
  for (const change of [() => ben.add(device()), rename, remove]) assert.equal((await change()).code, "PASSKEY_CHECK_NEEDED")
  assert.notEqual((await list())[0].name, "Old laptop")
  await ben.use(key)
  await rename()
  assert.equal((await list())[0].name, "Old laptop")
  await ben.add(device())
  await remove()
  const { 0: left, 1: more } = await list()
  assert.ok(left.id !== id && !more, "the first one made place for the new one")
})

test("removing a passkey ends what the other browsers of the account checked, and keeps its own check", async () => {
  const ira = await person("ira"), key = device(), other = device()
  const joe = await person("joe")
  await joe.add(device())
  const theirs = await connect(joe, "joe.example")
  await ira.add(key)
  await ira.add(other)
  const notes = await connect(ira, "ira.example"), phone = await person("ira")
  await phone.use(other)
  const phoneChange = async () => (await phone.ask("/api/auth/passkey/update-passkey", { id: kept.id, name: "Phone" })).code
  const { 0: removed, 1: kept } = await ira.ask("/api/auth/passkey/list-user-passkeys")

  assert.equal((await ira.ask("/api/auth/passkey/delete-passkey", { id: "none" })).code, "PASSKEY_NOT_FOUND")
  assert.equal(await phoneChange(), undefined, "a removal that failed changes nothing")
  assert.equal((await ira.ask("/api/auth/passkey/delete-passkey", { id: removed.id })).code, undefined)
  assert.equal(await phoneChange(), "PASSKEY_CHECK_NEEDED")
  assert.equal(await notes.answer(true), "done", "the browser that removed it")
  assert.equal(await theirs.answer(true), "done", "another account")
})

test("a browser keeps one check, however often the person uses their passkey", async () => {
  const kim = await person("kim"), key = device()
  await kim.add(key)
  const { session } = await kim.ask("/api/auth/get-session")
  const kept = () => sqlite.prepare("SELECT count(*) AS checks FROM verification WHERE identifier = ?").get(`passkey-check:${session.id}`)!.checks
  await kim.add(device())
  await kim.add(device())
  assert.equal(kept(), 1)
})

test("while connected services are off, passkeys keep their checks and assistants connect without one", async context => {
  const eva = await person("eva"), key = device(), later = device()
  await eva.add(key)
  await connect(eva, "eva.example")
  everyplace.services = undefined
  context.after(() => { everyplace.services = "on" })
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  const chat = await assistant(eva, "openid")
  assert.deepEqual([await chat.consent(), await chat.again()], ["done", "in"])

  const list = () => eva.ask("/api/auth/passkey/list-user-passkeys"), { 0: { id } } = await list()
  const remove = () => eva.ask("/api/auth/passkey/delete-passkey", { id }), rename = () => eva.ask("/api/auth/passkey/update-passkey", { id, name: "Old laptop" })
  const changes = [() => eva.add(later), rename, remove]
  for (const change of changes) assert.equal((await change()).code, "PASSKEY_CHECK_NEEDED")
  await eva.signIn()
  for (const change of changes) assert.equal((await change()).code, "PASSKEY_CHECK_NEEDED", "GitHub is not a passkey")

  const fay = await person("fay"), theirs = device()
  assert.equal((await fay.add(theirs)).status, 200, "the first one needs only the session")
  assert.equal((await eva.use(theirs)).code, "PASSKEY_OF_ANOTHER_ACCOUNT")

  await eva.use(key)
  for (const change of changes) assert.equal((await change()).code, undefined)
  const { 0: left, 1: more } = await list()
  assert.ok(left.id !== id && !more)
})

test("a failed first registration counts as no passkey", async context => {
  const pat = await person("pat"), { requests } = goOnline("pat.example")
  sqlite.exec("CREATE TEMP TRIGGER fail_registration BEFORE INSERT ON passkey BEGIN SELECT RAISE(ABORT, 'registration failed'); END")
  context.after(() => { sqlite.exec("DROP TRIGGER fail_registration") })
  assert.equal((await pat.add(device())).status, 500)
  assert.equal(await start(pat, "pat.example"), "add")
  assert.deepEqual(requests, [])
})

for (const services of ["on", undefined])
  test(`removing the last passkey signs other browsers out before they can replace it, with connected services ${services ?? "off"}`, async context => {
    everyplace.services = services
    context.after(() => { everyplace.services = "on" })
    const name = `sam-${services ?? "off"}`, sam = await person(name), key = device()
    await sam.add(key)
    const phone = await person(name), list = (browser: typeof sam) => browser.ask("/api/auth/passkey/list-user-passkeys")
    await phone.use(key)
    const { 0: { id } } = await list(sam)
    assert.equal((await sam.ask("/api/auth/passkey/delete-passkey", { id })).status, true)
    assert.equal((await list(phone)).code, "UNAUTHORIZED")
    assert.notEqual((await phone.add(device())).status, 200)
    assert.equal((await sam.add(device())).status, 200)
  })

test("overlapping checks keep one verification per session", async () => {
  const { keepPasskeyCheck } = await import("../server/utils/recent-passkey.ts")
  await Promise.all([keepPasskeyCheck(db, "overlap"), keepPasskeyCheck(db, "overlap")])
  assert.equal(sqlite.prepare("SELECT count(*) AS checks FROM verification WHERE identifier = 'passkey-check:overlap'").get()!.checks, 1)
})

/** Somebody who says that they lost their passkeys. */
const lost = ({ ask }: Person) => ask("/api/passkeys", undefined, "DELETE")
/** How many the answer lists. `ask` spreads a list into its numbers. */
const count = (answer: object) => Object.keys(answer).filter(key => /^\d+$/.test(key)).length
const passkeys = async ({ ask }: Person) => count(await ask("/api/auth/passkey/list-user-passkeys"))

test("somebody who lost their passkey signs in again and starts without it, and nothing that it let in stays", async context => {
  const una = await person("una"), key = device(), vic = await person("vic")
  await una.add(key)
  await vic.add(device())
  const notes = await connect(una, "una.example")
  await connect(vic, "vic.example")
  const chat = await assistant(una, "openid offline_access services:write")
  await chat.consent()
  const call = await chat.connect(), { approval } = await call("write_service", { service: notes.id, tool: "add_note", input: { title: "Milk" } })
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 })
  const { status, data } = await lost(una)
  assert.deepEqual([status, data, await passkeys(una)], [403, { signIn: true }, 1], "an old session")
  assert.equal((await una.ask("/api/services")).services.length, 1)

  const laptop = await person("una"), tablet = await person("una")
  await tablet.use(key)
  const answer = await lost(laptop)
  assert.deepEqual([answer.status, answer.unconfirmed, answer.failed], [200, [], []])
  assert.deepEqual([await passkeys(laptop), (await laptop.ask("/api/services")).services], [0, []])
  assert.equal((await laptop.ask(`/api/services/approvals/${approval}`)).status, 404)
  for (const browser of [una, tablet]) assert.equal((await browser.ask("/api/auth/passkey/list-user-passkeys")).code, "UNAUTHORIZED")
  await assert.rejects(call(), "the assistant")
  assert.deepEqual(count(await laptop.ask("/api/auth/oauth2/get-consents")), 0)
  assert.deepEqual(notes.online.calls, [])
  assert.deepEqual([await passkeys(vic), (await vic.ask("/api/services")).services.length], [1, 1], "another account")

  assert.equal(await start(laptop, "una.example"), "add")
  assert.notEqual((await laptop.use(key)).status, 200, "the lost passkey")
  assert.equal((await laptop.add(device())).status, 200)
  assert.match(await start(laptop, "una.example"), /^https:/)
})

test("an account keeps its passkeys while a service is still connected, and when they are the only way in", async context => {
  const wes = await person("wes"), key = device()
  await wes.add(key)
  await connect(wes, "wes.example")
  sqlite.exec("CREATE TEMP TRIGGER fail_disconnect BEFORE DELETE ON services BEGIN SELECT RAISE(ABORT, 'disconnect failed'); END")
  context.after(() => { sqlite.exec("DROP TRIGGER IF EXISTS fail_disconnect") })
  assert.deepEqual([(await lost(wes)).failed, await passkeys(wes)], [["wes.example"], 1])
  sqlite.exec("DROP TRIGGER fail_disconnect")
  assert.deepEqual([(await lost(wes)).failed, await passkeys(wes)], [[], 0])

  const xan = await person("xan"), { user } = await xan.ask("/api/auth/get-session")
  await xan.add(device())
  sqlite.prepare("DELETE FROM account WHERE user_id = ?").run(user.id)
  assert.deepEqual([(await lost(xan)).status, await passkeys(xan)], [409, 1])
})
