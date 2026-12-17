import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test } from "node:test"
import { main } from "../cli/src/main.mjs"

test("local search requires an explicit project and MCP clients cannot change it", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-search-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  const project = join(home, "project")
  mkdirSync(project)
  const folder = join(home, ".claude/projects")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "id.jsonl"), JSON.stringify({
    type: "user", timestamp: "2026-03-01T10:00:00Z", sessionId: "id", uuid: "turn", cwd: project,
    message: { content: "private needle" },
  }) + "\n")
  async function call(args, ...flags) {
    const params = { name: "search_local_sessions", arguments: args }
    const input = Readable.from([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n"])
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(["mcp", ...flags], { env, input, output })
    return JSON.parse(text)
  }
  const flags = ["--session-project", project]
  const query = { query: "needle" }
  assert.equal((await call(query)).error.code, -32602)
  assert.equal((await call({ ...query, project: home }, ...flags)).error.code, -32602)
  await assert.rejects(main(["gateway", ...flags], { env }), /with mcp/)
  await assert.rejects(main(["sessions", "search", "needle"], { env }), /--project/)
  assert.equal(existsSync(join(data, "session-index")), false)
  const lines = []
  assert.equal(await main(["sessions", "search", "--project", project, "needle"], { env, log: line => lines.push(line) }), 0)
  assert.equal(JSON.parse(lines[0]).matches[0].excerpt, "private needle")
  const result = await call(query, ...flags, "--actions")
  assert.equal(result.result.content[0].text, lines[0])
})
