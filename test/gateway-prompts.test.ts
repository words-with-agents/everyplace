import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { createInterface } from "node:readline"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { one } from "./gateway-script.ts"

// Synthetic Codex app server. Each profile's servers come from servers.json in its CODEX_HOME,
// and every tool call is logged to that profile's own `calls` file.
const codex = `#!${process.execPath}
const fs = require("node:fs")
const home = process.env.CODEX_HOME
const servers = JSON.parse(fs.readFileSync(home + "/servers.json", "utf8"))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  if (method === "prompts/get" || method === "prompts/list") throw new Error("not an app-server method")
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: params.serverName ? servers.filter(s => s.name === params.serverName) : servers }
  else if (method === "mcpServer/tool/call") {
    fs.appendFileSync(home + "/calls", params.server + "." + params.tool + " " + JSON.stringify(params.arguments) + "\\n")
    const mode = params.arguments.mode
    if (mode === "down") return console.log(JSON.stringify({ id, error: { message: "private upstream detail" } }))
    const text = "Brief on " + (params.arguments.topic ?? "nothing")
    const content = {
      fail: [{ type: "text", text: "private failure" }],
      image: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      many: Array(9).fill({ type: "text", text }),
      large: [{ type: "text", text: "x".repeat(40_000) }],
      split: [{ type: "text", text: "token=" }, { type: "text", text: "synthetic-value" }],
      splitMessages: [{ type: "text", text: "Details" }, { type: "text", text: "token=" }, { type: "text", text: "synthetic-value" }],
      secret: [{ type: "text", text: "token=private-document-value" }],
      two: [{ type: "text", text }, { type: "text", text: "Second part." }],
      foreign: [{ type: "text", text: "Watch URL for x: https://other.example/api/watch?key=" + "a".repeat(90) + "\\nKeep safe." }],
    }[mode] ?? [{ type: "text", text, _meta: "private" }]
    result = { content, structuredContent: { private: true }, isError: mode === "fail", _meta: "private" }
  }
  console.log(JSON.stringify({ id, result }))
})
`

const readOnly = { readOnlyHint: true }
const brief = { name: "brief", description: "Write a topic brief", annotations: readOnly, inputSchema: { type: "object",
  properties: { topic: { type: "string", description: "Subject" }, mode: { type: "string" }, depth: { type: "number" } }, required: ["topic"] } }
const notes = { name: "notes", runtimeStatus: "connected", environmentId: "scope", tools: {
  brief,
  other: { ...brief, name: "other" },
  write: { ...brief, name: "write", annotations: { readOnlyHint: false } },
  undeclared: { ...brief, name: "undeclared", annotations: undefined },
  numeric: { ...brief, name: "numeric", inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } },
  secret: { ...brief, name: "secret", description: "token=private-schema-value" },
} }
const masked = { ...notes, name: "masked", httpUrl: "https://mcp.executor.sh/mcp?connection=x" }
const drop = { name: "reviews", serverInfo: { name: "drop" }, httpOrigin: "https://drop.example", runtimeStatus: "connected",
  authStatus: "oAuth", environmentId: "scope", tools: { get_watch_prompt: { ...brief, name: "get_watch_prompt", inputSchema: {
    type: "object", properties: { mode: { type: "string" } } } } } }

