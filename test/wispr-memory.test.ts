import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Input schemas of the Wispr Flow MCP tools (https://api.wisprflow.ai/connect/mcp, tools/list on 2026-12-14).
const string = { type: "string" }
const searchMemory = {
  type: "object", required: ["query"],
  properties: { query: { type: "string", minLength: 2, maxLength: 100 }, prefix: string, cursor: string },
}
const searchNotes = {
  type: "object",
  properties: {
    query: string, field: { type: "string", enum: ["title", "content", "both"] }, since: string, until: string,
    limit: { type: "integer", minimum: 1 }, cursor: string,
  },
}
const SearchMemory = v.strictObject({
  query: v.pipe(v.string(), v.minLength(2), v.maxLength(100)), prefix: v.optional(v.string()), cursor: v.optional(v.string()),
})
const SearchNotes = v.strictObject({
  query: v.optional(v.string()), field: v.optional(v.picklist(["title", "content", "both"])),
  since: v.optional(v.pipe(v.string(), v.isoTimestamp())), until: v.optional(v.pipe(v.string(), v.isoTimestamp())),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200))), cursor: v.optional(v.string()),
})

const read = { readOnlyHint: true }
const tool = (name: string, inputSchema: object = { type: "object" }, annotations: object = read) =>
  [name, { name, description: `Synthetic ${name}`, inputSchema, annotations }]
const MEMORY = [tool("search_memory", searchMemory), tool("list_memory_files"), tool("get_memory_files")]
const NOTES = [tool("search_scratchpad_notes", searchNotes), tool("get_scratchpad_note")]
const MEETINGS = [tool("search_meetings"), tool("get_meeting")]
const WRITE = [tool("edit_memory", { type: "object" }, { readOnlyHint: false, destructiveHint: true })]
const wispr = (tools: unknown[][], extra = {}) =>
  ({ name: "wispr", runtimeStatus: "connected", authStatus: "oAuth", environmentId: "local", tools: Object.fromEntries(tools), ...extra })

const grants = {
  memory: ["wispr.search_memory"],
  notes: ["wispr.search_scratchpad_notes"],
  meetings: ["wispr.search_meetings", "wispr.get_meeting"],
}
const memoryCall = { path: "wispr.search_memory", input: { query: "synthetic", prefix: "knowledge/" } }
const notesCall = { path: "wispr.search_scratchpad_notes", input: { query: "synthetic", field: "title", limit: 5 } }
type Reply = { result: { content: { text: string }[], isError?: boolean } }

