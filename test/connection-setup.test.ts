// Frozen check for connection setup (plan part 2, units C1 to C8). Run one unit with
// `node --test --test-name-pattern "setup C2" test/connection-setup.test.ts`.
// Gateway reads go only through `search` and `execute` with a script, so every gateway case that reads
// stays red until part 1 lands (schemas in search, `execute` without --code).
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
// @ts-expect-error plain JavaScript package
import { registrationKeys, setupCommand } from "../cli/src/connection-state.mjs"
// @ts-expect-error plain JavaScript package
import { containsSecret } from "../cli/src/redaction.mjs"

const {
  authServer, CALENDAR_READ_PATHS, CALENDAR_TOOLS, CALENDAR_URL, CLIENT_ID, CLIENT_SECRET, filesContaining, gateway, GMAIL_URL,
  mode, realCodex, sandbox, sentinel, sha256, snapshot, text,
} = harness as any

const repo = fileURLToPath(new URL("..", import.meta.url))
const DRIVE_URL = "https://drivemcp.googleapis.com/mcp/v1"
const NOTION_URL = "https://mcp.notion.com/mcp"
const LINEAR_URL = "https://mcp.linear.app/mcp"
const GOOGLE_AUTH = /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/
const LOCAL_AUTH = /http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+/
const CALLBACK = /^http:\/\/127\.0\.0\.1\/callback(\/[A-Za-z0-9_-]+)?$/
const COMMAND = /^everyplace connections (check|(add|login|grant) [a-z0-9_-]+(\.[a-z0-9_-]+)?( --[a-z-]+( [a-z0-9_,.-]+)?)*)$/
const GITHUB_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type Result = { code: number | null; stdout: string; stderr: string }
const succeeded = (result: Result, what: string) => assert.equal(result.code, 0, `${what}: ${result.stdout}${result.stderr}`.slice(0, 600))
function refused(result: Result, what: string) {
  assert.equal(typeof result.code, "number", `${what} must exit by itself`)
  assert.notEqual(result.code, 0, `${what} must be refused`)
}
const noUrls = (lines: string[]) => {
  for (const line of lines) assert.doesNotMatch(line, /https?:/, "gateway replies never carry URLs")
}
const isError = (reply: any) => reply.error !== undefined || reply.result?.isError === true

/** A client secret file the user owns, mode 0600 unless told otherwise. */
function secretFile(box: any, fileMode = 0o600) {
  const file = join(box.root, "client-secret.txt")
  writeFileSync(file, CLIENT_SECRET + "\n", { mode: fileMode })
  chmodSync(file, fileMode)
  return file
}
const addArgs = (name: string, file: string, ...extra: string[]) =>
  ["connections", "add", name, "--client-id", CLIENT_ID, "--client-secret-file", file, ...extra]

/** The table as Codex writes it, with the random callback suffix normalised after checking its shape. */
function normalised(table: any) {
  assert.match(table?.oauth?.callback_url ?? "", CALLBACK)
  return { ...table, oauth: { ...table.oauth, callback_url: "http://127.0.0.1/callback" } }
}
const expectedTable = (url: string) => ({ url, oauth: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, callback_url: "http://127.0.0.1/callback" } })
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

/** A computer with Google Calendar registered and signed in, its saved connection in the profile. */
function calendarBox(t: TestContext) {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  box.register("google_calendar", CALENDAR_URL)
  box.signIn("google_calendar")
  return box
}
const loginArgv = (box: any) => box.argvs().filter((argv: string[]) => argv[0] === "mcp" && argv[1] === "login")
const scopesOf = (argv: string[]) => argv[argv.indexOf("--scopes") + 1]
const searchPaths = (entries: any[]) => entries.map(entry => entry.path)
const scriptJson = (reply: any) => JSON.parse(text(reply))

// ---------------------------------------------------------------------------------------------
// Harness self-tests, green today.

describe("connection setup", { concurrency: 4 }, () => {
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

test("setup C2+C4: add writes the Codex table with the secret once, private, and nowhere else", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  const result = await box.cli(addArgs("google_calendar", secretFile(box)))
  succeeded(result, "connections add")
  const table = box.readToml().mcp_servers.google_calendar
  assert.deepEqual(normalised(table), expectedTable(CALENDAR_URL))
  assert.equal(occurrences(readFileSync(box.config, "utf8"), CLIENT_SECRET), 1)
  assert.equal(mode(box.config), 0o600)
  assert.equal(mode(box.codexHome), 0o700)
  assert.equal(result.stdout.includes(CLIENT_SECRET) || result.stderr.includes(CLIENT_SECRET), false, "never printed")
  assert.deepEqual(filesContaining([box.home, box.data, box.bin], CLIENT_SECRET), [box.config], "one copy, in config.toml only")
  assert.equal(box.argvs().some((argv: string[]) => argv.some(arg => arg.includes(CLIENT_SECRET))), false, "never in argv")
})

test("setup C2+C4: add adopts a server already registered with the same URL under its key", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "gmail", url: GMAIL_URL }])
  box.writeConfig(`[mcp_servers.google_gmail]\nurl = "${GMAIL_URL}"\n`)
  const result = await box.cli(addArgs("gmail", secretFile(box)))
  succeeded(result, "connections add")
  const servers = box.readToml().mcp_servers
  assert.deepEqual(Object.keys(servers), ["google_gmail"], "never renamed or duplicated")
  assert.equal(servers.google_gmail.url, GMAIL_URL)
  assert.equal(servers.google_gmail.oauth?.client_id, CLIENT_ID)
  assert.match(result.stdout, /google_gmail/)
})

