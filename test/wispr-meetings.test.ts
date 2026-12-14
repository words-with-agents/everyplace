import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript skill script
import { EXIT, readChunk, run, transcriptContract } from "../plugins/everyplace/skills/wispr-meetings/scripts/wispr-meetings.mjs"

// Synthetic transcript only. No live meeting text belongs in this file.
const transcript = Array.from({ length: 5 }, (_, i) => `Speaker ${i % 2 ? "B" : "A"}: synthetic line ${i + 1}.`).join("\n")
const meetingSchema = {
  type: "object", required: ["meeting_id"], additionalProperties: false,
  properties: {
    meeting_id: { type: "string" }, view_transcript: { type: "boolean" },
    char_limit: { type: "integer" }, offset: { type: "integer" },
  },
}

// A fake Codex app server that serves the servers listed in $CODEX_HOME/fixture.json and logs every tool call.
const fakeCodex = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path")
const home = process.env.CODEX_HOME
const fixture = JSON.parse(fs.readFileSync(path.join(home, "fixture.json"), "utf8"))
const ro = { readOnlyHint: true }
const tools = {
  search_meetings: { name: "search_meetings", description: "Search meetings", annotations: ro, inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  get_meeting: { name: "get_meeting", description: "Get a meeting", annotations: ro, inputSchema: fixture.schema },
  rename_meeting: { name: "rename_meeting", description: "Rename a meeting", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
}
const servers = fixture.servers.map(server => ({ environmentId: "local", runtimeStatus: "connected", authStatus: "oAuth", tools, ...server }))
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "t" } }
  else if (method === "mcpServerStatus/list") result = { data: servers }
  else if (method === "mcpServer/tool/call") {
    fs.appendFileSync(path.join(home, "calls"), JSON.stringify({ tool: params.tool, arguments: params.arguments }) + "\\n")
    if (params.tool === "search_meetings") result = { content: [{ type: "text", text: JSON.stringify([{ id: "m-1", title: "Synthetic sync" }]) }] }
    else {
      const { offset, char_limit } = params.arguments
      const text = ${JSON.stringify(transcript)}.slice(offset, offset + char_limit)
      const next = offset + char_limit < ${transcript.length} ? offset + char_limit : null
      result = fixture.paging === "server"
        ? { content: [{ type: "text", text }], structuredContent: { meeting: { transcript: text }, next_offset: next } }
        : fixture.paging === "secret" ? { content: [{ type: "text", text: "token=synthetic-secret-value" }] }
        : { content: [{ type: "text", text }] }
    }
  }
  console.log(JSON.stringify({ id, result }))
})
`

function profiles(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wispr-meetings-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "codex"), fakeCodex, { mode: 0o700 })
  const cli = resolve("cli/bin/everyplace.mjs")
  writeFileSync(join(bin, "everyplace"), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o700 })
  const profile = (name: string, fixture: object) => {
    const home = join(root, name)
    mkdirSync(home)
    writeFileSync(join(home, "fixture.json"), JSON.stringify({ schema: meetingSchema, paging: "server", ...fixture }))
    return home
  }
  const personal = profile("personal", { servers: [{ name: "wispr" }] })
  const work = profile("work", { servers: [{ name: "drop", tools: {} }] })
  const env = { PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: personal }
  const exec = async (args: string[]) => {
    const lines: string[] = []
    const code = await run(args, { env, write: (line: string) => lines.push(line) })
    return { code, out: lines.map(line => JSON.parse(line)) }
  }
  const calls = (home: string) => existsSync(join(home, "calls"))
    ? readFileSync(join(home, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : []
  return { personal, work, profile, exec, calls }
}

test("check verifies the transcript contract without reading a meeting", async t => {
  const { personal, exec, calls } = profiles(t)
  const { code, out } = await exec(["check", "--codex-home", personal])
  assert.equal(code, EXIT.ok)
  assert.deepEqual(out, [{ status: "ready", paths: ["wispr.search_meetings", "wispr.get_meeting"], reads: 0 }])
  assert.deepEqual(calls(personal), [])
})

test("a profile without the grant reports it distinctly and confirms isolation", async t => {
  const { personal, work, profile, exec, calls } = profiles(t)
  // CODEX_HOME points at Personal. The Work check must still read only the Work profile.
  const missing = await exec(["check", "--codex-home", work])
  assert.equal(missing.code, EXIT.grant)
  assert.equal(missing.out[0].status, "grant-unavailable")
  assert.deepEqual(missing.out[0].missing, ["wispr.search_meetings", "wispr.get_meeting"])

  const isolated = await exec(["check", "--codex-home", work, "--expect", "unavailable"])
  assert.equal(isolated.code, EXIT.ok)
  assert.equal(isolated.out[0].status, "isolated")
  const leaked = await exec(["check", "--codex-home", personal, "--expect", "unavailable"])
  assert.equal(leaked.code, EXIT.isolation)
  assert.equal(leaked.out[0].status, "isolation-broken")

  const reads = await exec(["transcript", "--codex-home", work, "--meeting", "m-1"])
  assert.equal(reads.code, EXIT.grant)
  const signedOut = profile("signed-out", { servers: [{ name: "wispr", authStatus: "notLoggedIn" }] })
  assert.equal((await exec(["check", "--codex-home", signedOut])).out[0].status, "grant-unavailable")
  assert.deepEqual([...calls(work), ...calls(personal), ...calls(signedOut)], [])
})

test("transcript reads consecutive chunks with the server's next offset", async t => {
  const { personal, exec, calls } = profiles(t)
  const { code, out } = await exec(["transcript", "--codex-home", personal, "--meeting", "m-1", "--char-limit", "40", "--max-chunks", "10"])
  assert.equal(code, EXIT.ok)
  assert.equal(out.map(chunk => chunk.text).join(""), transcript)
  assert.deepEqual(out.map(chunk => chunk.offset), out.map((_, i) => i * 40))
  assert.ok(out.every(chunk => chunk.status === "chunk" && chunk.paging === "server"))
  assert.equal(out.at(-1).nextOffset, null)
  const made = calls(personal)
  assert.ok(made.every(call => call.tool === "get_meeting"))
  assert.deepEqual(made[1].arguments, { meeting_id: "m-1", view_transcript: true, char_limit: 40, offset: 40 })
})

test("transcript infers paging from plain text and stops at --max-chunks", async t => {
  const { profile, exec } = profiles(t)
  const plain = profile("plain", { servers: [{ name: "wispr" }], paging: "text" })
  const first = await exec(["transcript", "--codex-home", plain, "--meeting", "m-1", "--char-limit", "30", "--max-chunks", "2"])
  assert.equal(first.code, EXIT.ok)
  assert.deepEqual(first.out.map(line => line.status), ["chunk", "chunk", "more"])
  assert.equal(first.out[1].paging, "inferred")
  const rest = await exec(["transcript", "--codex-home", plain, "--meeting", "m-1", "--char-limit", "30", "--offset", String(first.out[2].nextOffset), "--max-chunks", "10"])
  assert.equal([...first.out.slice(0, 2), ...rest.out].map(line => line.text).join(""), transcript)
})

test("search, changed schemas, withheld reads and broken profiles stay distinct", async t => {
  const { personal, profile, exec, calls } = profiles(t)
  const found = await exec(["search", "--codex-home", personal, "--input", '{"query":"sync"}'])
  assert.deepEqual(found.out, [{ status: "ok", result: [{ id: "m-1", title: "Synthetic sync" }] }])
  assert.deepEqual(calls(personal), [{ tool: "search_meetings", arguments: { query: "sync" } }])

  const changed = profile("changed", { servers: [{ name: "wispr" }], schema: { ...meetingSchema, properties: { meeting_id: { type: "string" } } } })
  const contract = await exec(["transcript", "--codex-home", changed, "--meeting", "m-1"])
  assert.equal(contract.code, EXIT.contract)
  assert.deepEqual(contract.out[0].missingFields, ["view_transcript", "char_limit", "offset"])
  assert.deepEqual(calls(changed), [])

  const secret = profile("secret", { servers: [{ name: "wispr" }], paging: "secret" })
  assert.deepEqual((await exec(["transcript", "--codex-home", secret, "--meeting", "m-1"])).out, [{ status: "withheld" }])

  const broken = profile("broken", {})
  rmSync(join(broken, "fixture.json"))
  for (const home of [broken, join(personal, "missing")]) {
    const down = await exec(["check", "--codex-home", home])
    assert.equal(down.code, EXIT.profile)
    assert.equal(down.out[0].status, "profile-unavailable")
  }

  assert.equal((await exec(["check", "--codex-home", "relative"])).code, EXIT.usage)
  assert.equal((await exec(["check", "--codex-home", personal, "--everyplace", join(personal, "nope")])).out[0].status, "profile-unavailable")
})

test("chunk parsing and the id field follow the server's schema", () => {
  assert.deepEqual(transcriptContract(meetingSchema), { missing: [], idField: "meeting_id" })
  assert.equal(transcriptContract({ ...meetingSchema, required: [] }).idField, null)
  assert.deepEqual(readChunk({ structuredContent: { transcript: "abc", has_more: false } }, 0, 3), { text: "abc", nextOffset: null, paging: "server" })
  assert.deepEqual(readChunk({ content: [{ type: "text", text: JSON.stringify({ transcript: "ab" }) }] }, 4, 2), { text: "ab", nextOffset: 6, paging: "inferred" })
  assert.deepEqual(readChunk({ content: [{ type: "text", text: JSON.stringify({ title: "x" }) }] }, 0, 2), { text: null })
})
