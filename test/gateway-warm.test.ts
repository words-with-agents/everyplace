import assert from "node:assert/strict"
import { createHook } from "node:async_hooks"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import { promisify } from "node:util"
import { Worker } from "node:worker_threads"
// @ts-expect-error plain JavaScript package
import { serveGateway } from "../cli/src/gateway.mjs"
// @ts-expect-error plain JavaScript package
import { closeWarm, prewarmWorker, runScript } from "../cli/src/gateway-code.mjs"
// @ts-expect-error plain JavaScript package
import { publicDocs, signInStamp } from "../cli/src/connections.mjs"

const execFileAsync = promisify(execFile)

test("warm searches and searches after reads keep the signed-out note until login, and refresh after writes", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-"))
  const writesFrom = join(home, "writes.json")
  writeFileSync(writesFrom, JSON.stringify({ "docs.save": { endpoint: "https://docs.example/mcp", match: "any" } }))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const read = { name: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const save = { name: "save", annotations: { readOnlyHint: false, destructiveHint: false } }
let tools = { read, save }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "warm" } })
  if (method === "mcpServer/tool/call") {
    if (params.tool === "save") tools = { save }
    return send({ content: [], structuredContent: { ok: true } })
  }
  if (method !== "mcpServerStatus/list") return send({})
  fs.appendFileSync("checks", "1")
  const name = params.serverName
  const signedOut = name === "other" && !fs.existsSync(".credentials.json")
  const server = { name, httpUrl: "https://" + name + ".example/mcp", tools, runtimeStatus: "connected", authStatus: signedOut ? "notLoggedIn" : "oAuth" }
  setTimeout(() => send({ data: [server] }), 20)
})
`, { mode: 0o700 })
  const input = new PassThrough()
  const output = new PassThrough()
  const done = serveGateway({ env: { PATH: home, CODEX_HOME: home }, home, input, output, writesFrom, allowed: ["docs.read", "other.read"] })
  t.after(async () => {
    input.end()
    await done
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  async function send(name: string, args: object = {}) {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n")
    const { result } = JSON.parse((await reply)[0].toString())
    assert.ok(!result.isError, result.content[0]?.text)
    return result
  }
  const paths = (result: any) => JSON.parse(result.content[0].text).map((tool: { path: string }) => tool.path)
  async function signedOut() {
    const result = await send("search")
    assert.deepEqual(paths(result), ["docs.read", "docs.save"])
    assert.match(result.content[1].text, /other \(is not signed in/)
  }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  await signedOut()
  const checks = () => readFileSync(join(home, "checks"), "utf8").length
  const counts = []
  for (const afterRead of [false, true]) {
    const samples = []
    const before = checks()
    for (let i = 0; i < 10; i++) {
      if (afterRead) await send("execute", { code: 'return await call("docs.read", {})' })
      const start = performance.now()
      await signedOut()
      samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    counts.push(checks() - before)
    t.diagnostic(`${afterRead ? "after read" : "signed out"} p50/max ${samples[4]!.toFixed(2)}/${samples[9]!.toFixed(2)} ms, ${counts.at(-1)} status requests`)
  }
  writeFileSync(join(home, ".credentials.json"), "{}")
  assert.deepEqual(paths(await send("search")), ["docs.read", "other.read", "docs.save"])
  const beforeWrite = checks()
  await send("write", { path: "docs.save", input: {} })
  // Only the modified server ("docs") is re-fetched; untouched "other" stays warm in state.servers.
  assert.deepEqual(paths(await send("search")), ["other.read", "docs.save"])
  assert.equal(checks() - beforeWrite, 2)
  assert.deepEqual(counts, [0, 0])
})

test("concurrent execute and search keep the search cache and skip redundant status requests", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-concurrent-"))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const names = ["srv_0", "srv_1", "srv_2", "srv_3", "srv_4"]
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const read = { name: "read", description: "Read item", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const servers = ${JSON.stringify(names)}.map(name => ({
  name, httpUrl: "https://" + name + ".example/mcp", tools: { read }, runtimeStatus: "connected", authStatus: "oAuth",
}))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "warm" } })
  if (method === "mcpServer/tool/call") {
    return setTimeout(() => send({ content: [{ type: "text", text: params.server }], structuredContent: { server: params.server } }), 40)
  }
  if (method !== "mcpServerStatus/list") return send({})
  fs.appendFileSync("status.log", (params.serverName ?? "*") + "\\n")
  if (fs.existsSync("missing")) return send({ data: [{ ...servers[0], tools: {} }] })
  send({ data: params.serverName ? servers.filter(s => s.name === params.serverName) : servers })
})
`, { mode: 0o700 })
  const input = new PassThrough()
  const output = new PassThrough()
  const waiters = new Map<number, (msg: any) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })
  const done = serveGateway({
    env: { PATH: home, CODEX_HOME: home }, home, input, output,
    allowed: names.map(name => `${name}.read`),
  })
  t.after(async () => {
    input.end()
    await done
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const send = (name: string, args: object = {}) => new Promise<any>(resolve => {
    const reqId = ++id
    waiters.set(reqId, msg => resolve(msg.result))
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })
  const statusCalls = () => readFileSync(join(home, "status.log"), "utf8").trim().split("\n").filter(Boolean)

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const cold = await send("search")
  assert.equal(JSON.parse(cold.content[0].text).length, 5)
  assert.equal(statusCalls().length, 5)

  const [exec0, warmSearch, exec1] = await Promise.all([
    send("execute", { code: 'return (await call("srv_0.read", {})).structuredContent.server' }),
    send("search", { query: "read" }),
    send("execute", { code: 'return (await call("srv_1.read", {})).structuredContent.server' }),
  ])
  assert.equal(JSON.parse(exec0.content[0].text), "srv_0")
  assert.equal(JSON.parse(exec1.content[0].text), "srv_1")
  assert.equal(JSON.parse(warmSearch.content[0].text).length, 5)
  assert.equal(statusCalls().length, 5)

  // Explicit endpoint pinning still verifies the live connection.
  const pinned = await send("execute", {
    code: 'return (await call("srv_0.read", {})).structuredContent.server',
    endpoints: { "srv_0.read": "https://srv_0.example/mcp" },
  })
  assert.equal(JSON.parse(pinned.content[0].text), "srv_0")
  assert.equal(statusCalls().length, 6)
  assert.equal(statusCalls().at(-1), "srv_0")

  // The pin cleared srv_0's cache. Retry a missing tool without searching.
  const read = { code: 'return (await call("srv_0.read", {})).structuredContent.server' }
  writeFileSync(join(home, "missing"), "")
  assert.equal((await send("execute", read)).isError, true)
  rmSync(join(home, "missing"))
  const retry = await send("execute", read)
  assert.equal(retry.isError, undefined, retry.content[0].text)
  assert.equal(JSON.parse(retry.content[0].text), "srv_0")
  assert.deepEqual(statusCalls().slice(6), ["srv_0", "srv_0"])
})