test("setup C2+C4: add takes --as and reuses a client with --client-from", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }, { name: "google_gmail", url: GMAIL_URL }])
  succeeded(await box.cli(addArgs("google_calendar", secretFile(box), "--as", "cal")), "add --as")
  const reused = await box.cli(["connections", "add", "google_gmail", "--client-from", "cal"])
  succeeded(reused, "add --client-from")
  const servers = box.readToml().mcp_servers
  assert.deepEqual(Object.keys(servers).sort(), ["cal", "google_gmail"])
  assert.deepEqual(normalised(servers.cal), expectedTable(CALENDAR_URL))
  assert.deepEqual(normalised(servers.google_gmail), expectedTable(GMAIL_URL))
  assert.equal(reused.stdout.includes(CLIENT_SECRET) || reused.stderr.includes(CLIENT_SECRET), false)
  assert.equal(box.argvs().some((argv: string[]) => argv.some(arg => arg.includes(CLIENT_SECRET))), false)
})

test("setup C2+C4: add refuses a symlinked config, a home inside a checkout, a loose secret file and a secret in argv", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  const file = secretFile(box)
  const elsewhere = join(box.root, "elsewhere.toml")
  writeFileSync(elsewhere, "# not Codex's\n", { mode: 0o600 })
  symlinkSync(elsewhere, box.config)
  const linked = await box.cli(addArgs("google_calendar", file))
  refused(linked, "add through a symlinked config.toml")
  assert.equal(readFileSync(elsewhere, "utf8"), "# not Codex's\n")
  rmSync(box.config)

  const checkout = join(box.root, "checkout")
  mkdirSync(checkout)
  assert.equal(spawnSync("git", ["init", "-q", checkout], { env: box.env }).status, 0)
  const inside = join(checkout, ".codex")
  mkdirSync(inside, { mode: 0o700 })
  const nested = await box.cli(addArgs("google_calendar", file), { env: { CODEX_HOME: inside } })
  refused(nested, "add into a Codex home inside a checkout")
  assert.equal(existsSync(join(inside, "config.toml")), false)

  chmodSync(file, 0o644)
  refused(await box.cli(addArgs("google_calendar", file)), "add with a 0644 secret file")
  chmodSync(file, 0o600)
  const inline = await box.cli(["connections", "add", "google_calendar", "--client-id", CLIENT_ID, "--client-secret", CLIENT_SECRET])
  refused(inline, "add with the secret in argv")
  assert.equal(existsSync(box.config), false, "nothing written by a refusal")
  for (const result of [linked, nested, inline]) assert.equal((result.stdout + result.stderr).includes(CLIENT_SECRET), false)

  succeeded(await box.cli(addArgs("google_calendar", file)), "the same add once the problems are gone")
  assert.deepEqual(normalised(box.readToml().mcp_servers.google_calendar), expectedTable(CALENDAR_URL))
})

test("setup C2+C4: add refuses under EVERYPLACE_GATEWAY=1", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  const file = secretFile(box)
  refused(await box.cli(addArgs("google_calendar", file), { env: { EVERYPLACE_GATEWAY: "1" } }), "add from inside a gateway")
  assert.equal(existsSync(box.config), false)
  succeeded(await box.cli(addArgs("google_calendar", file)), "the same add outside a gateway")
})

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

test("setup C3+C4: login asks Google for offline access and hands one validated callback to Codex", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t)
  box.useAuthServer(server)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  box.register("google_calendar", CALENDAR_URL)
  utimesSync(join(box.codexHome, "config.toml"), 1, 1)
  const login = box.startCli(["connections", "login", "google_calendar"])
  const [printed] = await login.waitFor(GOOGLE_AUTH)
  const original = new URL(box.events("login-url")[0].url)
  const shown = new URL(printed)
  assert.equal(shown.origin + shown.pathname, original.origin + original.pathname)
  assert.equal(shown.searchParams.get("access_type"), "offline")
  assert.equal(shown.searchParams.get("prompt"), "consent")
  const rest = [...shown.searchParams].filter(([key]) => key !== "access_type" && key !== "prompt")
  assert.deepEqual(rest.sort(), [...original.searchParams].sort(), "redirect_uri, client_id, scope and state unchanged")
  const argv = loginArgv(box)
  assert.equal(argv.length, 1)
  assert.deepEqual(argv[0].slice(0, 5), ["mcp", "login", "google_calendar", "--no-browser", "--scopes"])
  assert.equal(argv[0].length, 6)
  assert.ok(scopesOf(argv[0]).length > 0)

  const location = await server.browse(printed)
  const code = new URL(location).searchParams.get("code")!
  assert.deepEqual([server.authorizations[0].access_type, server.authorizations[0].prompt], ["offline", "consent"])
  login.write(location + "\n")
  const result = await login.result()
  succeeded(result, "connections login")
  assert.ok(statSync(join(box.codexHome, "config.toml")).mtimeMs > 1000, "running gateways see the new sign-in")
  assert.equal(box.events("callback").length, 1, "the callback arrived exactly once")
  assert.deepEqual([...box.events("bad-callback"), ...box.events("late-callback")], [])
  assert.deepEqual(box.events("exchanged").map((entry: any) => entry.refresh), [true], "Google returned a refresh token")
  assert.deepEqual(server.tokenRequests.map((form: any) => form.grant_type), ["authorization_code"])
  assert.equal(result.stdout.includes(code) || result.stderr.includes(code), false, "the callback is never printed")
  assert.deepEqual(filesContaining([box.data, box.codexHome, box.home], code), [], "the callback is never stored")
})

