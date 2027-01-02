import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { createCodexMcpSession, withCodexMcp } from "../cli/src/connections.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { KEY, setupStep } from "../cli/src/connection-state.mjs"
// @ts-expect-error plain JavaScript package
import { serversIn } from "../cli/src/connection-commands.mjs"
// @ts-expect-error plain JavaScript package
import { offline, URL_LINE } from "../cli/src/connection-oauth.mjs"

type Row = { origin: string, name: string, status: string, executor: boolean }
const report = (text: string): { executor: boolean, connections: Row[] } => JSON.parse(text)

const remote = (name: string, url: string) => ({ name, enabled: true, transport: { type: "streamable_http", url, http_headers: { custom: "private" } } })
const connected = (name: string) => ({ name, authStatus: "oAuth", runtimeStatus: "connected", tools: { read: { description: "private" } } })

function fixture(t: TestContext, connections: unknown, configured: unknown[], pages: unknown[][], refresh?: unknown[][], options?: { startupWaitMs?: number }) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-codex-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: root, EVERYPLACE_HOME: root, CODEX_HOME: join(root, "codex-profile") }
  mkdirSync(join(root, "workspace"))
  writeFileSync(join(root, "workspace", "connections.json"), JSON.stringify(connections))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const assert = require("node:assert/strict")
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(env.CODEX_HOME)})
console.error("private")
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  console.log(JSON.stringify(${JSON.stringify(configured)}))
} else {
  assert.deepEqual(process.argv.slice(2), ["app-server", "--stdio"])
  let pages = ${JSON.stringify(pages)}
  const refresh = ${JSON.stringify(refresh)}
  let cursor
  let step = 0
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params} = JSON.parse(line)
    assert.equal(method, ["initialize", "initialized", "thread/start"][step++] ?? "mcpServerStatus/list")
    if (method === "initialized") return
    if (method === "thread/start") {
      assert.equal(params.ephemeral, true)
      assert.equal(params.sandbox, "read-only")
      assert.equal(params.approvalPolicy, "never")
    }
    let result = method === "initialize" ? {} : {thread:{id:"thread"}}
    if (method === "mcpServerStatus/list") {
      assert.equal(params.threadId, "thread")
      assert.equal(params.detail, "toolsAndAuthOnly")
      assert.equal(params.cursor, cursor)
      if (!pages.length && refresh) {
        if (!refresh.length) {
          require("node:fs").writeFileSync(${JSON.stringify(join(root, "refresh-stalled"))}, "")
          return
        }
        pages = refresh.slice()
      }
      if (!pages.length) return console.log(JSON.stringify({id,error:{message:"private"}}))
      const data = pages.shift()
      cursor = pages.length ? "next" : undefined
      result = {data, nextCursor:cursor ?? null}
    }
    console.log(JSON.stringify({method:"notification",params:{message:"private"}}))
    console.log(JSON.stringify({id,result}))
  })
}
`, { mode: 0o700 })
  const run = async (...args: string[]) => {
    const lines: string[] = []
    const code = await main(["connections", "check", ...args], { env, log: (line: string) => lines.push(line), ...options })
    const text = lines.join("\n")
    assert.doesNotMatch(text, /private|https?:|command-path/)
    return { code, text }
  }
  return Object.assign(run, { env })
}

describe("connections check", { concurrency: 4 }, () => {
test("checks exact URLs across pages and separates local servers, without calling tools", async t => {
  const drop = "https://drop.invalid/mcp?account=private"
  const run = fixture(t, [{ name: "Drop", url: drop }], [
    remote("alias", drop),
    { name: "github", transport: { type: "stdio", command: "command-path", args: ["private"] } },
  ], [[{ ...connected("alias"), httpUrl: drop }], [{ ...connected("github"), authStatus: "unsupported" }]])
  const { code, text } = await run("--json")
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(text), {
    toolsCalled: false, executor: false,
    connections: [
      { origin: "workspace", name: "Drop", server: "alias", status: "discovered", auth: "oAuth", tools: 1, executor: false },
      { origin: "local", name: "github", server: "github", status: "discovered", auth: "unsupported", tools: 1, executor: false },
    ],
  })
  assert.match((await run()).text, /No tools were called/)
})

test("a tool description with U+2028 and U+2029 does not break the Codex connection", async t => {
  const url = "https://app.invalid/mcp"
  const tools = { read: { description: "before\u2028middle\u2029after" } }
  const run = fixture(t, [{ name: "App", url }], [remote("app", url)], [[{ ...connected("app"), httpUrl: url, tools }]])
  const { code, text } = await run("--json")
  assert.equal(code, 0)
  assert.equal(JSON.parse(text).connections[0].status, "discovered")
})

test("two accounts at the same URL keep separate registrations", async t => {
  const url = "https://app.invalid/mcp"
  const run = fixture(t, [{ name: "App", url }], [remote("work", url), remote("personal", url)], [[
    { ...connected("work"), httpUrl: url, authStatus: "bearerToken" },
    { ...connected("personal"), httpUrl: url },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(text).connections, [
    { origin: "workspace", name: "App", server: "work", status: "discovered", auth: "bearerToken", tools: 1, executor: false },
    { origin: "workspace", name: "App", server: "personal", status: "discovered", auth: "oAuth", tools: 1, executor: false },
  ])
})

test("workspace entries can share one registration", async t => {
  const url = "https://app.invalid/mcp"
  const run = fixture(t, [{ name: "Work", url }, { name: "Personal", url }], [remote("app", url)], [[
    { ...connected("app"), httpUrl: url },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 0)
  assert.deepEqual(report(text).connections.map(row => [row.name, row.status]), [["Work", "discovered"], ["Personal", "discovered"]])
})

test("same name or origin does not match a different effective URL, including its query", async t => {
  const url = "https://app.invalid/mcp?account=one"
  const run = fixture(t, [{ name: "app", url }], [remote("app", url), remote("other", url)], [[
    { ...connected("app"), httpUrl: "https://app.invalid/mcp?account=two" },
    { ...connected("other"), httpOrigin: "https://other.invalid" },
    { ...connected("plugin"), httpUrl: "https://app.invalid/different" },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.deepEqual(report(text).connections.map(({ origin, name, status }) => [origin, name, status]), [
    ["workspace", "app", "missing"], ["local", "app", "discovered"],
    ["local", "other", "discovered"], ["local", "plugin", "discovered"],
  ])
})

test("reports OAuth, errors and unavailable runtimes even when a tool catalog is cached", async t => {
  const run = fixture(t, [], [
    { ...remote("disabled", "https://disabled.invalid"), enabled: false },
    { ...remote("signed-out", "https://signed-out.invalid"), auth_status: "not_logged_in" },
  ], [[
    { ...connected("oauth"), authStatus: "notLoggedIn" },
    { ...connected("auth"), runtimeStatus: "authenticationRequired" },
    { ...connected("error"), toolsError: "private" },
    { ...connected("failed"), runtimeStatus: "failed" },
    { ...connected("empty"), tools: {} },
    { ...connected("stale"), runtimeStatus: null },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.deepEqual(report(text).connections.map(row => row.status), [
    "login-required", "login-required", "failed", "failed", "no-tools", "unavailable", "disabled", "login-required",
  ])
  // A sign-in has a next command. A server that failed has none, because this command is that check.
  assert.deepEqual(report(text).connections.map(row => row.next), [
    "everyplace connections login oauth", "everyplace connections login auth", undefined, undefined, undefined, undefined, undefined,
    "everyplace connections login signed-out",
  ])
})

test("refreshes the whole inventory when a server is still starting with cached tools", async t => {
  const run = fixture(t, [], [], [[connected("other")], [{ ...connected("busy"), runtimeStatus: "starting" }]], [
    [connected("other")], [connected("busy")],
  ])
  const { code, text } = await run("--json")
  assert.equal(code, 0)
  assert.deepEqual(report(text).connections.map(({ name, status }) => [name, status]), [
    ["other", "discovered"], ["busy", "discovered"],
  ])
})

test("reports the last complete inventory when startup does not settle", { timeout: 12_000 }, async t => {
  const run = fixture(t, [], [], [[{ ...connected("busy"), runtimeStatus: "starting" }]], [], { startupWaitMs: 300 })
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.ok(existsSync(join(run.env.EVERYPLACE_HOME, "refresh-stalled")))
  assert.deepEqual(report(text).connections.map(({ name, status }) => [name, status]), [["busy", "unavailable"]])
})

test("keeps the row order and the first match for repeated names, addresses and origins", async t => {
  const url = (path: string) => `https://app.invalid/${path}`
  const run = fixture(t, [
    { name: "One", url: url("one") }, { name: "Hinted", url: url("hinted") }, { name: "New", url: url("new") },
    { name: "One again", url: url("one") }, { name: "Off", url: url("off") }, { name: "Moved", url: url("moved") },
  ], [
    remote("b", url("one")), remote("a", url("one")), { ...remote("a", url("new")), enabled: false },
    remote("hinted", url("hinted")), remote("hinted-too", url("hinted")), { ...remote("off", url("off")), enabled: false },
    remote("moved", url("moved")), { name: "shell", transport: { type: "stdio", command: "command-path" } },
  ], [[
    { ...connected("a"), httpUrl: url("one") }, { ...connected("a"), httpUrl: url("one"), authStatus: "bearerToken" },
    connected("hinted"), { ...connected("moved"), httpUrl: url("moved"), httpOrigin: "https://other.invalid" },
    { ...connected("plugin"), httpUrl: url("plugin") }, { ...connected("bare"), httpUrl: null },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.deepEqual(JSON.parse(text).connections.map((row: any) => [row.origin, row.name, row.server, row.status, row.auth]), [
    ["workspace", "One", "a", "discovered", "oAuth"],
    ["workspace", "One", "a", "discovered", "bearerToken"],
    ["workspace", "One", "b", "unavailable", "unknown"],
    ["workspace", "Hinted", "hinted-too", "unavailable", "unknown"],
    ["workspace", "New", "a", "disabled", "unknown"],
    ["workspace", "One again", "a", "discovered", "oAuth"],
    ["workspace", "One again", "a", "discovered", "bearerToken"],
    ["workspace", "One again", "b", "unavailable", "unknown"],
    ["workspace", "Off", "off", "disabled", "unknown"],
    ["workspace", "Moved", null, "missing", "unknown"],
    ["local", "hinted", "hinted", "discovered", "oAuth"],
    ["local", "moved", "moved", "discovered", "oAuth"],
    ["local", "plugin", "plugin", "discovered", "oAuth"],
    ["local", "bare", "bare", "discovered", "oAuth"],
    ["local", "shell", "shell", "unavailable", "unknown"],
  ])
})

test("an origin-only status cannot prove a workspace URL match", async t => {
  const url = "https://app.invalid/mcp?account=one"
  const run = fixture(t, [{ name: "app", url }], [remote("app", url)], [[
    { ...connected("app"), httpOrigin: "https://app.invalid" },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.deepEqual(report(text).connections.map(({ origin, status }) => [origin, status]), [
    ["workspace", "unavailable"], ["local", "discovered"],
  ])
})

test("flushes large JSON reports to a pipe before exiting with code 2", async t => {
  const connections = Array.from({ length: 2_000 }, (_, index) => ({ name: `app-${index}`, url: `https://app.invalid/${index}` }))
  const { env } = fixture(t, connections, [], [[]])
  const child = spawn("/bin/bash", ["-o", "pipefail", "-c", '"$@" | /bin/cat', "everyplace-pipe", process.execPath, "bin/everyplace.mjs", "connections", "check", "--json"], {
    cwd: new URL("../cli/", import.meta.url), env, stdio: ["ignore", "pipe", "inherit"],
  })
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  const chunks: Buffer[] = []
  for await (const chunk of child.stdout) chunks.push(chunk)
  assert.equal(await closed, 2)
  assert.equal(report(Buffer.concat(chunks).toString()).connections.length, connections.length)
})

test("flags hosted, self-hosted and local Executor by transport and hides sensitive names", async t => {
  const url = "https://mcp.executor.sh/mcp?connection=private"
  const run = fixture(t, [{ name: "acc_private123", url }], [
    remote("https://private.invalid", url),
    remote("alias", "https://other.invalid/mcp?connection=private"),
    { name: "local", transport: { type: "stdio", command: "/command-path/executor" } },
    remote("executor", "https://direct.invalid/mcp"),
  ], [[{ ...connected("https://private.invalid"), httpUrl: url }, ...["alias", "local", "executor"].map(connected)]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.equal(report(text).executor, true)
  assert.deepEqual(report(text).connections.map(row => row.executor), [true, true, true, false])
  assert.match((await run()).text, / · Executor/)
})

test("uses fixed errors for invalid input, Codex errors and missing programs", async t => {
  await assert.rejects(fixture(t, [{ name: "private", url: "private" }], [], [])(), /^Error: Cannot read connections.json\. Sync this profile first\.$/)
  await assert.rejects(fixture(t, [], [], [])(), /^Error: Cannot check MCP servers\. Check Codex and the selected CODEX_HOME\.$/)
  await assert.rejects(fixture(t, [], [], [])("--watch"), /Run everyplace connections check/)
  const root = mkdtempSync(join(tmpdir(), "everyplace-missing-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const check = () => main(["connections", "check"], { env: { EVERYPLACE_HOME: root, PATH: root } })
  await assert.rejects(check(), /Cannot read connections.json/)
  mkdirSync(join(root, "workspace"))
  writeFileSync(join(root, "workspace", "connections.json"), "[]")
  await assert.rejects(check(), /Cannot check MCP servers/)
})

test("warm Codex session reuses one process, recycles on config/auth change, and recovers from crash, timeout and idle", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-warm-session-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const codexHome = join(root, "codex-home")
  mkdirSync(codexHome)
  writeFileSync(join(codexHome, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const spawns = join(root, "spawns")
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync(${JSON.stringify(spawns)}, String(process.pid) + "\\n")
const server = { name: "docs", runtimeStatus: "connected", authStatus: "oAuth", environmentId: "scope", tools: { echo: { name: "echo" } } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t1" } } }))
  if (method === "mcpServerStatus/list") return console.log(JSON.stringify({ id, result: { data: [server] } }))
  if (method === "mcpServer/tool/call") {
    if (params.arguments.mode === "crash") process.exit(1)
    if (params.arguments.mode === "hang") return
    return console.log(JSON.stringify({ id, result: { ok: params.arguments.mode ?? "ok", pid: process.pid } }))
  }
  console.log(JSON.stringify({ id, result: {} }))
})
`, { mode: 0o700 })

  const env = { PATH: root, CODEX_HOME: codexHome }
  // The deadline covers starting the process, which takes over a second on a busy computer. Only the hung call waits for all of it.
  const session = createCodexMcpSession(env, codexHome, { idleMs: 80, timeoutMs: 3000 })
  t.after(() => session.close())
  const spawnCount = () => readFileSync(spawns, "utf8").trim().split("\n").length
  const call = (mode = "ok") => session.use(
    (servers: any[], invoke: any) => invoke(servers[0], "echo", { mode }),
    { waitFor: "docs" },
  )

  const first = await call("one")
  const second = await call("two")
  assert.equal(first.pid, second.pid)
  assert.equal(spawnCount(), 1)

  // Updating config.toml recycles the warm session on the next request.
  writeFileSync(join(codexHome, "config.toml"), 'mcp_oauth_credentials_store = "file"\n# changed config\n')
  const afterConfig = await call("config")
  assert.notEqual(afterConfig.pid, first.pid)
  assert.equal(spawnCount(), 2)

  // Creating or updating auth.json recycles the warm session too.
  writeFileSync(join(codexHome, "auth.json"), '{"token":"refreshed"}\n')
  const afterAuth = await call("auth")
  assert.notEqual(afterAuth.pid, afterConfig.pid)
  assert.equal(spawnCount(), 3)

  // A crash during a tool call fails that call and recovers on the next request.
  await assert.rejects(call("crash"), /Missing Codex response/)
  const afterCrash = await call("recovered")
  assert.notEqual(afterCrash.pid, afterAuth.pid)
  assert.equal(spawnCount(), 4)

  // A hung tool call times out, evicts the child, and recovers on the next request.
  await assert.rejects(call("hang"), /timed out/)
  const afterTimeout = await call("recovered-timeout")
  assert.notEqual(afterTimeout.pid, afterCrash.pid)
  assert.equal(spawnCount(), 5)

  // Idle eviction closes the child so a later request spawns fresh.
  await new Promise(resolve => setTimeout(resolve, 140))
  const afterIdle = await call("after-idle")
  assert.notEqual(afterIdle.pid, afterTimeout.pid)
  assert.equal(spawnCount(), 6)
})

// Calls take `ms` and log when they start and end, so a test sees which ones overlapped and which process served them.
function overlapFixture(t: TestContext, store: "file" | "auto", authStatus: string, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-overlap-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "config.toml"), `mcp_oauth_credentials_store = "${store}"\n`)
  const log = join(root, "log")
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync(${JSON.stringify(log)}, "spawn\\n")
const server = { name: "docs", runtimeStatus: "connected", authStatus: ${JSON.stringify(authStatus)}, environmentId: "scope", tools: { echo: { name: "echo" } } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t1" } } }))
  if (method === "mcpServerStatus/list") return console.log(JSON.stringify({ id, result: { data: [server] } }))
  if (method === "mcpServer/tool/call") {
    const { name, ms } = params.arguments
    fs.appendFileSync(${JSON.stringify(log)}, "start " + name + "\\n")
    return setTimeout(() => {
      fs.appendFileSync(${JSON.stringify(log)}, "end " + name + "\\n")
      console.log(JSON.stringify({ id, result: { name, pid: process.pid } }))
    }, ms)
  }
  console.log(JSON.stringify({ id, result: {} }))
})
`, { mode: 0o700 })
  const session = createCodexMcpSession({ PATH: root, CODEX_HOME: root }, root, { idleMs: 60, ...options })
  t.after(() => session.close())
  const call = (name: string, ms: number) => session.use((servers: any[], invoke: any) => invoke(servers[0], "echo", { name, ms }), { waitFor: "docs" })
  writeFileSync(log, "")
  const events = () => readFileSync(log, "utf8").trim().split("\n")
  return { root, session, call, events, wait: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) }
}

test("requests that arrive together share one Codex start and their calls overlap", async t => {
  const { call, events } = overlapFixture(t, "file", "oAuth")
  const [a, b, c] = await Promise.all([call("a", 80), call("b", 80), call("c", 80)])
  assert.equal(new Set([a.pid, b.pid, c.pid]).size, 1)
  assert.deepEqual(events().filter(event => event === "spawn"), ["spawn"])
  assert.deepEqual(events().slice(1, 4).sort(), ["start a", "start b", "start c"])
})

test("a request that arrives after the config changed does not use a start that began before it", async t => {
  const { root, call, events } = overlapFixture(t, "file", "oAuth")
  const before = call("before", 0)
  writeFileSync(join(root, "config.toml"), 'mcp_oauth_credentials_store = "file"\n# changed\n')
  const after = await call("after", 0)
  assert.notEqual((await before).pid, after.pid)
  assert.equal(events().filter(event => event === "spawn").length, 2)
})

test("a search that finds no public catalog answers from the start it asked for", async t => {
  const { session, events } = overlapFixture(t, "file", "oAuth", { docsAliases: new Set(["docs"]), timeoutMs: 5000 })
  const search = () => session.use((servers: any[], _: unknown, publicSearch: boolean) => [servers.length, publicSearch], { waitFor: "docs", search: true, publicOnly: true })
  assert.deepEqual(await Promise.all([search(), search()]), [[1, false], [1, false]])
  assert.equal(events().filter(event => event === "spawn").length, 1)
})

test("a request that needs a fresh Codex start does not close the one another request is using", async t => {
  const { call, events, wait } = overlapFixture(t, "auto", "oAuth")
  assert.equal((await call("warm", 0)).name, "warm")
  const first = call("first", 400)
  while (!events().includes("start first")) await wait(10)
  const second = await call("second", 10)
  assert.equal((await first).name, "first")
  assert.notEqual((await first).pid, second.pid)
  assert.equal(events().filter(event => event === "spawn").length, 3)
})

test("a request that times out does not stop another one on the same connection", async t => {
  const { call, events, wait } = overlapFixture(t, "file", "oAuth", { timeoutMs: 1000 })
  await call("warm", 0)
  const stuck = assert.rejects(call("stuck", 60_000), { code: "CODEX_TIMEOUT" })
  while (!events().includes("start stuck")) await wait(10)
  await wait(400)
  const healthy = call("healthy", 750)
  await stuck
  const { name, pid } = await healthy
  assert.equal(name, "healthy")
  assert.notEqual((await call("after", 0)).pid, pid)
  assert.equal(events().filter(event => event === "spawn").length, 2)
})

test("a finished request does not start the idle timer while another is still running", async t => {
  const { call, events, wait } = overlapFixture(t, "file", "bearerToken")
  await call("warm", 0)
  const long = call("long", 300)
  await wait(20)
  await call("short", 10)
  assert.equal((await long).name, "long")
  assert.equal(events().filter(event => event === "spawn").length, 1)
  await wait(150)
  assert.equal((await call("after", 0)).name, "after")
  assert.equal(events().filter(event => event === "spawn").length, 2)
})

test("a call to a connection that failed to start gets a new Codex process instead of the same failure", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-failed-start-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const spawns = join(root, "spawns")
  // Only the first process fails to start the connection, as when its server is briefly unreachable.
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const first = !fs.existsSync(${JSON.stringify(spawns)})
fs.appendFileSync(${JSON.stringify(spawns)}, "1")
const server = { name: "docs", runtimeStatus: first ? "failed" : "connected", authStatus: "bearerToken", tools: first ? {} : { echo: { name: "echo" } } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t1" } } }))
  if (method === "mcpServerStatus/list") return console.log(JSON.stringify({ id, result: { data: [server] } }))
  console.log(JSON.stringify({ id, result: {} }))
})
`, { mode: 0o700 })
  const session = createCodexMcpSession({ PATH: root, CODEX_HOME: root }, root)
  t.after(() => session.close())
  const status = (options: object) => session.use((servers: any[]) => servers[0].runtimeStatus, options)
  assert.equal(await status({ waitFor: "docs" }), "failed")
  // A search keeps the process, so one broken connection does not restart Codex on every search.
  assert.equal(await status({ waitForSet: new Set(["docs"]), search: true }), "failed")
  assert.equal(await status({ waitFor: "docs" }), "connected")
  assert.equal(readFileSync(spawns, "utf8"), "11")
})

for (const store of ["file", "keyring", "auto"]) {
  test(`warm session respects MCP account replacement and logout with ${store} storage`, async t => {
    const home = mkdtempSync(join(tmpdir(), "everyplace-account-"))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    writeFileSync(join(home, "config.toml"), `mcp_oauth_credentials_store = "${store}"\n`)
    writeFileSync(join(home, "auth.json"), "{}")
    const credentials = store === "file" ? ".credentials.json" : "mock-keyring"
    writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const store = ${JSON.stringify(credentials)}
const account = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")).account : null
const server = { name: "docs", runtimeStatus: "connected", authStatus: account ? "oAuth" : "notLoggedIn" }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "t" } }
  if (method === "mcpServerStatus/list") result = { data: [server] }
  if (method === "mcpServer/tool/call") result = { account }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
    const session = createCodexMcpSession({ PATH: home, CODEX_HOME: home }, home)
    t.after(() => session.close())
    const read = () => session.use(
      async ([server]: any[], invoke: any) => server.authStatus === "notLoggedIn" ? null : (await invoke(server, "read", {})).account,
      { waitFor: "docs" },
    )
    writeFileSync(join(home, credentials), '{"account":"A"}')
    assert.equal(await read(), "A")
    writeFileSync(join(home, credentials), '{"account":"B"}')
    assert.equal(await read(), "B")
    rmSync(join(home, credentials))
    assert.equal(await read(), null)
  })
}

test("startup wait expiry keeps the Codex reader open for subsequent tool calls", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-startup-reader-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const seen = new Set()
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t1" } } }))
  if (method === "mcpServerStatus/list") {
    const name = params.serverName
    if (seen.has(name) && name === "busy") return
    const runtimeStatus = seen.has(name) ? "connected" : "starting"
    seen.add(name)
    return console.log(JSON.stringify({ id, result: { data: [{ name, runtimeStatus, environmentId: "scope", tools: { ping: { name: "ping" } } }] } }))
  }
  if (method === "mcpServer/tool/call") {
    return console.log(JSON.stringify({ id, result: { content: [{ type: "text", text: "pong:" + params.tool }] } }))
  }
  console.log(JSON.stringify({ id, result: {} }))
})
`, { mode: 0o700 })

  const env = { PATH: root, CODEX_HOME: root }
  const reply = await withCodexMcp(env, root, (servers: any[], invoke: any) => {
    const ready = servers.find(server => server.name === "ready")
    assert.equal(ready.runtimeStatus, "connected")
    assert.equal(servers.find(server => server.name === "busy").runtimeStatus, "starting")
    return invoke(ready, "ping", {})
  }, {
    waitForSet: new Set(["busy", "ready"]), startupWaitMs: 300,
  })
  assert.deepEqual(reply, { content: [{ type: "text", text: "pong:ping" }] })
})

test("one classifier names the setup step, and a key that could read as a flag gets no command", () => {
  const url = "https://app.invalid/mcp"
  assert.equal(KEY.test("-rf"), false)
  assert.equal(setupStep({ name: "--help", url }, {}), undefined)
  assert.equal(setupStep({ name: "app", url }, { servers: { "-x": { url } } }), undefined)
  const live = (fields: object) => ({ name: "app", runtimeStatus: "connected", authStatus: "oAuth", ...fields })
  const step = (sources: object) => setupStep({ name: "app", url }, { servers: { app: { url } }, granted: ["app.read"], ...sources })?.setup
  assert.deepEqual(step({ live: [live({ authStatus: "notLoggedIn" })] }), { missing: "sign-in", command: "everyplace connections login app" })
  assert.equal(step({ listed: [{ name: "app", auth_status: "not_logged_in" }] })?.missing, "sign-in")
  assert.deepEqual(step({ live: [live({ runtimeStatus: "failed" })] }), { missing: "connection", command: "everyplace connections check" })
  assert.equal(step({ live: [live({ toolsError: "private" })] })?.missing, "connection")
  assert.deepEqual(step({ live: [live({})], granted: [] }), { missing: "grant", command: "everyplace connections grant app --reads" })
  assert.equal(step({ live: [live({})] }), undefined)
  // Signing in again does not help a disabled server or one still starting.
  assert.equal(step({ live: [live({ runtimeStatus: "starting" })] }), undefined)
  assert.equal(step({ live: [live({ runtimeStatus: "disabled" })] }), undefined)
  assert.equal(step({ servers: { app: { url, enabled: false } }, granted: [] }), undefined)
  // The same address written differently, or registered twice, is still registered.
  assert.equal(step({ servers: { app: { url: "https://APP.invalid/mcp" } } }), undefined)
  const twice = { old: { url }, app: { url } }
  assert.equal(step({ servers: twice, listed: [{ name: "old", auth_status: "not_logged_in" }] }), undefined)
  assert.equal(step({ servers: twice, granted: [] })?.command, "everyplace connections grant old --reads")
  assert.equal(setupStep({ name: "sk-" + "abcdefghij".repeat(3), url }, {}), undefined, "a name that looks like a secret gets no command")
})

test("a malformed config.toml fails with a fixed message that never quotes the secret", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-toml-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const secret = "GOCSPX-" + "s".repeat(28)
  const text = `[mcp_servers.google_calendar]\nurl = "https://calendarmcp.googleapis.com/mcp/v1"\nclient_secret = "${secret}\n`
  mkdirSync(join(root, "codex"))
  writeFileSync(join(root, "codex", "config.toml"), text)
  const fixed = /^config\.toml in the Codex home is not valid TOML\. Fix it and try again\.$/
  assert.throws(() => serversIn(text), (error: Error) => fixed.test(error.message) && !error.message.includes(secret))
  const env = { EVERYPLACE_HOME: root, EVERYPLACE_TEST_HOME: root, CODEX_HOME: join(root, "codex") }
  await assert.rejects(main(["connections", "login", "google_calendar"], { env, log: () => {} }), (error: Error) => fixed.test(error.message))
})

test("a 64-bit integer in config.toml does not make its servers unreadable", () => {
  const text = `[mcp_servers.docs]
url = "https://docs.example/mcp"
startup_timeout_sec = 30
limit = 9223372036854775807
`
  assert.deepEqual({ ...serversIn(text).docs }, { url: "https://docs.example/mcp", startup_timeout_sec: 30, limit: 9223372036854775807n })
})

test("offline access is appended to the address Codex printed without reserialising it", () => {
  const printed = "https://accounts.google.com/o/oauth2/v2/auth?client_id=a%2Bb&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fcb&scope=x+y&state=s~1*"
  assert.equal(offline(printed), printed + "&access_type=offline&prompt=consent")
  const asked = printed + "&prompt=select_account"
  assert.equal(offline(asked), asked + "&access_type=offline", "a parameter Codex set is left as it is")
  assert.equal(offline(printed + "&access_type=offline&prompt=consent"), printed + "&access_type=offline&prompt=consent")
  assert.equal(offline("https://login.example/authorize?state=s~1"), "https://login.example/authorize?state=s~1")
  assert.equal(URL_LINE.exec("Open this address:\nhttps://accounts.google.com/o/oauth2/v2/au"), null, "an address cut at a chunk boundary")
  assert.equal(URL_LINE.exec("https://accounts.google.com/o/oauth2/v2/auth?state=s~1\r\n")?.[1], "https://accounts.google.com/o/oauth2/v2/auth?state=s~1")
})

test("a server key with capitals can still be granted and revoked", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-keys-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: root, EVERYPLACE_HOME: root, CODEX_HOME: root }
  const run = (...args: string[]) => main(["connections", ...args], { env, log: () => {} })
  const reads = () => JSON.parse(readFileSync(join(root, "gateway", "grants.json"), "utf8")).reads
  await run("grant", "Linear", "list_issues")
  assert.deepEqual(reads(), ["Linear.list_issues"])
  await run("revoke", "Linear", "list_issues")
  assert.deepEqual(reads(), [])
  await assert.rejects(run("login", "Linear"), /Linear is not registered/)
})

test("grant refuses what would make the gateway refuse the whole grants file", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-grants-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: root, EVERYPLACE_HOME: root, CODEX_HOME: root }
  writeFileSync(join(root, "config.toml"), '[mcp_servers.docs]\nurl = "https://docs.invalid/mcp"\n')
  const grant = (...args: string[]) => main(["connections", "grant", ...args], { env, log: () => {} })
  const file = join(root, "gateway", "grants.json")
  assert.equal(await grant("docs", "list"), 0)
  const before = readFileSync(file, "utf8")
  await assert.rejects(grant("docs", "pages.list"), /Run everyplace connections/)
  await assert.rejects(grant("executor", "run"), /Run everyplace connections/)
  await assert.rejects(grant("docs.list", "--write", "--match", '{"id":1}'), /Keep write grants separate/)
  assert.equal(readFileSync(file, "utf8"), before)
  assert.equal(await grant("docs.save", "--write", "--match", '{"id":1}'), 0)
  await assert.rejects(grant("docs", "save"), /Keep write grants separate/)
})
})