function profile(t: TestContext, servers: object[]) {
  const home = mkdtempSync(join(tmpdir(), "gateway-prompts-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "bin"))
  writeFileSync(join(home, "bin", "codex"), codex, { mode: 0o700 })
  writeFileSync(join(home, "servers.json"), JSON.stringify(servers))
  const log = join(home, "calls")
  return { home, env: { PATH: join(home, "bin") }, calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] }
}

async function run(env: object, home: string, flags: string[], requests: object[]) {
  const input = Readable.from(requests.map((r, id) => JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n"))
  const output = new PassThrough()
  let text = ""
  output.on("data", chunk => text += chunk)
  assert.equal(await main(["gateway", "--codex-home", home, ...flags], { env, input, output }), 0)
  assert.ok(!/private|ephemeral|executor|https?:/.test(text))
  return text.trim().split("\n").map(line => JSON.parse(line)).filter(reply => "id" in reply).sort((a, b) => a.id - b.id)
}

const get = (name: unknown, args?: unknown) => ({ method: "prompts/get", params: { name, arguments: args } })

describe("gateway-prompts", { concurrency: 6 }, () => {
test("a --prompt grant serves one read-only tool as a tool-backed prompt and grants no tool access", async t => {
  const { home, env, calls } = profile(t, [notes])
  const [init, , list, prompt, two, search, call] = await run(env, home, ["--prompt", "notes.brief"], [
    { method: "initialize", params: {} }, { method: "prompts/list" }, { method: "prompts/list" }, get("notes.brief", { topic: "tides" }),
    get("notes.brief", { topic: "tides", mode: "two" }),
    { method: "tools/call", params: { name: "search", arguments: {} } },
    { method: "tools/call", params: { name: "execute", arguments: one("notes.brief", { topic: "tides" }) } },
  ])
  assert.deepEqual(init.result.capabilities, { tools: {}, prompts: { listChanged: true } })
  assert.deepEqual(list.result.prompts, [{ name: "notes.brief", description: "Write a topic brief", arguments: [
    { name: "topic", description: "Subject", required: true }, { name: "mode", required: false },
  ], _meta: { "everyplace/backing": "tool" } }])
  assert.deepEqual(prompt.result, { description: "Write a topic brief",
    messages: [{ role: "user", content: { type: "text", text: "Brief on tides" } }] })
  assert.deepEqual(two.result.messages.map((m: { content: { text: string } }) => m.content.text), ["Brief on tides", "Second part."])
  assert.deepEqual(JSON.parse(search.result.content[0].text), [])
  assert.equal(call.result.isError, true)
  assert.deepEqual(calls(), ['notes.brief {"topic":"tides"}', 'notes.brief {"topic":"tides","mode":"two"}'])
})

// Claude Code offers no tool until prompts/list answers.
test("the first prompt list does not wait for Codex, and a notification announces the prompts", async t => {
  const { home, env } = profile(t, [notes])
  const ready = join(home, "ready")
  // Codex starts only once the test allows it.
  writeFileSync(join(home, "bin", "codex"), codex.replace("\n", `
while (!require("node:fs").existsSync(${JSON.stringify(ready)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
`), { mode: 0o700 })
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = createInterface({ input: output })[Symbol.asyncIterator]()
  const send = (id: number, method: string) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method }) + "\n")
  const next = async () => JSON.parse((await lines.next()).value)
  const done = main(["gateway", "--codex-home", home, "--prompt", "notes.brief"], { env, input, output })
  send(1, "prompts/list")
  send(2, "tools/list")
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: 1, result: { prompts: [] } })
  assert.equal((await next()).id, 2)
  writeFileSync(ready, "")
  assert.deepEqual(await next(), { jsonrpc: "2.0", method: "notifications/prompts/list_changed" })
  send(3, "prompts/list")
  assert.deepEqual((await next()).result.prompts.map((p: { name: string }) => p.name), ["notes.brief"])
  input.end()
  assert.equal(await done, 0)
})

test("ungranted, writable, masked, secret and unfillable tools are never listed or called", async t => {
  const { home, env, calls } = profile(t, [notes, masked])
  const granted = ["notes.write", "notes.undeclared", "notes.numeric", "notes.secret", "masked.brief", "notes.absent"]
  const replies = await run(env, home, granted.flatMap(path => ["--prompt", path]), [
    { method: "prompts/list" }, { method: "prompts/list" }, ...[...granted, "notes.other", "notes.brief"].map(name => get(name, { topic: "x", id: "1" })),
  ])
  assert.deepEqual(replies[1].result.prompts, [])
  assert.ok(replies.slice(2).every(reply => reply.error?.code === -32602))
  for (const flags of [["--prompt", "executor.brief"], ["--prompt", "notes.*"], ["--prompt", "a.b.c"], ["--prompt", "notes.ghp_" + "a".repeat(36)], ["--allow", "notes.brief", "--prompt", "executor.brief"]])
    await assert.rejects(run(env, home, flags, []), /gateway/)
  assert.deepEqual(calls(), [])
})