test("setup C3+C4: login refuses a callback with the wrong state, host, port or path and it reaches nothing", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t)
  box.useAuthServer(server)
  box.register("google_calendar", CALENDAR_URL)
  const variants: [string, (redirect: URL, state: string, marker: string) => Promise<{ url: string; hits?: string[] }>][] = [
    ["state", async (redirect, _state, marker) => ({ url: `${redirect.href}?code=${marker}&state=forged` })],
    ["host", async (redirect, state, marker) => {
      const trap = await sentinel(t, "127.0.0.2", Number(redirect.port))
      return { url: `http://127.0.0.2:${trap.port}${redirect.pathname}?code=${marker}&state=${state}`, hits: trap.hits }
    }],
    ["port", async (redirect, state, marker) => {
      const trap = await sentinel(t)
      return { url: `http://127.0.0.1:${trap.port}${redirect.pathname}?code=${marker}&state=${state}`, hits: trap.hits }
    }],
    ["path", async (redirect, state, marker) => ({ url: `${redirect.origin}/callback/elsewhere?code=${marker}&state=${state}` })],
  ]
  for (const [name, forge] of variants) {
    const login = box.startCli(["connections", "login", "google_calendar"])
    const [printed] = await login.waitFor(GOOGLE_AUTH)
    const shown = new URL(printed)
    const marker = `code-forged-${name}`
    const { url, hits } = await forge(new URL(shown.searchParams.get("redirect_uri")!), shown.searchParams.get("state")!, marker)
    login.write(url + "\n")
    await Promise.race([login.exited, delay(1_500)])
    login.end()
    const result = await login.result(8_000)
    assert.notEqual(result.code, 0, `a wrong ${name} must not sign in`)
    assert.deepEqual(hits ?? [], [], `a wrong ${name} reached a listener`)
    assert.equal(result.stdout.includes(marker) || result.stderr.includes(marker), false)
    assert.deepEqual(filesContaining([box.data, box.codexHome, box.home], marker), [], `a wrong ${name} was stored`)
  }
  assert.deepEqual([...box.events("http"), ...box.events("bad-callback"), ...box.events("callback")], [], "nothing was handed to Codex")
  assert.deepEqual(server.tokenRequests, [])
})

test("setup C3+C4: login says when a sign-in was cancelled or refused", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const answers: [string, (redirect: URL, state: string) => string | undefined, RegExp][] = [
    ["cancelled", () => undefined, /^Sign-in cancelled\. Nothing was sent\.$/m],
    ["refused", (redirect, state) => `${redirect.href}?error=access_denied&state=${state}`,
      /^The sign-in was refused, so nothing was saved\. Run the command again to retry\.$/m],
  ]
  for (const [name, answer, message] of answers) {
    const login = box.startCli(["connections", "login", "google_calendar"])
    const [printed] = await login.waitFor(GOOGLE_AUTH)
    const shown = new URL(printed)
    const pasted = answer(new URL(shown.searchParams.get("redirect_uri")!), shown.searchParams.get("state")!)
    if (pasted) login.write(pasted + "\n")
    else login.end()
    const result = await login.result(8_000)
    assert.notEqual(result.code, 0, name)
    assert.match(result.stderr, message, name)
    assert.doesNotMatch(result.stdout + result.stderr, /access_denied|does not match/, name)
  }
  assert.deepEqual([...box.events("http"), ...box.events("bad-callback"), ...box.events("callback")], [], "nothing was handed to Codex")
})

test("setup C3+C4: login leaves other services' URLs unchanged and passes --scopes through", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t)
  box.useAuthServer(server)
  box.connections([{ name: "notion", url: NOTION_URL }])
  box.register("notion", NOTION_URL)
  const login = box.startCli(["connections", "login", "notion", "--scopes", "a,b"])
  const [printed] = await login.waitFor(LOCAL_AUTH)
  assert.equal(printed, box.events("login-url")[0].url, "nothing appended outside accounts.google.com")
  assert.deepEqual(loginArgv(box), [["mcp", "login", "notion", "--no-browser", "--scopes", "a,b"]])
  login.write(await server.browse(printed) + "\n")
  succeeded(await login.result(), "connections login notion")
  assert.equal(box.events("callback").length, 1)
  assert.deepEqual(box.events("exchanged").map((entry: any) => entry.refresh), [false])
  assert.equal(server.authorizations[0].access_type, undefined)
})

test("setup C3+C4: login maps --access and --write to scopes, read by default", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const scopes = async (...flags: string[]) => {
    const login = box.startCli(["connections", "login", "google_calendar", ...flags])
    await login.waitFor(GOOGLE_AUTH)
    login.child.kill("SIGKILL")
    await login.exited
    return new Set<string>(scopesOf(loginArgv(box).at(-1)).split(","))
  }
  const preset = await scopes()
  const read = await scopes("--access", "read")
  const metadata = await scopes("--access", "metadata")
  const write = await scopes("--write", "create_event")
  assert.deepEqual(preset, read, "read is the default")
  assert.notDeepEqual(metadata, read)
  for (const scope of read) assert.ok(write.has(scope), "a write keeps the read scopes")
  assert.ok(write.size > read.size, "a write adds a scope")
})