test("post-write search only re-fetches modified alias and concurrent cold executes coalesce to one status RPC", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-coalesce-"))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const names = ["s0", "s1", "s2", "s3", "s4"]
  const writesFrom = join(home, "writes.json")
  writeFileSync(writesFrom, JSON.stringify({ "s0.save": { endpoint: "https://s0.example/mcp", match: "any" } }))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const read = { name: "read", description: "Read item", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const save = { name: "save", description: "Save item", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: { type: "object" } }
const toolsByServer = Object.fromEntries(${JSON.stringify(names)}.map(n => [n, n === "s0" ? { read, save } : { read }]))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "warm" } })
  if (method === "mcpServer/tool/call") {
    if (params.tool === "save") toolsByServer.s0 = { save }
    return send({ content: [{ type: "text", text: params.server }], structuredContent: { server: params.server } })
  }
  if (method !== "mcpServerStatus/list") return send({})
  fs.appendFileSync("status.log", (params.serverName ?? "*") + "\\n")
  const name = params.serverName
  const row = { name, httpUrl: "https://" + name + ".example/mcp", tools: toolsByServer[name], runtimeStatus: "connected", authStatus: "oAuth" }
  setTimeout(() => send({ data: [row] }), 30)
})
`, { mode: 0o700 })
  const input = new PassThrough()
  const output = new PassThrough()
  const waiters = new Map<number, (msg: any) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })
  const done = serveGateway({
    env: { PATH: home, CODEX_HOME: home }, home, input, output, writesFrom,
    allowed: names.map(n => `${n}.read`),
  })
  t.after(async () => {
    input.end()
    await done
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const send = (name: string, args: object = {}) => new Promise<any>(resolve => {
    const reqId = ++id
    waiters.set(reqId, msg => resolve(msg.result))
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })
  const statusCalls = () => readFileSync(join(home, "status.log"), "utf8").trim().split("\n").filter(Boolean)

  // 4 concurrent cold execute calls to s0 coalesce onto 1 mcpServerStatus/list RPC.
  const results = await Promise.all([0, 1, 2, 3].map(() => send("execute", { code: 'return (await call("s0.read", {})).structuredContent.server' })))
  for (const r of results) assert.equal(JSON.parse(r.content[0].text), "s0")
  assert.deepEqual(statusCalls(), ["s0"])

  // Warm search discovers remaining 4 servers while reusing warm s0.
  const initialSearch = await send("search")
  assert.equal(JSON.parse(initialSearch.content[0].text).length, 6)
  assert.equal(statusCalls().length, 5)

  // Write invalidates s0 only; post-write search re-fetches ONLY s0 and keeps s1..s4 cached.
  await send("write", { path: "s0.save", input: {} })
  const beforePostWrite = statusCalls().length
  const afterWrite = await send("search")
  const foundPaths = JSON.parse(afterWrite.content[0].text).map((entry: { path: string }) => entry.path)
  assert.deepEqual(foundPaths, ["s1.read", "s2.read", "s3.read", "s4.read", "s0.save"])
  assert.deepEqual(statusCalls().slice(beforePostWrite), ["s0"])
})

test("prepared docs gateway under auto store reuses one Codex spawn across alternating search and execute while preserving publicSearch invariants", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-prepared-"))
  const data = join(home, "data")
  mkdirSync(data, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "config.toml"), `mcp_oauth_credentials_store = "auto"\n[mcp_servers.my-docs]\nurl = "${publicDocs}"\n`)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const tool = { name: "get-page", description: "Read docs", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const server = { name: "my-docs", httpUrl: ${JSON.stringify(publicDocs)}, httpOrigin: "https://vitehub.dev", runtimeStatus: "connected", authStatus: "unsupported", environmentId: "e", tools: { "get-page": tool } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "config/read") return send({ config: { mcp_oauth_credentials_store: "auto", mcp_servers: { "my-docs": { url: ${JSON.stringify(publicDocs)} } } } })
  if (method === "thread/start") {
    const mode = params.config?.mcp_oauth_credentials_store ?? "auto"
    fs.appendFileSync("spawns.log", mode + "\\n")
    return send({ thread: { id: mode } })
  }
  if (method === "mcpServerStatus/list") return send({ data: [server] })
  if (method === "mcpServer/tool/call") {
    // Public search thread must never serve execute.
    if (params.threadId === "disabled") return console.log(JSON.stringify({ id, error: { code: -32603, message: "public thread executed tool" } }))
    return send({ content: [{ type: "text", text: "ok" }], structuredContent: { ok: true, thread: params.threadId } })
  }
  send({})
})
`, { mode: 0o700 })
  const env = { PATH: home, CODEX_HOME: home }
  await serveGateway({ env, data, home, prepare: true, allowed: ["my-docs.get-page"] })
  const searchDir = join(data, "gateway-search")
  const indexFile = join(searchDir, readFileSync(join(home, "spawns.log"), "utf8") ? (await import("node:fs")).readdirSync(searchDir)[0]! : "")
  const preparedBefore = readFileSync(indexFile, "utf8")
  const preparedMtimeBefore = statSync(indexFile).mtimeMs
  writeFileSync(join(home, "spawns.log"), "")

  const input = new PassThrough()
  const output = new PassThrough()
  const waiters = new Map<number, (msg: any) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })
  const done = serveGateway({ env, data, home, input, output, allowed: ["my-docs.get-page"] })
  t.after(async () => {
    input.end()
    await done
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const send = (name: string, args: object = {}) => new Promise<any>(resolve => {
    const reqId = ++id
    waiters.set(reqId, msg => resolve(msg.result))
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })
  const spawns = () => readFileSync(join(home, "spawns.log"), "utf8").trim().split("\n").filter(Boolean)

  // First search hits prepared index with 0 spawns.
  const s1 = await send("search")
  assert.equal(JSON.parse(s1.content[0].text)[0].path, "my-docs.get-page")
  assert.deepEqual(spawns(), [])

  // Alternating execute <-> search reuses the single auto Codex spawn.
  for (let i = 0; i < 3; i++) {
    const ex = await send("execute", { code: 'return (await call("my-docs.get-page", {})).structuredContent' })
    assert.deepEqual(JSON.parse(ex.content[0].text), { ok: true, thread: "auto" })
    const s = await send("search")
    assert.equal(JSON.parse(s.content[0].text)[0].path, "my-docs.get-page")
  }
  assert.deepEqual(spawns(), ["auto"])
  // Non-public session never overwrote or deleted the prepared search index.
  assert.equal(readFileSync(indexFile, "utf8"), preparedBefore)
  assert.equal(statSync(indexFile).mtimeMs, preparedMtimeBefore)
})

