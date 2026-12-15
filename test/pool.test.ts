import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

function localService(t: TestContext) {
  const requests: string[] = []
  const replies: { body?: unknown, version?: string | null, status?: number }[] = []
  const request = t.mock.method(http, "get", (options: http.RequestOptions, respond: (response: Readable) => void) => {
    assert.equal(options.hostname, "127.0.0.1")
    assert.equal(options.port, 8317)
    assert.ok(options.agent instanceof http.Agent)
    assert.equal(options.agent.keepAlive, true)
    assert.deepEqual(options.headers, { authorization: "Bearer local-secret" })
    requests.push(options.path!)
    const reply = replies.shift()
    assert.ok(reply, "unexpected request")
    const { body, version = "v8.1.23", status = 200 } = reply
    const response = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      statusCode: status,
      headers: version === null ? {} : { "x-cpa-version": version },
    })
    queueMicrotask(() => respond(response))
    return new EventEmitter()
  })
  return { requests, replies, request }
}

function pool(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-pool-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keyFile = join(home, "key")
  writeFileSync(keyFile, "local-secret\n", { mode: 0o600 })
  const env = { EVERYPLACE_HOME: home, EVERYPLACE_POOL_KEY_FILE: keyFile }
  const lines: string[] = []
  const output = { isTTY: true, write: (line: string) => lines.push(line) }
  const run = (provider: string) => main(["pool", "login", provider], { env, output })
  return { home, env, run, output, lines }
}

test("Teleproxy sign-in stays hidden by default and requires a terminal", async (t) => {
  const { run, output, env, home, lines } = pool(t)
  const log = (line: string) => lines.push(line)
  const { request } = localService(t)
  const standalone = { EVERYPLACE_HOME: home }
  await main(["--help"], { env: standalone, log })
  assert.equal(await main(["pool", "login", "claude"], { env: standalone, log }), 1)
  assert.doesNotMatch(lines.join(""), /\beveryplace (?:pool|teleproxy) login\b/)
  assert.doesNotMatch(lines.join(""), /teleproxy/i)
  lines.length = 0
  await main(["--help"], { env, log })
  assert.match(lines.join(""), /pool login/)
  assert.match(lines.join(""), /teleproxy login/)
  assert.match(lines.join(""), /teleproxy share/)
  assert.doesNotMatch(lines.join(""), /--teleproxy-usage/)
  await assert.rejects(run("other"), /claude\|codex/)
  output.isTTY = false
  await assert.rejects(run("codex"), /terminal/)
  assert.equal(request.mock.callCount(), 0)
})

test("standalone Teleproxy usage appears in help without management commands", async (t) => {
  const { home, lines } = pool(t)
  mkdirSync(join(home, "usage"))
  writeFileSync(join(home, "usage", "teleproxy.db"), "")
  await main(["--help"], { env: { EVERYPLACE_HOME: home }, log: (line: string) => lines.push(line) })
  assert.match(lines.join("\n"), /everyplace mcp --teleproxy-usage/)
  assert.doesNotMatch(lines.join("\n"), /everyplace (?:teleproxy|pool) (?:login|share)/)
})

test("each login uses a fresh browser session and leaves the accounts with the local service", async (t) => {
  const { run, home, lines } = pool(t)
  const base = "/v0/management/"
  const { requests, replies } = localService(t)
  for (const [index, provider] of ["claude", "codex", "codex"].entries()) {
    const host = provider === "claude" ? "claude.ai" : "auth.openai.com"
    const state = "login-" + index
    const url = `https://${host}/oauth/authorize?state=${state}`
    replies.push({ body: { state, url } })
    if (index === 0) replies.push({ body: { status: "wait" } })
    replies.push({ body: provider === "claude" ? { status: "ok" } : { status: "ok", auth_id: "private-account" } })
    assert.equal(await run(provider), 0)
    assert.deepEqual(requests.splice(0), [
      base + (provider === "claude" ? "anthropic" : "codex") + "-auth-url?is_webui=true",
      ...Array(index === 0 ? 2 : 1).fill(base + "get-auth-status?state=" + state),
    ])
    assert.ok(lines.at(-2)!.includes(url))
  }
  assert.doesNotMatch(lines.join(""), /local-secret|private-account/)
  assert.deepEqual(readdirSync(home), ["key"])
})