test("malformed prompt requests are refused before any call", async t => {
  const { home, env, calls } = profile(t, [notes])
  const replies = await run(env, home, ["--prompt", "notes.brief"], [
    { method: "prompts/get", params: {} }, get(1), get("notes.brief", []), get("notes.brief", { topic: 1 }),
    get("notes.brief", { topic: "x", depth: "2" }), get("notes.brief", { mode: "x" }), get("notes.brief", { topic: "x".repeat(4097) }),
    get("notes.brief", { topic: "x", other: "y" }), get("NOTES.brief", { topic: "x" }),
  ])
  assert.ok(replies.every(reply => reply.error?.code === -32602 && !reply.result))
  assert.deepEqual(calls(), [])
})

test("upstream errors and unsafe or oversized content become errors without content", async t => {
  const { home, env, calls } = profile(t, [notes])
  const modes = ["fail", "down", "image", "many", "large", "secret", "split", "splitMessages"]
  const replies = await run(env, home, ["--prompt", "notes.brief"], modes.map(mode => get("notes.brief", { topic: "x", mode })))
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.error?.code, -32603, modes[index])
    assert.equal(reply.result, undefined, modes[index])
  }
  assert.equal(calls().length, modes.length)
})

test("prompt grants stay inside the selected Codex home", async t => {
  const work = profile(t, [notes])
  const home = profile(t, [drop])
  const flags = ["--prompt", "notes.brief", "--prompt", "reviews.get_watch_prompt"]
  const [, workList, workGet] = await run(work.env, work.home, flags, [{ method: "prompts/list" }, { method: "prompts/list" }, get("reviews.get_watch_prompt")])
  const [, homeList, homeGet] = await run(home.env, home.home, flags, [{ method: "prompts/list" }, { method: "prompts/list" }, get("notes.brief", { topic: "x" })])
  assert.deepEqual(workList.result.prompts.map((p: { name: string }) => p.name), ["notes.brief"])
  assert.deepEqual(homeList.result.prompts.map((p: { name: string }) => p.name), ["reviews.get_watch_prompt"])
  assert.equal(workGet.error.code, -32602)
  assert.equal(homeGet.error.code, -32602)
  assert.deepEqual([work.calls(), home.calls()], [[], []])
})

test("a Drop watch tool under --prompt keeps the watch screening", async t => {
  const { home, env, calls } = profile(t, [drop])
  const [foreign, large] = await run(env, home, ["--prompt", "reviews.get_watch_prompt"], [
    get("reviews.get_watch_prompt", { mode: "foreign" }), get("reviews.get_watch_prompt", { mode: "large" }),
  ])
  assert.equal(foreign.error.code, -32603)
  assert.equal(large.error?.code, -32603)
  assert.deepEqual(calls(), ['reviews.get_watch_prompt {"mode":"foreign"}', 'reviews.get_watch_prompt {"mode":"large"}'])
})

test("ungranted and oversized prompts/get short-circuit without starting Codex", async t => {
  const home = mkdtempSync(join(tmpdir(), "gateway-prompts-short-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, "bin"))
  const spawns = join(home, "spawns")
  writeFileSync(join(home, "bin", "codex"), `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(spawns)}, "1")
process.exit(1)
`, { mode: 0o700 })
  const replies = await run({ PATH: join(home, "bin") }, home, ["--prompt", "notes.brief"], [
    get("notes.other", { topic: "x" }),
    get("notes.brief", { topic: "x".repeat(4097) }),
  ])
  assert.equal(replies[0].error?.code, -32602)
  assert.equal(replies[1].error?.code, -32602)
  assert.equal(existsSync(spawns), false)
})
})