test("setupEntries runs codex mcp list in parallel with session.use and hits stamp cache on warm search", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-setup-"))
  const store = join(home, "store")
  mkdirSync(store, { recursive: true })
  writeFileSync(join(store, "connections.json"), JSON.stringify([
    { name: "alpha", url: "https://alpha.example/mcp" },
    { name: "extra", url: "https://extra.example/mcp" },
  ]))
  writeFileSync(join(home, "config.toml"), `mcp_oauth_credentials_store = "file"
[mcp_servers.alpha]
url = "https://alpha.example/mcp"
[mcp_servers.extra]
url = "https://extra.example/mcp"
`)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  fs.appendFileSync("timeline.log", "list_start:" + Date.now() + "\\n")
  setTimeout(() => {
    fs.appendFileSync("timeline.log", "list_end:" + Date.now() + "\\n")
    process.stdout.write(JSON.stringify([
      { name: "alpha", auth_status: "o_auth" },
      { name: "extra", auth_status: "not_logged_in" },
    ]))
  }, 120)
  return
}
const read = { name: "read", description: "Read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const server = { name: "alpha", httpUrl: "https://alpha.example/mcp", runtimeStatus: "connected", authStatus: "oAuth", tools: { read } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "t" } })
  if (method === "mcpServerStatus/list") {
    fs.appendFileSync("timeline.log", "status_start:" + Date.now() + "\\n")
    return setTimeout(() => {
      fs.appendFileSync("timeline.log", "status_end:" + Date.now() + "\\n")
      send({ data: [server] })
    }, 120)
  }
  send({})
})
`, { mode: 0o700 })
  const input = new PassThrough()
  const output = new PassThrough()
  const waiters = new Map<number, (msg: any) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })
  const done = serveGateway({
    env: { PATH: home, CODEX_HOME: home }, home, store, input, output,
    allowed: ["alpha.read"],
  })
  t.after(async () => {
    input.end()
    await done
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const send = (name: string, args: object = {}) => new Promise<any>(resolve => {
    const reqId = ++id
    waiters.set(reqId, msg => resolve(msg.result))
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })

  const cold = await send("search")
  const items = JSON.parse(cold.content[0].text)
  assert.equal(items.find((e: any) => e.path === "extra")?.setup?.missing, "sign-in")

  // Verify codex mcp list started BEFORE mcpServerStatus/list finished (parallel execution).
  const events = Object.fromEntries(readFileSync(join(home, "timeline.log"), "utf8").trim().split("\n").map(line => {
    const [k, v] = line.split(":")
    return [k, Number(v)]
  }))
  assert.ok(events.list_start < events.status_end, `expected list_start (${events.list_start}) < status_end (${events.status_end})`)

  // Warm searches hit the setupEntries stamp cache without calling codex mcp list again.
  for (let i = 0; i < 5; i++) {
    const warm = await send("search", { query: "extra" })
    assert.equal(JSON.parse(warm.content[0].text)[0]?.setup?.missing, "sign-in")
  }
  const listStarts = readFileSync(join(home, "timeline.log"), "utf8").trim().split("\n").filter(l => l.startsWith("list_start:")).length
  assert.equal(listStarts, 1)

  // Updating connections.json invalidates the stamp cache immediately.
  writeFileSync(join(store, "connections.json"), JSON.stringify([
    { name: "alpha", url: "https://alpha.example/mcp" },
    { name: "extra", url: "https://extra.example/mcp" },
    { name: "added", url: "https://added.example/mcp" },
  ]))
  const updated = await send("search", { query: "added" })
  assert.equal(JSON.parse(updated.content[0].text)[0]?.setup?.missing, "registration")
})

test("search-only and rejected execute spawn 0 workers, while valid cold execute prewarms and reuses 1 worker", async t => {
  await closeWarm()
  let spawns = 0
  let firstSpawnAt = 0
  const hook = createHook({
    init(_id, type) {
      if (type === "WORKER") {
        spawns++
        if (!firstSpawnAt) firstSpawnAt = Date.now()
      }
    },
  }).enable()
  const home = mkdtempSync(join(tmpdir(), "gateway-prewarm-gate-"))
  const writesFrom = join(home, "writes.json")
  writeFileSync(writesFrom, JSON.stringify({ "docs.save": { endpoint: "https://docs.example/mcp", match: "any" } }))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const read = { name: "read", description: "Read docs", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const save = { name: "save", description: "Save docs", annotations: { readOnlyHint: false, destructiveHint: false }, inputSchema: { type: "object" } }
const watch = { name: "get_watch_prompt", description: "Watch", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const servers = {
  docs: { name: "docs", httpUrl: "https://docs.example/mcp", tools: { read, save }, runtimeStatus: "connected", authStatus: "oAuth" },
  drop: { name: "drop", httpUrl: "https://drop.example/mcp", httpOrigin: "https://drop.example", serverInfo: { name: "drop" }, tools: { get_watch_prompt: watch }, runtimeStatus: "connected", authStatus: "oAuth" },
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "t" } })
  if (method === "mcpServer/tool/call") {
    return send({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }], structuredContent: { ok: true } })
  }
  if (method === "mcpServerStatus/list") {
    return setTimeout(() => {
      fs.writeFileSync("status-end.txt", String(Date.now()))
      const list = params.serverName ? [servers[params.serverName]].filter(Boolean) : Object.values(servers)
      send({ data: list })
    }, 100)
  }
  send({})
})
`, { mode: 0o700 })

  const input = new PassThrough()
  const output = new PassThrough()
  interface RpcReply {
    id?: number
    error?: { code: number; message: string }
    result?: { isError?: boolean; content: Array<{ text: string }> }
  }
  const waiters = new Map<number, (msg: RpcReply) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg: RpcReply = JSON.parse(line)
      if (typeof msg.id === "number") {
        waiters.get(msg.id)?.(msg)
        waiters.delete(msg.id)
      }
    }
  })
  const done = serveGateway({
    env: { PATH: home, CODEX_HOME: home }, home, input, output, writesFrom,
    allowed: ["docs.read", "drop.get_watch_prompt"],
  })
  t.after(async () => {
    hook.disable()
    input.end()
    await done
    await closeWarm()
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const call = (name: string, args: object = {}) => new Promise<RpcReply>(resolve => {
    const reqId = ++id
    waiters.set(reqId, resolve)
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })

  // Search-only requests spawn 0 workers.
  const searchRes = await call("search")
  assert.ok(searchRes.result)
  const warmSearchRes = await call("search", { query: "docs" })
  assert.ok(warmSearchRes.result)
  assert.equal(spawns, 0, "search-only must spawn 0 workers")

  // Rejected execute requests spawn 0 workers.
  for (const badArgs of [
    { code: "" },
    { code: 42 },
    { code: 'return await call("docs.save", {})' },
    { code: 'return await call("other.read", {})' },
    { code: 'return await call("docs.read", {})', endpoints: { "docs.read": "ftp://bad.example" } },
    { code: 'return [await call("drop.get_watch_prompt", {}), await call("docs.read", {})]' },
  ]) {
    const reply = await call("execute", badArgs)
    assert.ok(reply.error || reply.result?.isError)
  }
  assert.equal(spawns, 0, "rejected execute calls must spawn 0 workers")

  // Valid cold remote execute (pinned endpoint forces a live status RPC) prewarms 1 worker before session.use() finishes and reuses it.
  rmSync(join(home, "status-end.txt"), { force: true })
  const execPromise = call("execute", {
    code: 'return (await call("docs.read", {})).structuredContent.ok',
    endpoints: { "docs.read": "https://docs.example/mcp" },
  })
  // Wait a tick for serveGateway to pass validation and call prewarmWorker() before session.use() resolves.
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(spawns, 1, "prewarmWorker should spawn 1 worker while session.use is in flight")
  const execReply = await execPromise
  assert.ok(execReply.result && !execReply.result.isError, execReply.result?.content[0]?.text)
  assert.equal(JSON.parse(execReply.result.content[0]!.text), true)
  assert.equal(spawns, 1, "runScript must reuse the prewarmed worker instead of spawning a second one")
  const statusEndAt = Number(readFileSync(join(home, "status-end.txt"), "utf8"))
  assert.ok(firstSpawnAt <= statusEndAt, `expected worker spawn (${firstSpawnAt}) <= status end (${statusEndAt})`)
})