test("rejects a mismatched link and never relays service errors or account data", async (t) => {
  const { run, lines } = pool(t)
  const url = "https://claude.ai/oauth/authorize?state=good"
  const { replies } = localService(t)
  replies.push(
    { body: { state: "bad", url } },
    { body: { state: "good", url: url.replace("claude.ai", "example.org") } },
    { body: { state: "good", url } },
    { body: { status: "error", error: "private-account" } },
  )
  await assert.rejects(run("claude"), /invalid sign-in link/)
  await assert.rejects(run("claude"), /invalid sign-in link/)
  assert.deepEqual(lines, [])
  await assert.rejects(run("claude"), { message: "Sign-in failed. Start a new Pool login." })
  assert.doesNotMatch(lines.join(""), /private-account|Signed in/)
})

test("rejects a service whose status cannot confirm whether the login was saved", async (t) => {
  const { run, lines } = pool(t)
  const { replies } = localService(t)
  const start = { state: "lost", url: "https://claude.ai/oauth/authorize?state=lost" }
  for (const version of ["v7.0.0", "8.1.22", "8.1.23-rc.1", null]) {
    replies.push({ body: start, version })
    await assert.rejects(run("claude"), /requires a stable CLIProxyAPI 8\.x/)
  }
  assert.deepEqual(lines, [])
  replies.push({ body: start }, { body: { status: "ok" }, version: "v7.0.0" })
  await assert.rejects(run("claude"), /requires a stable CLIProxyAPI 8\.x/)
  replies.push({ body: start }, { body: { status: "error", error: "unknown state" } })
  await assert.rejects(run("claude"), /Sign-in failed/)
  assert.doesNotMatch(lines.join(""), /Signed in/)
})

test("rejects redirects from the loopback service without another request", async (t) => {
  const { run, lines } = pool(t)
  const { replies, requests } = localService(t)
  replies.push({ status: 302 })
  await assert.rejects(run("codex"), /HTTP 302/)
  assert.equal(requests.length, 1)
  assert.deepEqual(lines, [])
})

test("legacy pool login on a paired computer only contacts the loopback service", async (t) => {
  const { home, run, lines } = pool(t)
  const { requests, replies } = localService(t)
  writeFileSync(join(home, "config.json"), JSON.stringify({ server: "https://everyplace.example", token: "lo_test", machineId: "mc_a" }))
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }))
  replies.push({ body: { state: "ok", url: "https://claude.ai/oauth/authorize?state=ok" } }, { body: { status: "ok" } })
  assert.equal(await run("claude"), 0)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(requests.length, 2)
  assert.match(lines.at(-1)!, /Signed in to Claude Code/)
})

test("Teleproxy checks the paired primary before starting OAuth and rejects stale commands", async (t) => {
  const { home, env, output, lines } = pool(t)
  const { requests, replies } = localService(t)
  const login = (machine: string) => main(["teleproxy", "login", "claude", "--machine", machine], { env, output })
  await assert.rejects(login("mc_a"), /Pair this server/)
  writeFileSync(join(home, "config.json"), JSON.stringify({ server: "https://everyplace.example", token: "lo_test", machineId: "mc_a" }))
  let allowed = false
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://everyplace.example/api/device/teleproxy")
    assert.equal(init.redirect, "error")
    assert.deepEqual(init.headers, { authorization: "Bearer lo_test" })
    return allowed ? Response.json({ machineId: "mc_a" }) : new Response(null, { status: 403 })
  })
  await assert.rejects(login("mc_a"), /primary server/)
  allowed = true
  await assert.rejects(login("mc_b"), /primary server/)
  assert.deepEqual(requests, [])
  assert.deepEqual(lines, [])
  replies.push({ body: { state: "ok", url: "https://claude.ai/oauth/authorize?state=ok" } }, { body: { status: "ok" } })
  assert.equal(await login("mc_a"), 0)
  assert.match(lines.at(-1)!, /Signed in to Claude Code/)
  await main(["teleproxy", "login", "codex"], { env: { EVERYPLACE_HOME: home }, output })
  assert.match(lines.at(-1)!, /127\.0\.0\.1:8317\/management\.html#\/oauth.*Codex/)
  assert.doesNotMatch(lines.join(""), /local-secret|lo_test/)
})
