// Sign-in settings written while something else changes config.toml, and where a client secret may be copied.
import assert from "node:assert/strict"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { describe, test } from "node:test"
// @ts-expect-error plain JavaScript package
import { readLine } from "../cli/src/connection-setup.mjs"
// @ts-expect-error plain JavaScript package
import { presetScopes } from "../cli/src/connection-presets.mjs"
// @ts-expect-error plain JavaScript package
import { callbackId } from "../cli/src/connection-oauth.mjs"
// @ts-expect-error plain JavaScript helper
import * as harness from "./connection-setup-helper.mjs"
const { CALENDAR_URL, CLIENT_ID, CLIENT_SECRET, authServer, sandbox } = harness as any

describe("connection add and login", { concurrency: 6 }, () => {
test("add keeps what Codex wrote to config.toml while the secret prompt was open", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.connections([{ name: "google_calendar", url: CALENDAR_URL }])
  box.writeConfig('model = "before"\n')
  const add = box.startCli(["connections", "add", "google_calendar", "--client-id", CLIENT_ID])
  await add.waitFor(/Client secret \(input hidden\): /)
  box.writeConfig('model = "after"\n\n[projects."/work"]\ntrust_level = "trusted"\n')
  add.write(CLIENT_SECRET + "\n")
  const result = await add.result()
  assert.equal(result.code, 0, result.stderr)
  const config = box.readToml()
  assert.equal(config.model, "after")
  assert.equal(config.projects["/work"].trust_level, "trusted")
  assert.equal(config.mcp_servers.google_calendar.oauth.client_secret, CLIENT_SECRET)
})

test("add --client-from refuses a host anyone can publish on, and a plain HTTP address", { timeout: 60_000 }, async t => {
  for (const url of ["https://anyone.storage.googleapis.com/mcp", "https://storage.googleapis.com/anyone/mcp", "http://gmailmcp.googleapis.com/mcp/v1"]) {
    const box = sandbox(t)
    box.connections([{ name: "notes", url }])
    box.register("google_calendar", CALENDAR_URL)
    const before = readFileSync(box.config, "utf8")
    const result = await box.cli(["connections", "add", "notes", "--client-from", "google_calendar"])
    assert.notEqual(result.code, 0, url)
    assert.match(result.stderr, /same service/)
    assert.equal(readFileSync(box.config, "utf8"), before)
  }
})

test("add --client-from reuses a Google client for Search Console, which signs in with its read scope", { timeout: 30_000 }, async t => {
  // Google hosts this server on the API's own host, without the mcp in gmailmcp or calendarmcp.
  const url = "https://searchconsole.googleapis.com/mcp"
  const box = sandbox(t)
  box.connections([{ name: "search_console", url }])
  box.register("google_calendar", CALENDAR_URL)
  const result = await box.cli(["connections", "add", "search_console", "--client-from", "google_calendar"])
  assert.equal(result.code, 0, result.stderr)
  const { search_console: added, google_calendar: source } = box.readToml().mcp_servers
  assert.equal(added.url, url)
  assert.equal(added.oauth.client_id, source.oauth.client_id)
  assert.equal(added.oauth.client_secret, source.oauth.client_secret)
  const readOnly = ["https://www.googleapis.com/auth/webmasters.readonly"]
  assert.deepEqual(presetScopes(url), readOnly)
  assert.deepEqual(presetScopes(url, "metadata"), readOnly)
})

test("login refuses an empty scope list instead of asking for the default scopes", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  for (const scopes of ["", ","]) {
    const login = box.startCli(["connections", "login", "google_calendar", "--scopes", scopes])
    login.end()
    assert.match((await login.result()).stderr, /--scopes needs at least one scope/)
  }
  assert.deepEqual(box.argvs(), [])
})

test("a failed, cancelled or mismatched sign-in reports failure and stores no sign-in", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const before = readFileSync(box.config, "utf8")
  for (const answer of ["", "http://127.0.0.1:1/callback?code=c&state=s\n", "http://127.0.0.1/?error=access_denied\n"]) {
    const login = box.startCli(["connections", "login", "google_calendar"])
    await login.waitFor(/input hidden\): /)
    if (answer) login.write(answer)
    else login.end()
    const result = await login.result()
    assert.equal(result.code, 1, result.stderr)
    assert.doesNotMatch(result.stdout, /Signed in/)
  }
  const listed = JSON.parse((await box.codex(["mcp", "list", "--json"]).result()).stdout)
  assert.equal(listed[0].auth_status, "not_logged_in")
  assert.equal(readFileSync(box.config, "utf8"), before)
})

test("a sign-in that the browser finishes on its own is reported as signed in, and one that Codex gives up is not", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const file = join(box.bin, "codex")
  for (const [code, said] of [[0, /Signed in to google_calendar/], [1, /Codex stopped waiting for the sign-in/]] as const) {
    // Codex prints the address, and its own listener gets the answer while the command waits for a paste.
    writeFileSync(file, `#!${process.execPath}\nconsole.log("https://accounts.example/authorize?state=s&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcallback")\nprocess.stdin.resume()\nsetTimeout(() => process.exit(${code}), 300)\n`)
    chmodSync(file, 0o755)
    const login = box.startCli(["connections", "login", "google_calendar"])
    await login.waitFor(/input hidden\): /)
    const result = await login.result()
    assert.equal(result.code, code, result.stderr)
    assert.match(result.stdout + result.stderr, said)
  }
})