// A fake `codex app-server` that reports the profile's servers.json and logs each tool call.
function profiles(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wispr-memory-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const servers = JSON.parse(fs.readFileSync("servers.json", "utf8"))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "thread" } }
  else if (method === "mcpServerStatus/list") result = { data: servers }
  else if (method === "mcpServer/tool/call") {
    fs.appendFileSync("calls", JSON.stringify({ tool: params.tool, arguments: params.arguments }) + "\\n")
    result = { content: [{ type: "text", text: JSON.stringify({ matches: [{ path: "knowledge/synthetic.md", line: 1, text: "Synthetic line" }] }) }] }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  return (name: string, servers: object[]) => {
    const home = join(root, name)
    mkdirSync(home)
    writeFileSync(join(home, "servers.json"), JSON.stringify(servers))
    const gateway = async (allow: string[], requests: object[]) => {
      const lines = requests.map((params, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n")
      const output = new PassThrough()
      let text = ""
      output.on("data", chunk => text += chunk)
      const flags = ["--codex-home", home, ...allow.flatMap(path => ["--allow", path])]
      assert.equal(await main(["gateway", ...flags], { env: { PATH: root, CODEX_HOME: "/wrong" }, input: Readable.from(lines), output }), 0)
      return text.trim().split("\n").map(line => JSON.parse(line) as Reply)
    }
    const check = async (allow: string[]) => {
      const [listed] = await gateway(allow, [{ name: "search", arguments: JSON.parse(blocks("json search")[0]!) }])
      return (JSON.parse(listed!.result.content[0]!.text) as { path: string }[]).map(entry => entry.path)
    }
    const calls = () => {
      const log = join(home, "calls")
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
    }
    return { gateway, check, calls }
  }
}

const unavailable = (reply: Reply | undefined) => {
  assert.equal(reply?.result.isError, true)
  assert.match(reply!.result.content[0]!.text, /Tool unavailable/)
}

test("the capability check reveals extra grants from other servers before any read", async t => {
  const other = { ...wispr([tool("search_issues")]), name: "linear" }
  const profile = profiles(t)("mixed", [wispr(MEMORY), other])
  assert.deepEqual(await profile.check([...grants.memory, "linear.search_issues"]), [
    "wispr.search_memory", "linear.search_issues",
  ])
  assert.deepEqual(profile.calls(), [])
})

test("a memory-only profile exposes Memory to its own grant and nothing to the notes grant", async t => {
  const profile = profiles(t)("memory-only", [wispr([...MEMORY, ...MEETINGS])])
  assert.deepEqual(await profile.check(grants.memory), ["wispr.search_memory"])
  assert.deepEqual(await profile.check(grants.notes), [])
  const [described, searched, notes] = await profile.gateway(grants.memory, [
    { name: "describe", arguments: { path: "wispr.search_memory" } },
    { name: "call", arguments: memoryCall },
    { name: "call", arguments: notesCall },
  ])
  assert.deepEqual(JSON.parse(described!.result.content[0]!.text).inputSchema, searchMemory)
  assert.match(searched!.result.content[0]!.text, /Synthetic line/)
  unavailable(notes)
  assert.deepEqual(profile.calls(), [{ tool: "search_memory", arguments: memoryCall.input }])
})

test("a notes-only profile exposes notes to their own grant and nothing to the Memory grant", async t => {
  const profile = profiles(t)("notes-only", [wispr([...NOTES, ...MEETINGS])])
  assert.deepEqual(await profile.check(grants.notes), ["wispr.search_scratchpad_notes"])
  assert.deepEqual(await profile.check(grants.memory), [])
  const [described, searched, memory] = await profile.gateway(grants.notes, [
    { name: "describe", arguments: { path: "wispr.search_scratchpad_notes" } },
    { name: "call", arguments: notesCall },
    { name: "call", arguments: memoryCall },
  ])
  assert.deepEqual(JSON.parse(described!.result.content[0]!.text).inputSchema, searchNotes)
  assert.equal(searched!.result.isError, undefined)
  unavailable(memory)
  assert.deepEqual(profile.calls(), [{ tool: "search_scratchpad_notes", arguments: notesCall.input }])
})

test("each grant sees only its own read on a profile that has both, and never the Memory write", async t => {
  const profile = profiles(t)("both", [wispr([...MEMORY, ...NOTES, ...MEETINGS, ...WRITE])])
  assert.deepEqual(await profile.check(grants.memory), ["wispr.search_memory"])
  assert.deepEqual(await profile.check(grants.notes), ["wispr.search_scratchpad_notes"])
  // A registration that also allows the write or a second read is reported, not silently narrowed.
  assert.deepEqual(await profile.check([...grants.memory, "wispr.edit_memory"]), ["wispr.search_memory"])
  assert.deepEqual(await profile.check([...grants.memory, ...grants.notes]), ["wispr.search_memory", "wispr.search_scratchpad_notes"])
  const [write] = await profile.gateway([...grants.memory, "wispr.edit_memory"], [
    { name: "call", arguments: { path: "wispr.edit_memory", input: { memory_token: "synthetic", operations: [] } } },
  ])
  unavailable(write)
  assert.deepEqual(profile.calls(), [])
})

test("partial access: a combined grant shows only the capability the account has", async t => {
  const profile = profiles(t)("partial", [wispr([...MEMORY, tool("search_scratchpad_notes", searchNotes, {})])])
  assert.deepEqual(await profile.check([...grants.memory, ...grants.notes]), ["wispr.search_memory"])
  const [notes] = await profile.gateway([...grants.memory, ...grants.notes], [{ name: "call", arguments: notesCall }])
  unavailable(notes)
  assert.deepEqual(profile.calls(), [])
})

test("meeting grants alone give no access to Memory or notes", async t => {
  const profile = profiles(t)("meetings", [wispr([...MEMORY, ...NOTES, ...MEETINGS])])
  const visible = await profile.check(grants.meetings)
  assert.deepEqual(visible, ["wispr.search_meetings", "wispr.get_meeting"])
  const replies = await profile.gateway(grants.meetings, [
    { name: "describe", arguments: { path: "wispr.search_memory" } },
    { name: "call", arguments: memoryCall },
    { name: "call", arguments: notesCall },
    { name: "execute", arguments: { calls: [memoryCall] } },
  ])
  replies.forEach(unavailable)
  assert.deepEqual(profile.calls(), [])
})

test("a denied or signed-out connection leaves both capabilities unavailable", async t => {
  const make = profiles(t)
  for (const [name, server] of [
    ["signed-out", wispr([...MEMORY, ...NOTES], { authStatus: "notLoggedIn" })],
    ["failed", wispr([...MEMORY, ...NOTES], { runtimeStatus: "failed" })],
    ["unannotated", wispr([...MEMORY, ...NOTES].map(([name, spec]) => [name, { ...spec as object, annotations: undefined }]))],
  ] as const) {
    const profile = make(name, [server])
    assert.deepEqual(await profile.check(grants.memory), [], name)
    assert.deepEqual(await profile.check(grants.notes), [], name)
    const [memory] = await profile.gateway(grants.memory, [{ name: "call", arguments: memoryCall }])
    unavailable(memory)
    assert.deepEqual(profile.calls(), [], name)
  }
})

test("the wrong profile exposes neither capability, even with the grants registered", async t => {
  const make = profiles(t)
  make("personal", [wispr([...MEMORY, ...NOTES])])
  const work = make("work", [{ ...wispr([tool("search_issues")]), name: "linear" }])
  assert.deepEqual(await work.check([...grants.memory, ...grants.notes]), [])
  const [memory, notes] = await work.gateway([...grants.memory, ...grants.notes], [
    { name: "call", arguments: memoryCall }, { name: "call", arguments: notesCall },
  ])
  unavailable(memory)
  unavailable(notes)
  assert.deepEqual(work.calls(), [])
})

const skill = readFileSync("plugins/everyplace/skills/wispr-memory/SKILL.md", "utf8")
const blocks = (kind: string) => [...skill.matchAll(new RegExp("```" + kind + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)

test("each registration in the skill allows exactly its capability's read", () => {
  for (const [name, capability] of [["wispr-memory", "memory"], ["wispr-notes", "notes"]] as const) {
    const [block] = blocks(`toml ${name}`)
    assert.ok(block, name)
    const args = JSON.parse(/^args = (.+)$/m.exec(block)![1]!) as string[]
    assert.deepEqual(args.filter((_, index) => args[index - 1] === "--allow"), grants[capability])
    assert.equal(args.filter(arg => arg === "--allow").length, 1)
  }
  assert.doesNotMatch(skill, /--allow", "wispr\.(search_meetings|get_meeting|edit_memory|get_memory_files|get_scratchpad_note)/)
})

test("the skill's searches match the provider schema and stay narrow", () => {
  const calls = blocks("json call").map(block => JSON.parse(block) as { path: string, input: object })
  const memory = calls.find(call => call.path === "wispr.search_memory")
  const notes = calls.find(call => call.path === "wispr.search_scratchpad_notes")
  assert.equal(calls.length, 2)
  const memoryInput = v.parse(SearchMemory, memory?.input)
  assert.ok(memoryInput.prefix, "Memory searches name a folder")
  const notesInput = v.parse(SearchNotes, notes?.input)
  assert.ok(notesInput.query && notesInput.field === "title" && notesInput.since)
  assert.ok(notesInput.limit !== undefined && notesInput.limit <= 25)
})
