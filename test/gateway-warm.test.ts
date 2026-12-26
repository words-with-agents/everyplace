import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
// @ts-expect-error plain JavaScript package
import { serveGateway } from "../cli/src/gateway.mjs"
// @ts-expect-error plain JavaScript package
import { publicDocs } from "../cli/src/connections.mjs"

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