test("prewarmed worker after session.use failure or timeout does not hang process exit", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-prewarm-exit-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }))
  if (method === "thread/start") return console.log(JSON.stringify({ id, result: { thread: { id: "t" } } }))
  // Crash on mcpServerStatus/list so session.use() fails after prewarmWorker() already spawned a worker.
  if (method === "mcpServerStatus/list") process.exit(1)
})
`, { mode: 0o700 })

  const gatewayModule = new URL("../cli/src/gateway.mjs", import.meta.url).href
  const script = `
    import { PassThrough } from "node:stream"
    import { serveGateway } from ${JSON.stringify(gatewayModule)}
    const input = new PassThrough()
    const output = new PassThrough()
    let reply = ""
    output.on("data", chunk => { reply += chunk })
    const done = serveGateway({
      env: { PATH: ${JSON.stringify(home)}, CODEX_HOME: ${JSON.stringify(home)} },
      home: ${JSON.stringify(home)},
      input,
      output,
      allowed: ["docs.read"],
    })
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code: 'return await call("docs.read", {})' } } }) + "\\n")
    input.end()
    await done
    const parsed = JSON.parse(reply.trim())
    if (!parsed.result?.isError) process.exit(2)
  `
  const started = Date.now()
  await execFileAsync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000 })
  assert.ok(Date.now() - started < 5000, "process with unconsumed prewarmed worker must exit promptly")
})

test("concurrent cold execute respects MAX_WARM and never over-prewarms", async t => {
  await closeWarm()
  let spawns = 0
  const hook = createHook({ init(_id, type) { if (type === "WORKER") spawns++ } }).enable()
  const home = mkdtempSync(join(tmpdir(), "gateway-prewarm-max-"))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const read = { name: "read", description: "Read docs", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
const server = { name: "docs", httpUrl: "https://docs.example/mcp", tools: { read }, runtimeStatus: "connected", authStatus: "oAuth" }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "t" } })
  if (method === "mcpServerStatus/list") return setTimeout(() => send({ data: [server] }), 80)
  if (method === "mcpServer/tool/call") {
    return setTimeout(() => send({ content: [{ type: "text", text: JSON.stringify(params.arguments) }], structuredContent: params.arguments }), 60)
  }
  send({})
})
`, { mode: 0o700 })

  const input = new PassThrough()
  const output = new PassThrough()
  interface RpcReply {
    id?: number
    result?: { isError?: boolean; content: Array<{ text: string }> }
  }
  const waiters = new Map<number, (msg: RpcReply) => void>()
  let buf = ""
  output.on("data", chunk => {
    buf += chunk
    for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (!line.trim()) continue
      const msg: RpcReply = JSON.parse(line)
      if (typeof msg.id === "number") {
        waiters.get(msg.id)?.(msg)
        waiters.delete(msg.id)
      }
    }
  })
  const done = serveGateway({
    env: { PATH: home, CODEX_HOME: home }, home, input, output,
    allowed: ["docs.read"],
  })
  t.after(async () => {
    hook.disable()
    input.end()
    await done
    await closeWarm()
    rmSync(home, { recursive: true, force: true })
  })
  let id = 0
  const call = (name: string, args: object = {}) => new Promise<RpcReply>(resolve => {
    const reqId = ++id
    waiters.set(reqId, resolve)
    input.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method: "tools/call", params: { name, arguments: args } }) + "\n")
  })

  // 6 concurrent cold execute calls only prewarm 1 worker during session.use(), then cap parked pool at MAX_WARM=4.
  const wave1Promise = Promise.all(
    Array.from({ length: 6 }, (_, i) => call("execute", { code: `return (await call("docs.read", { i: ${i} })).structuredContent.i` })),
  )
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(spawns, 1, "concurrent cold execute must prewarm at most 1 worker while pool is empty")
  const wave1 = await wave1Promise
  assert.deepEqual(wave1.map(r => JSON.parse(r.result!.content[0]!.text)), [0, 1, 2, 3, 4, 5])
  assert.equal(spawns, 4, "serveGateway MAX_IN_FLIGHT=4 and MAX_WARM=4 cap total spawned workers at 4")

  // Calling prewarmWorker when pool is already warm is a no-op.
  assert.equal(prewarmWorker(), false)
  assert.equal(spawns, 4)

  // Next wave of 4 concurrent runs reuses the 4 pooled workers with 0 new spawns.
  const wave2 = await Promise.all(
    Array.from({ length: 4 }, (_, i) => call("execute", { code: `return (await call("docs.read", { i: ${i} })).structuredContent.i` })),
  )
  assert.deepEqual(wave2.map(r => JSON.parse(r.result!.content[0]!.text)), [0, 1, 2, 3])
  assert.equal(spawns, 4)

  // While 4 workers are active (pool temporarily empty), prewarmWorker() respects MAX_WARM and spawns 0 workers.
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let prewarmedWhileActive: boolean | undefined
  const activeWave = Promise.all(Array.from({ length: 4 }, (_, i) =>
    runScript(`return (await call("s.ok", { i: ${i} })).i`, async (_path: string, arg: object) => {
      if (++arrived === 4) {
        prewarmedWhileActive = prewarmWorker()
        release()
      }
      await gate
      return { result: arg }
    }),
  ))
  await activeWave
  assert.equal(prewarmedWhileActive, false, "prewarmWorker must not exceed MAX_WARM while 4 workers are active")
  assert.equal(spawns, 4)
})

