import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

type Row = { origin: string, name: string, status: string, executor: boolean }
const report = (text: string): { executor: boolean, connections: Row[] } => JSON.parse(text)

const remote = (name: string, url: string) => ({ name, enabled: true, transport: { type: "streamable_http", url, http_headers: { custom: "private" } } })
const connected = (name: string) => ({ name, authStatus: "oAuth", runtimeStatus: "connected", tools: { read: { description: "private" } } })

function fixture(t: TestContext, connections: unknown, configured: unknown[], pages: unknown[][]) {
  const root = mkdtempSync(join(tmpdir(), "loadout-codex-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { PATH: root, LOADOUT_HOME: root, CODEX_HOME: join(root, "codex-profile") }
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
  const pages = ${JSON.stringify(pages)}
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
      assert.equal(params.cursor, step === 4 ? undefined : "next")
      if (!pages.length) return console.log(JSON.stringify({id,error:{message:"private"}}))
      result = {data:pages.shift(), nextCursor:pages.length ? "next" : null}
    }
    console.log(JSON.stringify({method:"notification",params:{message:"private"}}))
    console.log(JSON.stringify({id,result}))
  })
}
`, { mode: 0o700 })
  return async (...args: string[]) => {
    const lines: string[] = []
    const code = await main(["connections", "check", ...args], { env, log: (line: string) => lines.push(line) })
    const text = lines.join("\n")
    assert.doesNotMatch(text, /private|https?:|command-path/)
    return { code, text }
  }
}

test("checks exact URLs across pages and separates local servers, without calling tools", async t => {
  const drop = "https://drop.invalid/mcp?account=private"
  const run = fixture(t, [{ name: "Drop", url: drop }], [
    remote("alias", drop),
    { name: "github", transport: { type: "stdio", command: "command-path", args: ["private"] } },
  ], [[connected("alias")], [{ ...connected("github"), authStatus: "unsupported" }]])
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
    { ...connected("busy"), runtimeStatus: "starting" },
    { ...connected("stale"), runtimeStatus: null },
  ]])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.deepEqual(report(text).connections.map(row => row.status), [
    "login-required", "login-required", "failed", "failed", "no-tools", "unavailable", "unavailable", "disabled", "login-required",
  ])
})

test("flags hosted, self-hosted and local Executor by transport and hides sensitive names", async t => {
  const url = "https://mcp.executor.sh/mcp?connection=private"
  const run = fixture(t, [{ name: "acc_private123", url }], [
    remote("https://private.invalid", url),
    remote("alias", "https://other.invalid/mcp?connection=private"),
    { name: "local", transport: { type: "stdio", command: "/command-path/executor" } },
    remote("executor", "https://direct.invalid/mcp"),
  ], [["https://private.invalid", "alias", "local", "executor"].map(connected)])
  const { code, text } = await run("--json")
  assert.equal(code, 2)
  assert.equal(report(text).executor, true)
  assert.deepEqual(report(text).connections.map(row => row.executor), [true, true, true, false])
  assert.match((await run()).text, / · Executor/)
})

test("uses fixed errors for invalid input, Codex errors and missing programs", async t => {
  await assert.rejects(fixture(t, [{ name: "private", url: "private" }], [], [])(), /^Error: Cannot read connections.json\. Sync this workspace first\.$/)
  await assert.rejects(fixture(t, [], [], [])(), /^Error: Cannot check MCP servers\. Check Codex and the selected CODEX_HOME\.$/)
  await assert.rejects(fixture(t, [], [], [])("--watch"), /Run loadout connections check/)
  const root = mkdtempSync(join(tmpdir(), "loadout-missing-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const check = () => main(["connections", "check"], { env: { LOADOUT_HOME: root, PATH: root } })
  await assert.rejects(check(), /Cannot read connections.json/)
  mkdirSync(join(root, "workspace"))
  writeFileSync(join(root, "workspace", "connections.json"), "[]")
  await assert.rejects(check(), /Cannot check MCP servers/)
})