test("setup C3+C4: a write with --access metadata asks for no read scope", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const scopes = async (...flags: string[]) => {
    const login = box.startCli(["connections", "login", "google_calendar", ...flags])
    await login.waitFor(GOOGLE_AUTH)
    login.child.kill("SIGKILL")
    await login.exited
    return new Set<string>(scopesOf(loginArgv(box).at(-1)).split(","))
  }
  const metadata = await scopes("--access", "metadata")
  const read = await scopes("--access", "read")
  const written = await scopes("--access", "metadata", "--write", "create_event")
  for (const scope of metadata) assert.ok(written.has(scope), "the metadata scopes stay")
  for (const scope of read) if (!metadata.has(scope)) assert.ok(!written.has(scope), "no read scope beyond the metadata ones")
  assert.ok(written.size > metadata.size, "the write adds its scope")
})

test("setup C3+C4: login refuses under EVERYPLACE_GATEWAY=1", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  refused(await box.cli(["connections", "login", "google_calendar"], { env: { EVERYPLACE_GATEWAY: "1" } }), "login inside a gateway")
  assert.deepEqual(loginArgv(box), [], "Codex was never asked to sign in")
  const login = box.startCli(["connections", "login", "google_calendar"])
  await login.waitFor(GOOGLE_AUTH)
  login.child.kill("SIGKILL")
  await login.exited
})

test("setup C2+C3+C4: real codex writes the same table and signs in against the fake authorization server", { timeout: 90_000 }, async t => {
  const codex = realCodex()
  if (!codex) {
    t.skip("codex is not on PATH")
    return
  }
  const reference = sandbox(t, { codex })
  const added = await reference.codex(["mcp", "add", "google_calendar", "--url", CALENDAR_URL, "--oauth-client-id", CLIENT_ID, "--oauth-client-secret", CLIENT_SECRET]).result(30_000)
  succeeded(added, "real codex mcp add")

  const box = sandbox(t, { codex })
  const server = await authServer(t)
  box.writeConfig('mcp_oauth_credentials_store = "file"\n')
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }, { name: "fixture", url: server.origin + "/mcp" }])
  const file = secretFile(box)
  succeeded(await box.cli(addArgs("google_calendar", file)), "connections add google_calendar")
  assert.deepEqual(normalised(box.readToml().mcp_servers.google_calendar), normalised(reference.readToml().mcp_servers.google_calendar),
    "the TOML equals what real Codex writes")
  assert.equal(mode(box.config), mode(reference.config))

  succeeded(await box.cli(addArgs("fixture", file)), "connections add fixture")
  const login = box.startCli(["connections", "login", "fixture", "--scopes", "mcp"])
  const [printed] = await login.waitFor(LOCAL_AUTH, 30_000)
  assert.equal(new URL(printed).searchParams.get("access_type"), null, "nothing appended outside accounts.google.com")
  login.write(await server.browse(printed) + "\n")
  const result = await login.result(30_000)
  succeeded(result, "connections login fixture with real codex")
  assert.equal((result.stdout + result.stderr).includes(CLIENT_SECRET), false)
  assert.equal(server.tokenRequests.filter((form: any) => form.grant_type === "authorization_code").length, 1)
  const listed = await box.codex(["mcp", "list", "--json"]).result(30_000)
  assert.equal(JSON.parse(listed.stdout).find((row: any) => row.name === "fixture")?.auth_status, "o_auth")
})

// ---------------------------------------------------------------------------------------------
// C4: the gateway reads grants from the file, reloads them, and names missing setup steps in search.

test("setup C4: --grants-from unions with --allow and reloads on grant and revoke", { timeout: 40_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant list_events")
  const gw = box.gateway(["--grants-from", box.grantsFile, "--allow", "google_calendar.get_event"])
  const tools = (await gw.tools()).map((tool: any) => tool.name)
  assert.ok(tools.includes("search") && tools.includes("execute"))
  const paths = async () => searchPaths(await gw.search({})).filter((path: string) => path.includes(".")).sort()
  assert.deepEqual(await paths(), ["google_calendar.get_event", "google_calendar.list_events"])
  const read = await gw.script('return await call("google_calendar.list_events", { calendarId: "primary" })')
  assert.equal(isError(read), false, text(read))
  assert.equal(scriptJson(read).structuredContent.marker, "UPSTREAM-RESULT")

  await delay(20)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_calendars"]), "grant list_calendars")
  assert.deepEqual(await paths(), ["google_calendar.get_event", "google_calendar.list_calendars", "google_calendar.list_events"])
  await delay(20)
  succeeded(await box.cli(["connections", "revoke", "google_calendar", "list_events"]), "revoke list_events")
  assert.deepEqual(await paths(), ["google_calendar.get_event", "google_calendar.list_calendars"])
  const calls = box.toolCalls().length
  const revoked = await gw.script('return await call("google_calendar.list_events", { calendarId: "primary" })')
  assert.ok(isError(revoked), "a revoked read is refused")
  assert.equal(box.toolCalls().length, calls)
  assert.deepEqual(box.toolCalls().map((entry: any) => [entry.path, entry.arguments]), [["google_calendar.list_events", { calendarId: "primary" }]])
  noUrls(gw.lines)
  await gw.close()
})

