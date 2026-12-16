// Frozen check for connection setup (plan part 2, units C1 to C8). Run one unit with
// `node --test --test-name-pattern "setup C2" test/connection-setup.test.ts`.
// Gateway reads go only through `search` and `execute` with a script, so every gateway case that reads
// stays red until part 1 lands (schemas in search, `execute` without --code).
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
const { authServer, CALENDAR_READ_PATHS, CALENDAR_URL, CLIENT_ID, CLIENT_SECRET, filesContaining, mode, sandbox, snapshot } = harness as any

const GOOGLE_AUTH = /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/
type Result = { code: number | null; stdout: string; stderr: string }
const succeeded = (result: Result, what: string) => assert.equal(result.code, 0, `${what}: ${result.stdout}${result.stderr}`.slice(0, 600))
function refused(result: Result, what: string) {
  assert.equal(typeof result.code, "number", `${what} must exit by itself`)
  assert.notEqual(result.code, 0, `${what} must be refused`)
}
const expectedTable = (url: string) => ({ url, oauth: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, callback_url: "http://127.0.0.1/callback" } })
/** A computer with Google Calendar registered and signed in, its saved connection in the profile. */
function calendarBox(t: TestContext) {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  box.register("google_calendar", CALENDAR_URL)
  box.signIn("google_calendar")
  return box
}

// ---------------------------------------------------------------------------------------------
// Harness self-tests, green today.

test("setup harness: the fake authorization server issues a refresh token only with access_type=offline", async t => {
  const server = await authServer(t)
  const redirect = "http://127.0.0.1:9/callback/fixture"
  const authorize = (extra: Record<string, string>) => {
    const url = new URL(server.origin + "/authorize")
    for (const [key, value] of Object.entries({ response_type: "code", client_id: CLIENT_ID, redirect_uri: redirect, state: "s1", ...extra }))
      url.searchParams.set(key, value)
    return url.href
  }
  const online = new URL(await server.browse(authorize({})))
  const offline = new URL(await server.browse(authorize({ access_type: "offline", prompt: "consent" })))
  assert.equal(online.origin + online.pathname, redirect)
  assert.equal(online.searchParams.get("state"), "s1")
  const exchange = (code: string | null) => server.exchange({ grant_type: "authorization_code", code, redirect_uri: redirect })
  const plain = await exchange(online.searchParams.get("code"))
  assert.match(plain.access_token, /^at-/)
  assert.equal("refresh_token" in plain, false)
  const kept = await exchange(offline.searchParams.get("code"))
  assert.match(kept.refresh_token, /^rt-/)
  assert.equal((await exchange(offline.searchParams.get("code"))).error, "invalid_grant", "a code works once")
  assert.deepEqual(server.authorizations.map((entry: any) => [entry.access_type, entry.prompt]), [[undefined, undefined], ["offline", "consent"]])
  assert.equal(server.tokenRequests.length, 3)
})

test("setup harness: the fake codex logs its argv and stdin and answers add, list, login and the app-server", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t)
  box.useAuthServer(server)
  const add = ["mcp", "add", "google_calendar", "--url", CALENDAR_URL, "--oauth-client-id", CLIENT_ID, "--oauth-client-secret", CLIENT_SECRET]
  succeeded(await box.codex(add).result(), "fake mcp add")
  assert.deepEqual(box.readToml().mcp_servers.google_calendar, expectedTable(CALENDAR_URL))
  const listed = await box.codex(["mcp", "list", "--json"]).result()
  assert.deepEqual(JSON.parse(listed.stdout).map((row: any) => [row.name, row.auth_status]), [["google_calendar", "not_logged_in"]])

  const login = box.codex(["mcp", "login", "google_calendar", "--no-browser", "--scopes", "a,b"])
  const [printed] = await login.waitFor(GOOGLE_AUTH)
  await login.waitFor(/Callback URL \(input hidden\): /)
  const offline = new URL(printed)
  assert.equal(offline.searchParams.get("scope"), "a b")
  offline.searchParams.set("access_type", "offline")
  const location = await server.browse(offline.href)
  login.write(location + "\n")
  succeeded(await login.result(), "fake mcp login")
  assert.deepEqual(box.events("callback").map((entry: any) => entry.via), ["stdin"])
  assert.deepEqual(box.events("exchanged").map((entry: any) => entry.refresh), [true])
  assert.ok(box.entries().some((entry: any) => entry.stdin === location), "stdin is logged")
  const after = await box.codex(["mcp", "list", "--json"]).result()
  assert.equal(JSON.parse(after.stdout)[0].auth_status, "o_auth")

  const app = box.codex(["app-server"])
  app.write(JSON.stringify({ id: 1, method: "initialize", params: {} }) + "\n")
  app.write(JSON.stringify({ id: 2, method: "mcpServerStatus/list", params: {} }) + "\n")
  await app.waitFor(/"list_events"/)
  app.end()
  succeeded(await app.result(), "fake app-server")
  assert.deepEqual(box.argvs(), [add, ["mcp", "list", "--json"], ["mcp", "login", "google_calendar", "--no-browser", "--scopes", "a,b"], ["mcp", "list", "--json"], ["app-server"]])
})

