import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const id = (n: number) => n.toString(16).padStart(64, "0")
const at = Date.now() - 10_000
const row = (decision: number, event: number, stage: string) => ({
  decision: id(decision), event: id(event), stage, at: at + event,
})
const empty = {
  delivered: 0, answered: 0, resumed: 0, resolved: 0, rescued: 0, duplicate: 0, missing_context: 0,
  awaitingAnswer: 0, awaitingResumption: 0,
}

function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "decisions-"))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  const env = { EVERYPLACE_TEST_HOME: data, EVERYPLACE_HOME: data }
  const folder = join(data, "usage", "studio")
  const file = join(folder, "decisions.jsonl")
  mkdirSync(folder, { recursive: true })
  const server = "https://example.test"
  const pair = (workspaceId: string) => writeFileSync(join(data, "config.json"), JSON.stringify({
    server, workspaceId, machineId: "test", token: "fake",
  }))
  const append = (...records: object[]) => appendFileSync(file, records.map(r => JSON.stringify(r) + "\n").join(""))
  async function report(...args: string[]) {
    const lines: string[] = []
    assert.equal(await main(["decisions", ...args], { env, log: (line: string) => lines.push(line) }), 0)
    assert.equal(lines.length, 1)
    return JSON.parse(lines[0]!)
  }
  async function mcp(args: string[], params = {}) {
    const req = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_decisions", arguments: params } }
    const input = Readable.from([JSON.stringify(req) + "\n"])
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(args, { env, input, output })
    assert.doesNotMatch(text, /private-|[a-f0-9]{64}/)
    const { error, result } = JSON.parse(text)
    return error ?? JSON.parse(result.content[0].text)
  }
  return { pair, server, report, mcp, append, file }
}

test("decisions count stages once per round and order delayed responses by observation time", async t => {
  const { pair, report, append } = fixture(t)
  pair("studio")
  assert.deepEqual(await report(), empty)
  append(row(1, 1, "delivered"), row(1, 2, "answered"), row(1, 3, "resumed"), row(1, 4, "resolved"),
    row(2, 5, "delivered"), row(2, 6, "rescued"), row(2, 7, "duplicate"), row(2, 8, "missing_context"),
    row(3, 9, "delivered"), row(3, 12, "answered"), row(3, 11, "resumed"), row(3, 10, "answered"))
  const expected = {
    delivered: 3, answered: 2, resumed: 2, resolved: 1, rescued: 1, duplicate: 1, missing_context: 1,
    awaitingAnswer: 1, awaitingResumption: 1,
  }
  assert.deepEqual(await report("--json"), expected)
  append(row(1, 1, "delivered"), row(3, 12, "answered"), row(3, 12, "resolved"))
  assert.deepEqual(await report(), expected)
  append(row(3, 13, "resumed"), row(2, 14, "resolved"))
  assert.deepEqual(await report(), { ...expected, resolved: 2, awaitingAnswer: 0, awaitingResumption: 0 })
})

test("only explicit local reads in the paired workspace see counts and never receive IDs or input", async t => {
  const { pair, server, report, append, file, mcp } = fixture(t)
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"))
  await assert.rejects(report(), /pair/i)
  pair("studio")
  append({ ...row(1, 1, "delivered"), private: "private-message" }, { ...row(2, 2, "delivered"), at: "bad" },
    { ...row(3, 3, "delivered"), decision: "private-thread" }, row(4, 4, "private-stage"), row(5, 5, "delivered"))
  appendFileSync(file, 'invalid private-json\n' + JSON.stringify(row(6, 6, "delivered")))
  const expected = { ...empty, delivered: 1, awaitingAnswer: 1 }
  assert.deepEqual(await report("--workspace", "studio", "--server", server), expected)
  await assert.rejects(report("--share-usage"))
  await assert.rejects(report("--workspace", "other", "--server", server), /does not match/)
  assert.equal((await mcp(["mcp", "--workflows"])).code, -32602)
  assert.equal((await mcp(["mcp", "--decisions"], { path: file })).code, -32602)
  assert.deepEqual(await mcp(["mcp", "--decisions"]), expected)
  appendFileSync(file, "\n")
  assert.equal((await report()).delivered, 2)
  pair("other")
  assert.deepEqual(await report(), empty)
  assert.deepEqual(await mcp(["mcp", "--decisions"]), empty)
  assert.equal(fetch.mock.callCount(), 0)
})