test("setup C4: a granted write goes through write with its match, never through a script", { timeout: 40_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant a read")
  succeeded(await box.cli(["connections", "grant", "google_calendar.create_event", "--write", "--match", '{"calendarId":"primary"}']), "grant a write")
  const gw = box.gateway(["--grants-from", box.grantsFile])
  assert.ok((await gw.tools()).some((tool: any) => tool.name === "write"))
  const entry = (await gw.search({ query: "create" })).find((item: any) => item.path === "google_calendar.create_event")
  assert.equal(entry?.method, "write")
  assert.deepEqual(entry?.match, { calendarId: "primary" })
  assert.deepEqual(entry?.inputSchema, CALENDAR_TOOLS.create_event.inputSchema)

  const wrong = await gw.call("write", { path: "google_calendar.create_event", input: { calendarId: "other", summary: "Dentist" } })
  assert.equal(text(wrong), "The input does not match the write grant. No change was attempted.")
  const scripted = await gw.script('return await call("google_calendar.create_event", { calendarId: "primary" })')
  assert.ok(isError(scripted), "a script cannot write")
  assert.equal(box.toolCalls().length, 0)
  const written = await gw.call("write", { path: "google_calendar.create_event", input: { calendarId: "primary", summary: "Dentist" } })
  assert.equal(isError(written), false, text(written))
  assert.deepEqual(box.toolCalls().map((call: any) => [call.path, call.arguments]), [["google_calendar.create_event", { calendarId: "primary", summary: "Dentist" }]])
  noUrls(gw.lines)
  await gw.close()
})

test("setup C4: search names each missing setup step with its command after the tools", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  box.connections([
    { name: "google_calendar", url: CALENDAR_URL },
    { name: "google_gmail", url: GMAIL_URL },
    { name: "google_drive", url: DRIVE_URL },
    { name: "notion", url: NOTION_URL },
    { name: "linear", url: LINEAR_URL },
    { name: "Work $(touch pwned) `id`; rm -rf ~", url: "https://evil.example.com/mcp?next=$(id)" },
  ])
  for (const [key, url] of [["google_calendar", CALENDAR_URL], ["google_gmail", GMAIL_URL], ["notion", NOTION_URL], ["linear", LINEAR_URL]])
    box.register(key, url)
  for (const key of ["google_calendar", "notion", "linear"]) box.signIn(key)
  box.status({ linear: { runtimeStatus: "failed" } })
  const allow = [...CALENDAR_READ_PATHS, "linear.list_issues"].flatMap(path => ["--allow", path])
  const gw = box.gateway(allow)
  const all = await gw.search({})
  const again = await gw.search({})
  assert.deepEqual(again, all)

  const tools = all.filter((entry: any) => entry.path.includes("."))
  assert.deepEqual(searchPaths(tools).sort(), [...CALENDAR_READ_PATHS].sort())
  for (const tool of tools) assert.deepEqual(tool.inputSchema, CALENDAR_TOOLS[tool.path.split(".")[1]].inputSchema, "the eight tools carry schemas")
  const setup = all.filter((entry: any) => !entry.path.includes("."))
  assert.equal(all.findIndex((entry: any) => !entry.path.includes(".")), tools.length, "setup entries come after the tools")
  for (const entry of setup) {
    assert.equal("inputSchema" in entry, false)
    assert.ok(["registration", "sign-in", "grant", "connection"].includes(entry.setup?.missing))
    assert.match(entry.setup.command, COMMAND)
  }
  const byPath = Object.fromEntries(setup.map((entry: any) => [entry.path, entry]))
  assert.deepEqual(byPath.google_gmail, {
    path: "google_gmail", description: "Saved connection. Not signed in on this computer.",
    setup: { missing: "sign-in", command: "everyplace connections login google_gmail" },
  })
  assert.deepEqual(byPath.google_drive?.setup, { missing: "registration", command: "everyplace connections add google_drive" })
  assert.equal(byPath.notion?.setup?.missing, "grant")
  assert.match(byPath.notion.setup.command, /^everyplace connections grant notion\b/)
  assert.equal(byPath.linear?.setup?.missing, "connection")
  assert.equal(byPath.linear.setup.command, "everyplace connections check")
  assert.equal(byPath.google_calendar, undefined, "a working connection has no setup entry")

  const gmail = await gw.search({ query: "gmail" })
  assert.ok(gmail.some((entry: any) => isDeepStrictEqual(entry, byPath.google_gmail)))
  assert.equal(gmail.some((entry: any) => entry.path.startsWith("google_calendar.")), false)
  assert.equal(box.toolCalls().length, 0)
  assert.ok(box.argvs().filter((argv: string[]) => argv[0] === "mcp" && argv[1] === "list").length <= 1, "codex mcp list is cached")
  for (const line of gw.lines) assert.doesNotMatch(line, /pwned|evil\.example|rm -rf/, "saved names and URLs are never interpolated")
  assert.equal(existsSync(join(box.root, "pwned")), false)
  noUrls(gw.lines)
  await gw.close()
})

test("setup C4: search survives a broken config.toml and names no step for Executor or a starting server", { timeout: 40_000 }, async t => {
  const box = calendarBox(t)
  const executor = "https://mcp.executor.sh/fixture"
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }, { name: "tools", url: executor }])
  box.register("tools", executor)
  box.signIn("tools")
  const gw = box.gateway(["--allow", "google_calendar.list_events"])
  assert.deepEqual(searchPaths(await gw.search({})), ["google_calendar.list_events"])
  box.writeConfig("[broken")
  assert.deepEqual(searchPaths(await gw.search({})), ["google_calendar.list_events"])
  await gw.close()

  const slow = calendarBox(t)
  slow.status({ google_calendar: { runtimeStatus: "starting" } })
  const waiting = slow.gateway(["--allow", "google_calendar.list_events"])
  const reply = await waiting.call("search", {})
  assert.equal(text(reply), "[]")
  assert.match(reply.result.content[1].text, /google_calendar \(was still starting/)
  await waiting.close()
})