test("warm Codex session caches healthy per-alias status and invalidates on error, fresh, TTL or config change", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-status-cache-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const codexHome = join(root, "codex-home")
  mkdirSync(codexHome)
  writeFileSync(join(codexHome, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const eventsFile = join(root, "events")
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const log = entry => fs.appendFileSync(${JSON.stringify(eventsFile)}, entry + "\\n")
log("spawn")
const servers = [
  { name: "alpha", runtimeStatus: "connected", authStatus: "oAuth", environmentId: "scope", tools: { echo: { name: "echo" } } },
  { name: "beta", runtimeStatus: "connected", authStatus: "oAuth", environmentId: "scope", tools: { echo: { name: "echo" } } },
]
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t1" } } }))
  if (method === "mcpServerStatus/list") {
    log("status:" + (params.serverName ?? "*"))
    return console.log(JSON.stringify({ id, result: { data: params.serverName ? servers.filter(s => s.name === params.serverName) : servers } }))
  }
  if (method === "mcpServer/tool/call") {
    if (params.arguments.mode === "rpc-error") return console.log(JSON.stringify({ id, error: { code: -32603, message: "boom" } }))
    if (params.arguments.mode === "tool-error") return console.log(JSON.stringify({ id, result: { isError: true, content: [{ type: "text", text: "err" }] } }))
    return console.log(JSON.stringify({ id, result: { ok: params.server } }))
  }
  console.log(JSON.stringify({ id, result: {} }))
})
`, { mode: 0o700 })

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const session = createCodexMcpSession({ PATH: root, CODEX_HOME: codexHome }, codexHome, { idleMs: 60_000 })
  t.after(() => session.close())
  const readEvents = () => readFileSync(eventsFile, "utf8").trim().split("\n")
  const statusCount = (name: string) => readEvents().filter(e => e === `status:${name}`).length
  const callOne = (alias: string, mode = "ok", opts: object = {}) => session.use(
    (servers: any[], invoke: any) => invoke(servers.find(s => s.name === alias), "echo", { mode }),
    { waitFor: alias, ...opts },
  )

  await callOne("alpha")
  await callOne("alpha")
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 1)
  assert.equal(readEvents().filter(e => e === "spawn").length, 1)

  // Partial cache hit on waitForSet queries only the uncached alias.
  await session.use(
    (servers: any[]) => assert.deepEqual(servers.map(s => s.name).sort(), ["alpha", "beta"]),
    { waitForSet: new Set(["alpha", "beta"]) },
  )
  assert.equal(statusCount("alpha"), 1)
  assert.equal(statusCount("beta"), 1)

  // Tool isError invalidates only that alias.
  await callOne("alpha", "tool-error")
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 2)
  assert.equal(statusCount("beta"), 1)

  // Codex RPC error invalidates that alias.
  await assert.rejects(callOne("alpha", "rpc-error"), { code: "CODEX_RPC" })
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 3)

  // fresh: true bypasses and clears the cached status for that alias.
  await callOne("alpha", "ok", { fresh: true })
  assert.equal(statusCount("alpha"), 4)
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 5)

  // search: true reuses warm cached status for healthy aliases and keeps the cache warm for subsequent reads.
  await session.use(() => {}, { waitFor: "alpha", search: true })
  assert.equal(statusCount("alpha"), 5)
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 5)

  // Advancing past the 30 s TTL forces a refresh.
  t.mock.timers.tick(30_001)
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 6)

  // Updating .credentials.json recycles the session and refreshes status.
  writeFileSync(join(codexHome, ".credentials.json"), '{"mcp":{}}')
  await callOne("alpha")
  assert.equal(statusCount("alpha"), 7)
  assert.equal(readEvents().filter(e => e === "spawn").length, 2)
})