test("renewing a token can reorder saved sign-ins and scopes", t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-stamp-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  function stamp(rows: object) {
    writeFileSync(join(home, ".credentials.json"), JSON.stringify(rows))
    return signInStamp(home)
  }
  const docs = { server_name: "docs", client_id: "docs", scopes: ["read", "write"], access_token: "old" }
  const mail = { server_name: "mail", client_id: "mail" }
  const original = stamp({ docs, mail })
  assert.notEqual(stamp({ account: { id: "A" } }).identity, stamp({ account: { id: "other" } }).identity)
  assert.equal(stamp({ mail, docs: { ...docs, scopes: ["write", "read"], access_token: "new" } }).identity, original.identity)
  assert.equal(stamp({ docs: { ...docs, refresh_token: "rotated" }, mail }).identity, original.identity)
  assert.notEqual(stamp({ docs: { ...docs, account_id: "other" }, mail }).identity, original.identity)
  assert.notEqual(stamp({ docs }).identity, original.identity)
  assert.notEqual(stamp({ docs: { ...docs, scopes: ["read"] }, mail }).identity, original.identity)
  assert.notEqual(stamp({ docs: { ...docs, client_id: "other" }, mail }).identity, original.identity)
})

test("a token renewed during a search keeps its results, and a replaced sign-in asks to search again", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-renewal-"))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  const signIn = { server_name: "docs", server_url: "https://docs.example/mcp", client_id: "first", access_token: "old", expires_at: 1 }
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ docs: signIn }))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const read = { name: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "warm" } })
  if (method !== "mcpServerStatus/list") return send({})
  fs.appendFileSync("checks", "1")
  const saved = JSON.parse(fs.readFileSync(".credentials.json", "utf8"))
  Object.assign(saved.docs, { access_token: "renewed-" + Date.now(), expires_at: Date.now() })
  if (fs.existsSync("replace")) saved.docs.client_id = "second"
  fs.writeFileSync(".credentials.json", JSON.stringify(saved))
  send({ data: [{ name: "docs", httpUrl: "https://docs.example/mcp", tools: { read }, runtimeStatus: "connected", authStatus: "oAuth" }] })
})
`, { mode: 0o700 })
  async function open(run: (search: () => Promise<any>) => Promise<void>) {
    const input = new PassThrough()
    const output = new PassThrough()
    const done = serveGateway({ env: { PATH: home, CODEX_HOME: home }, home, input, output, allowed: ["docs.read"] })
    let id = 0
    await run(async () => {
      const reply = once(output, "data")
      input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "search", arguments: {} } }) + "\n")
      return JSON.parse((await reply)[0].toString()).result
    })
    input.end()
    await done
  }
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await open(async search => {
    for (let i = 0; i < 2; i++) assert.match((await search()).content[0].text, /"docs\.read"/)
    assert.equal(readFileSync(join(home, "checks"), "utf8").length, 1, "the second search reads the cache")
  })
  writeFileSync(join(home, "replace"), "")
  await open(async search => {
    const result = await search()
    assert.ok(result.isError)
    assert.match(result.content[0].text, /changed during search/)
  })
})

test("a script whose thread waits for a CPU keeps its running time and still ends at the request's deadline", async t => {
  await closeWarm()
  t.after(closeWarm)
  if (!Worker.prototype.cpuUsage) return t.skip("Requires worker CPU sampling")
  const code = `let sum = 0; for (let i = 0; i < 3; i++) sum += (await call("docs.read", { i })).i; return sum`
  const echo = async (_path: string, input: object) => ({ result: input })
  const post = Worker.prototype.postMessage
  // The engine's thread gets each message late and uses no CPU meanwhile, as when other processes hold every core.
  t.mock.method(Worker.prototype, "postMessage", function (this: Worker, message: unknown) {
    setTimeout(() => post.call(this, message), 400)
  })
  assert.deepEqual(await runScript(code, echo, { runMs: 250 }), { text: "3" })

  // A thread that never gets a CPU neither answers nor ends.
  t.mock.method(Worker.prototype, "postMessage", () => {})
  const terminate = Worker.prototype.terminate
  t.mock.method(Worker.prototype, "terminate", function (this: Worker) {
    void terminate.call(this)
    return new Promise(() => {})
  })
  const starved = await runScript(code, echo, { runMs: 250, deadline: performance.now() + 600 })
  assert.match(starved.stopped, /did not finish within the 45 seconds/)
})

test("a request that expires during worker startup reports the deadline", async t => {
  await closeWarm()
  t.after(closeWarm)
  const result = await runScript("return 1", assert.fail, { deadline: performance.now() })
  assert.match(result.stopped, /did not finish within the 45 seconds/)
})

test("a loop still stops on Node versions without worker CPU sampling", async t => {
  await closeWarm()
  t.after(closeWarm)
  const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "cpuUsage")
  if (descriptor) {
    Object.defineProperty(Worker.prototype, "cpuUsage", { value: undefined })
    t.after(() => { Object.defineProperty(Worker.prototype, "cpuUsage", descriptor) })
  }
  const result = await runScript("while (true) {}", assert.fail, { runMs: 100 })
  assert.match(result.stopped, /more than 2 seconds/)
})

test("a read the gateway makes itself ends with the request and is named", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-warm-local-"))
  const helper = join(home, "actions")
  const pid = join(home, "pid")
  // The helper ends at once, but its child holds the output open, so stopping the helper does not end the read.
  writeFileSync(helper, `#!/bin/sh\nsleep 10 &\necho $! > '${pid}'\n`, { mode: 0o700 })
  t.after(() => {
    try { process.kill(Number(readFileSync(pid, "utf8"))) } catch {}
    rmSync(home, { recursive: true, force: true })
  })
  // Starting the first script thread can take longer than this request's second.
  assert.deepEqual(await runScript("return 1", assert.fail), { text: "1" })
  const input = new PassThrough()
  const output = new PassThrough()
  const began = performance.now()
  const done = serveGateway({ env: { PATH: home, CODEX_HOME: home, EVERYPLACE_ACTIONS_HELPER: helper }, home, input, output, requestMs: 1000, allowed: ["everyplace.actions-access"] })
  const code = 'return await call("everyplace.actions-access", { repository: "example/project" })'
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute", arguments: { code } } }) + "\n")
  const { result } = JSON.parse(String((await once(output, "data"))[0]))
  const ms = performance.now() - began
  await done
  assert.match(result.content[0].text, /^Read 1 \(everyplace\.actions-access\) ran out of time/)
  assert.ok(ms < 5000, `answered after ${ms} ms`)
})