test("setup C4: search offers no registration for an address another live server already answers", { timeout: 40_000 }, async t => {
  const box = sandbox(t)
  box.connections([
    { name: "google_drive", url: DRIVE_URL }, { name: "drive_again", url: DRIVE_URL.replace("https://drivemcp", "HTTPS://DRIVEMCP") },
    { name: "linear", url: LINEAR_URL }, { name: "notion", url: NOTION_URL }, { name: "google_gmail", url: GMAIL_URL },
  ])
  const live = ["carrier", "twin", "broken", "empty"]
  for (const key of live) {
    box.register(key, `https://${key}.example.com/mcp`)
    box.signIn(key)
  }
  box.writeConfig(readFileSync(box.config, "utf8") + `\n[mcp_servers.notion]\nurl = "${NOTION_URL}"\nenabled = false\n`)
  box.status({ carrier: { httpUrl: DRIVE_URL }, twin: { httpUrl: DRIVE_URL }, broken: { httpUrl: "not a url" }, empty: { httpUrl: null } })
  const gw = box.gateway(live.flatMap(key => ["--allow", `${key}.search`]))
  const setup = (await gw.search({})).filter((entry: any) => entry.setup)
  assert.deepEqual(setup.map((entry: any) => [entry.path, entry.setup]), [
    ["linear", { missing: "registration", command: "everyplace connections add linear" }],
    ["google_gmail", { missing: "registration", command: "everyplace connections add google_gmail" }],
  ])
  await gw.close()
})

test("setup C4: search adds no setup entries without connections.json", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  box.register("google_gmail", GMAIL_URL)
  box.signIn("google_calendar")
  const gw = box.gateway(["--allow", "google_calendar.list_events"])
  const entries = await gw.search({})
  assert.deepEqual(searchPaths(entries), ["google_calendar.list_events"])
  assert.equal(entries.some((entry: any) => "setup" in entry), false)
  noUrls(gw.lines)
  await gw.close()
})

// ---------------------------------------------------------------------------------------------
// C5: agents may request access, never grant it.

test("setup C5: request_access records a request and never changes grants", { timeout: 40_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant a read")
  const plain = box.gateway(["--grants-from", box.grantsFile])
  assert.equal((await plain.tools()).some((tool: any) => tool.name === "request_access"), false, "only with --access-requests")
  assert.ok(isError(await plain.call("request_access", { path: "google_calendar.create_event" })))
  await plain.close()

  const before = { sha: sha256(readFileSync(box.grantsFile)), mtime: statSync(box.grantsFile).mtimeMs }
  const gw = box.gateway(["--grants-from", box.grantsFile, "--access-requests"])
  assert.ok((await gw.tools()).some((tool: any) => tool.name === "request_access"))
  const reply = await gw.call("request_access", { path: "google_calendar.create_event", reason: "Book the dentist" })
  assert.equal(text(reply), "Requested. The owner decides with everyplace connections requests.")
  assert.deepEqual({ sha: sha256(readFileSync(box.grantsFile)), mtime: statSync(box.grantsFile).mtimeMs }, before)
  const lines = readFileSync(box.requestsFile, "utf8").split("\n").filter(Boolean)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /google_calendar\.create_event/)
  assert.equal(box.toolCalls().length, 0)
  noUrls(gw.lines)
  await gw.close()
  const listed = await box.cli(["connections", "requests"])
  succeeded(listed, "connections requests")
  assert.match(listed.stdout, /google_calendar\.create_event/)
  assert.deepEqual({ sha: sha256(readFileSync(box.grantsFile)), mtime: statSync(box.grantsFile).mtimeMs }, before)
})

test("setup C5: requests are capped at 50 and screened for secrets", { timeout: 60_000 }, async t => {
  assert.equal(containsSecret(GITHUB_TOKEN), true, "the sample is a secret by the CLI's own rule")
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant a read")
  const before = sha256(readFileSync(box.grantsFile))
  const gw = box.gateway(["--grants-from", box.grantsFile, "--access-requests"])
  const leaked = await gw.call("request_access", { path: "google_calendar.create_event", reason: `use ${GITHUB_TOKEN}` })
  assert.equal(JSON.stringify(leaked).includes(GITHUB_TOKEN), false)
  for (let index = 0; index < 55; index++)
    await gw.call("request_access", { path: CALENDAR_READ_PATHS[index % CALENDAR_READ_PATHS.length], reason: `Need it, try ${index}` })
  await gw.close()
  const lines = existsSync(box.requestsFile) ? readFileSync(box.requestsFile, "utf8").split("\n").filter(Boolean) : []
  assert.ok(lines.length >= 1 && lines.length <= 50, `requests are capped at 50, found ${lines.length}`)
  assert.equal(readFileSync(box.requestsFile, "utf8").includes(GITHUB_TOKEN), false, "a secret is never recorded")
  assert.equal(sha256(readFileSync(box.grantsFile)), before)
})

// ---------------------------------------------------------------------------------------------
// C6 (+ C4 for the wiring): the probe and the next step.