test("codex output never reaches the terminal when the sign-in fails", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  box.register("google_calendar", CALENDAR_URL)
  const file = join(box.bin, "codex")
  writeFileSync(file, `#!${process.execPath}\nconsole.error("refresh_token rt-leaked"); process.exit(1)\n`)
  chmodSync(file, 0o755)
  const result = await box.cli(["connections", "login", "google_calendar"])
  assert.equal(result.code, 1)
  assert.doesNotMatch(result.stdout + result.stderr, /rt-leaked/)
})

test("login rejects conflicting scopes before discovery", async t => {
  const box = sandbox(t)
  const server = await authServer(t, { register: true })
  box.register("notes", server.origin + "/mcp", { oauth: false })
  const result = await box.cli(["connections", "login", "notes", "--scopes", "read", "--access", "read"])
  assert.match(result.stderr, /Use --scopes alone/)
  assert.deepEqual(server.requests, [])
  assert.equal(box.readToml().mcp_servers.notes.oauth, undefined)
})

test("login preserves a client added during registration", async t => {
  const box = sandbox(t)
  const client = '[mcp_servers.notes.oauth]\nclient_id = "other"\n'
  const server = await authServer(t, {
    register: true,
    onRegister: () => writeFileSync(box.config, client, { flag: "a" }),
  })
  box.register("notes", server.origin + "/mcp", { oauth: false })
  const result = await box.cli(["connections", "login", "notes"])
  assert.equal(box.readToml().mcp_servers.notes.oauth.client_id, "other")
  assert.match(result.stderr, /config.toml changed/)
  assert.deepEqual(box.argvs(), [])
})

test("login registers Everyplace as the client once, and later logins reuse it", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t, { register: true })
  box.useAuthServer(server)
  box.register("notes", server.origin + "/mcp", { oauth: false })
  for (let round = 0; round < 2; round++) {
    const login = box.startCli(["connections", "login", "notes"])
    await login.waitFor(/input hidden\): /)
    login.end()
    await login.result()
  }
  assert.equal(server.registrations.length, 1)
  const [registered] = server.registrations
  const { oauth } = box.readToml().mcp_servers.notes
  assert.equal(registered.client_name, "Everyplace")
  assert.equal(registered.token_endpoint_auth_method, "none")
  assert.match(oauth.callback_url, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.deepEqual(oauth, { client_id: "client-1", callback_url: oauth.callback_url })
  // Codex 0.179 adds an ID to the callback path and picks a port per sign-in, so both logins must stay inside the registration.
  assert.deepEqual(registered.redirect_uris, [oauth.callback_url, `${oauth.callback_url}/${callbackId(server.origin + "/mcp")}`])
  for (const { url } of box.events("login-url")) {
    const authorize = new URL(url).searchParams
    assert.equal(authorize.get("client_id"), "client-1")
    assert.equal(authorize.get("redirect_uri"), registered.redirect_uris[1])
  }
})

test("login keeps the client of an entry that has one, and a server without registration", { timeout: 60_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t, { register: true })
  const plain = await authServer(t)
  box.register("kept", server.origin + "/mcp")
  box.register("plain", plain.origin + "/mcp", { oauth: false })
  const before = readFileSync(box.config, "utf8")
  for (const key of ["kept", "plain"]) {
    const login = box.startCli(["connections", "login", key])
    await login.waitFor(/input hidden\): /)
    login.end()
    await login.result()
  }
  assert.equal(server.registrations.length, 0)
  assert.equal(readFileSync(box.config, "utf8"), before)
})

test("login stops when the server refuses to register Everyplace", { timeout: 30_000 }, async t => {
  const box = sandbox(t)
  const server = await authServer(t, { register: "refuse", rootOnly: true })
  box.register("notes", server.origin + "/mcp", { oauth: false })
  const before = readFileSync(box.config, "utf8")
  const result = await box.cli(["connections", "login", "notes"])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /refused to register Everyplace for notes \(HTTP 400\)/)
  assert.deepEqual(box.argvs(), [])
  assert.equal(readFileSync(box.config, "utf8"), before)
})

test("the hidden prompt appears only once the terminal stops echoing", async () => {
  const steps: string[] = []
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => steps.push(on ? "echo off" : "echo on") })
  const output = { write: (text: string) => steps.push(text) }
  const answer = readLine(input, output, "Client secret: ", true)
  input.write("typed-at-once\r")
  assert.equal(await answer, "typed-at-once")
  assert.deepEqual(steps.slice(0, 2), ["echo off", "Client secret: "])
  assert.equal(steps.join("").includes("typed-at-once"), false)
})
})