// ---------------------------------------------------------------------------------------------
// C2 (+ C4 for the wiring): register a saved connection with private client settings.

// ---------------------------------------------------------------------------------------------
// C1 (+ C4 for the wiring): the grants store.

test("setup C1+C4: grant, list and revoke reads in a private grants file", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events", "get_event"]), "grant tools")
  assert.equal(mode(box.grantsFile), 0o600)
  const grants = box.grants()
  assert.ok("version" in grants)
  for (const key of Object.keys(grants)) assert.ok(["version", "reads", "prompts", "writes", "agentGrants"].includes(key), `unexpected key ${key}`)
  assert.deepEqual([...grants.reads].sort(), ["google_calendar.get_event", "google_calendar.list_events"])
  const listed = await box.cli(["connections", "grants"])
  succeeded(listed, "connections grants")
  assert.match(listed.stdout, /google_calendar\.list_events/)
  assert.match(listed.stdout, /google_calendar\.get_event/)
  succeeded(await box.cli(["connections", "revoke", "google_calendar", "get_event"]), "revoke a tool")
  assert.deepEqual(box.grants().reads, ["google_calendar.list_events"])
  assert.equal(filesContaining([box.data], CLIENT_SECRET).length, 0, "the secret never reaches grants")
})

test("setup C1+C4: --reads grants exactly the read-only tools", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "--reads"]), "grant --reads")
  assert.deepEqual([...box.grants().reads].sort(), [...CALENDAR_READ_PATHS].sort())
  assert.deepEqual(box.grants().writes ?? {}, {})
})

test("setup C1+C4: a write grant pins the endpoint and match, and revoke removes it", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  const granted = await box.cli(["connections", "grant", "google_calendar.create_event", "--write", "--match", '{"calendarId":"primary"}'])
  succeeded(granted, "grant --write")
  assert.deepEqual(box.grants().writes, { "google_calendar.create_event": { endpoint: CALENDAR_URL, match: { calendarId: "primary" } } })
  assert.equal(box.grants().reads?.includes("google_calendar.create_event") ?? false, false)
  succeeded(await box.cli(["connections", "revoke", "google_calendar.create_event", "--write"]), "revoke --write")
  assert.deepEqual(box.grants().writes, {})
})

test("setup C1+C4: grants import converts a launcher line", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  const writes = { "google_calendar.create_event": { endpoint: CALENDAR_URL, match: { calendarId: "primary" } } }
  const writesFile = join(box.root, "writes.json")
  writeFileSync(writesFile, JSON.stringify(writes), { mode: 0o600 })
  succeeded(await box.cli(["connections", "grants", "import", "--", "--codex-home", box.codexHome, "--allow", "google_calendar.list_events",
    "--prompt", "google_calendar.list_calendars", "--writes-from", writesFile]), "grants import")
  const grants = box.grants()
  assert.deepEqual(grants.reads, ["google_calendar.list_events"])
  assert.deepEqual(grants.prompts, ["google_calendar.list_calendars"])
  assert.deepEqual(grants.writes, writes)
  assert.equal(mode(box.grantsFile), 0o600)
})

test("setup C1+C4: grant refuses under EVERYPLACE_GATEWAY=1 and leaves the grants file byte for byte", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant outside a gateway")
  const before = snapshot(join(box.data, "gateway"))
  refused(await box.cli(["connections", "grant", "google_calendar", "--reads"], { env: { EVERYPLACE_GATEWAY: "1" } }), "grant inside a gateway")
  refused(await box.cli(["connections", "grant", "google_calendar.create_event", "--write", "--match", '{"calendarId":"primary"}'],
    { env: { EVERYPLACE_GATEWAY: "1" } }), "write grant inside a gateway")
  assert.deepEqual(snapshot(join(box.data, "gateway")), before)
})

// ---------------------------------------------------------------------------------------------
// C3 (+ C4 for the wiring): headless sign-in.

// ---------------------------------------------------------------------------------------------
// C4: the gateway reads grants from the file, reloads them, and names missing setup steps in search.

// ---------------------------------------------------------------------------------------------
// C5: agents may request access, never grant it.

// ---------------------------------------------------------------------------------------------
// C6 (+ C4 for the wiring): the probe and the next step.

// ---------------------------------------------------------------------------------------------
// C7: one launcher for every profile, and a gateway that refuses grants it cannot read.

// ---------------------------------------------------------------------------------------------
// C8: the skill message and the restored skill.