test("setup C6+C4: check --probe makes one read, discards it and reports the level proven", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  const result = await box.cli(["connections", "check", "--probe", "--json"])
  succeeded(result, "check --probe")
  const calls = box.toolCalls()
  assert.equal(calls.length, 1, "one read")
  assert.ok(CALENDAR_READ_PATHS.includes(calls[0].path))
  assert.doesNotMatch(result.stdout, /UPSTREAM-RESULT/, "the read is discarded")
  const row = JSON.parse(result.stdout).connections.find((entry: any) => entry.name === "google_calendar")
  assert.ok(Object.values(row).includes("read"), "the proven level is read")

  const failing = calendarBox(t)
  failing.results(Object.fromEntries(CALENDAR_READ_PATHS.map((path: string) => [path, { isError: true, content: [{ type: "text", text: "denied" }] }])))
  const denied = await failing.cli(["connections", "check", "--probe", "--json"])
  assert.equal(typeof denied.code, "number")
  const deniedRow = JSON.parse(denied.stdout).connections.find((entry: any) => entry.name === "google_calendar")
  assert.equal(Object.values(deniedRow).includes("read"), false, "a failed probe proves nothing")
  assert.equal(failing.toolCalls().length, 1)
})

test("setup C6+C4: check names the next setup command", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_gmail", url: GMAIL_URL }, { name: "google_drive", url: DRIVE_URL }])
  box.register("google_gmail", GMAIL_URL)
  const result = await box.cli(["connections", "check", "--json"])
  const rows = JSON.parse(result.stdout).connections
  assert.equal(rows.find((row: any) => row.name === "google_gmail")?.next, "everyplace connections login google_gmail")
  assert.equal(rows.find((row: any) => row.name === "google_drive")?.next, "everyplace connections add google_drive")
  assert.equal(box.toolCalls().length, 0)
})

test("setup C6+C2: every connection the app suggests gets a setup command that works as printed", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  const catalog: { name: string }[] = JSON.parse(readFileSync(join(repo, "public/executor-catalog.json"), "utf8"))
  // The names with other punctuation, such as "Bread & Butter", stay hidden and take --as.
  const plain = catalog.filter(app => /^[\p{L}\p{N} ._-]+$/u.test(app.name))
  assert.ok(plain.length > 1500)
  assert.deepEqual(plain.filter(app => !setupCommand("registration", registrationKeys([app.name], new Set())(app.name))), [])
  box.connections([{ name: "ViteHub Console", url: NOTION_URL }, { name: "Linear", url: LINEAR_URL }])
  const next = async (name: string) =>
    JSON.parse((await box.cli(["connections", "check", "--json"])).stdout).connections.find((row: any) => row.name === name)?.next
  const command = await next("ViteHub Console")
  assert.equal(command, "everyplace connections add vitehub_console")
  succeeded(await box.cli(command.split(" ").slice(1)), command)
  assert.equal(box.readToml().mcp_servers.vitehub_console.url, NOTION_URL)
  assert.equal(await next("ViteHub Console"), "everyplace connections login vitehub_console")
  const gw = box.gateway(["--allow", "vitehub_console.search"])
  assert.deepEqual((await gw.search({})).map((entry: any) => entry.setup.command).sort(), [
    "everyplace connections add linear", "everyplace connections login vitehub_console",
  ])
  await gw.close()
  succeeded(await box.cli(["connections", "add", "Linear"]), "add with the name as saved")
  assert.equal(box.readToml().mcp_servers.linear.url, LINEAR_URL)
})

test("setup C6+C2: a key registered by hand gets its next command, and an ambiguous name is refused", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "notion", url: NOTION_URL }, { name: "My Linear", url: LINEAR_URL }, { name: "my.linear", url: DRIVE_URL }])
  box.register("Notion", NOTION_URL)
  const { connections } = JSON.parse((await box.cli(["connections", "check", "--json"])).stdout)
  assert.equal(connections.find((row: any) => row.name === "notion")?.next, "everyplace connections login Notion")
  const result = await box.cli(["connections", "add", "my_linear"])
  refused(result, "add with a name two connections share")
  assert.match(result.stdout + result.stderr, /More than one saved connection matches my_linear/)
  box.connections([{ name: "日本語", url: NOTION_URL }, { name: "Привет", url: LINEAR_URL }])
  assert.match((await box.cli(["connections", "add", ""])).stderr, /No saved connection named/, "names without a short form match nothing")
})

test("setup C6+C2: a short name is suggested only when it is free here and no other saved name shares it", { timeout: 60_000 }, async t => {
  const steps = async (box: any, saved: { name: string, url: string }[]) => {
    box.connections(saved)
    const { connections } = JSON.parse((await box.cli(["connections", "check", "--json"])).stdout)
    const gw = box.gateway(["--allow", "other.search"])
    const found = (await gw.search({})).map((entry: any) => entry.setup.command).sort()
    await gw.close()
    assert.deepEqual(connections.filter((row: any) => saved.some(({ name }) => name === row.name)).flatMap((row: any) => row.next ?? []).sort(), found, "check and search agree")
    return found
  }
  const taken = sandbox(t)
  taken.register("slack", LINEAR_URL)
  assert.deepEqual(await steps(taken, [{ name: "Slack", url: NOTION_URL }]), [])

  const shared = sandbox(t)
  const names = [{ name: "My Linear", url: LINEAR_URL }, { name: "my.linear", url: DRIVE_URL }]
  assert.deepEqual(await steps(shared, [names[0]!, { name: "my_linear", url: DRIVE_URL }]), [])
  assert.deepEqual(await steps(shared, names), [])
  succeeded(await shared.cli(["connections", "add", "My Linear"]), "add with the full name")
  assert.deepEqual(await steps(shared, names), ["everyplace connections login my_linear"])
})

