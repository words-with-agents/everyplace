import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
// @ts-expect-error plain JavaScript package
import { serveGateway } from "../cli/src/gateway.mjs"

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
  await send("write", { path: "docs.save", input: {} })
  assert.deepEqual(paths(await send("search")), ["docs.save"])
  assert.deepEqual(counts, [0, 10])
})