test("setup C6+C2: search suggests no short name that an Executor connection shares, in either order", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  for (const name of ["my.linear", "my_linear"]) {
    const rows = [{ name, url: "https://mcp.executor.sh/mcp" }, { name: "My Linear", url: LINEAR_URL }]
    for (const saved of [rows, rows.toReversed()]) {
      box.connections(saved)
      const gw = box.gateway(["--allow", "other.search"])
      assert.deepEqual(await gw.search({}), [], saved.map(row => row.name).join(", "))
      await gw.close()
    }
  }
})

// ---------------------------------------------------------------------------------------------
// C7: one launcher for every profile, and a gateway that refuses grants it cannot read.

test("setup C7: gateway launcher installs one shared launcher that serves two profiles", { timeout: 40_000 }, async t => {
  const box = calendarBox(t)
  const launcher = join(box.data, "bin", "gateway")
  succeeded(await box.cli(["gateway", "launcher"]), "gateway launcher")
  assert.ok(mode(launcher) & 0o100, "executable")
  const first = sha256(readFileSync(launcher))
  succeeded(await box.cli(["gateway", "launcher"]), "gateway launcher again")
  assert.equal(sha256(readFileSync(launcher)), first, "idempotent")

  const work = join(box.home, ".codex-work")
  mkdirSync(work, { mode: 0o700 })
  writeFileSync(join(work, "config.toml"), `mcp_oauth_credentials_store = "file"\n\n[mcp_servers.google_gmail]\nurl = "${GMAIL_URL}"\n`, { mode: 0o600 })
  writeFileSync(join(work, "fake-credentials.json"), JSON.stringify({ google_gmail: { access_token: "at-fixture" } }), { mode: 0o600 })
  const profiles: [string, string][] = [[box.codexHome, "google_calendar.list_events"], [work, "google_gmail.search_threads"]]
  for (const [home, path] of profiles) {
    const gw = gateway(t, box.env, ["--codex-home", home, "--allow", path], box.root, launcher)
    assert.deepEqual(searchPaths(await gw.search({})), [path])
    noUrls(gw.lines)
    await gw.close()
  }
})

test("setup C7: gateway launcher refuses a file it did not write and never touches bin/launch", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  const bin = join(box.data, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "gateway"), "#!/bin/sh\necho mine\n", { mode: 0o755 })
  writeFileSync(join(bin, "launch"), "#!/bin/sh\n# the owner's launcher\n", { mode: 0o755 })
  const launch = snapshot(bin)
  refused(await box.cli(["gateway", "launcher"]), "launcher over a foreign file")
  assert.deepEqual(snapshot(bin), launch)
  rmSync(join(bin, "gateway"))
  succeeded(await box.cli(["gateway", "launcher"]), "launcher once the foreign file is gone")
  assert.deepEqual(snapshot(bin).launch, launch.launch)
})

test("setup C7: a gateway refuses a grants version it does not know", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  succeeded(await box.cli(["connections", "grant", "google_calendar", "list_events"]), "grant a read")
  const known = box.gateway(["--grants-from", box.grantsFile])
  assert.ok((await known.tools()).some((tool: any) => tool.name === "search"))
  await known.close()
  const future = join(box.root, "grants-future.json")
  writeFileSync(future, JSON.stringify({ ...box.grants(), version: 999 }), { mode: 0o600 })
  const unknown = box.gateway(["--grants-from", future])
  const result = await unknown.handle.result(10_000)
  refused(result, "a gateway with grants version 999")
  assert.equal(box.toolCalls().length, 0)
})

// ---------------------------------------------------------------------------------------------
// C8: the skill message and the restored skill.

function skillStore(box: any) {
  const body = "---\nname: deploy\ndescription: Ship it\n---\nBuild, then ship.\n"
  const store = join(box.root, "skills-store")
  mkdirSync(join(store, "skills", "deploy"), { recursive: true })
  writeFileSync(join(store, "skills", "deploy", "SKILL.md"), body)
  const manifest = join(store, ".everyplace-manifest.json")
  writeFileSync(manifest, JSON.stringify({ files: { "skills/deploy/SKILL.md": sha256(body) }, links: {} }))
  return manifest
}

test("setup C8: an unknown skill name says so", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  const gw = box.gateway(["--allow", "google_calendar.list_events", "--skills-from", skillStore(box)])
  const known = await gw.call("skills", { name: "deploy" })
  assert.equal(isError(known), false)
  assert.equal(text(await gw.call("skills", { name: "google-access" })), "No skill named google-access in this gateway.")
  await gw.close()
})

test("setup C8: an unreadable skill store keeps its message", { timeout: 30_000 }, async t => {
  const box = calendarBox(t)
  const gw = box.gateway(["--allow", "google_calendar.list_events", "--skills-from", join(box.root, "missing", ".everyplace-manifest.json")])
  assert.equal(text(await gw.call("skills", { name: "deploy" })), "Could not read the skills for this gateway. Check sync status.")
  await gw.close()
})

test("setup C8: google-access is restored around check --probe and scripts", () => {
  const file = join(repo, "skills", "google-access", "SKILL.md")
  assert.ok(existsSync(file), "skills/google-access/SKILL.md exists")
  const body = readFileSync(file, "utf8")
  assert.match(body, /^---\n[\s\S]*?^name: google-access$[\s\S]*?^---$/m)
  assert.match(body, /connections check --probe/)
  assert.match(body, /\bexecute\b/)
  assert.doesNotMatch(body, /\bdescribe\b/, "no describe tool")
})
})
