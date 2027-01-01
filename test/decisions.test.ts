import assert from "node:assert/strict"
import fs, { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { decisionReport } from "../cli/src/usage/decisions.mjs"

const id = (n: number) => n.toString(16).padStart(64, "0")
const at = Date.now() - 10_000
const row = (decision: number, event: number, stage: string, receipt?: number) => ({
  decision: id(decision), event: id(event), stage, at: at + event, ...(receipt === undefined ? {} : { receipt: id(receipt) }),
})
const empty = {
  delivered: 0, answered: 0, resumed: 0, resolved: 0, superseded: 0, rescued: 0, duplicate: 0, missing_context: 0,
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
    const code = await main(["decisions", ...args], { env, log: (line: string) => lines.push(line) })
    assert.equal(lines.length, 1)
    const result = JSON.parse(lines[0]!)
    if (!result.ok) throw new Error(result.failure.why)
    assert.equal(code, 0)
    return result.output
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
    return error ?? (result.isError ? result.structuredContent.failure : JSON.parse(result.content[0].text))
  }
  return { data, pair, server, report, mcp, append, file }
}

test("decisions count stages once per round and match delayed responses by receipt", async t => {
  const { pair, report, append } = fixture(t)
  pair("studio")
  assert.deepEqual(await report(), empty)
  append(row(1, 1, "delivered"), row(1, 2, "answered", 41), row(1, 3, "resumed", 41), row(1, 4, "resolved"),
    row(2, 5, "delivered"), row(2, 6, "rescued"), row(2, 7, "duplicate"), row(2, 8, "missing_context"),
    row(3, 9, "delivered"), row(3, 12, "answered", 43), row(3, 11, "resumed", 42), row(3, 10, "answered", 42))
  const expected = {
    delivered: 3, answered: 2, resumed: 2, resolved: 1, superseded: 0, rescued: 1, duplicate: 1, missing_context: 1,
    awaitingAnswer: 1, awaitingResumption: 1,
  }
  assert.deepEqual(await report("--json"), expected)
  append(row(1, 1, "delivered"), row(3, 12, "answered", 43), row(3, 12, "resolved"))
  assert.deepEqual(await report(), expected)
  append(row(3, 13, "resumed", 43), row(2, 14, "resolved"))
  assert.deepEqual(await report(), { ...expected, resolved: 2, awaitingAnswer: 0, awaitingResumption: 0 })
})

test("only explicit local reads in the paired profile see counts and never receive IDs or input", async t => {
  const { pair, report, append, file, mcp, server } = fixture(t)
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"))
  await assert.rejects(report(), /pair/i)
  pair("studio")
  append({ ...row(1, 1, "delivered"), private: "private-message" }, { ...row(2, 2, "delivered"), at: "bad" },
    { ...row(3, 3, "delivered"), decision: "private-thread" }, row(4, 4, "private-stage"), row(5, 5, "delivered"))
  appendFileSync(file, 'invalid private-json\n' + JSON.stringify(row(6, 6, "delivered")))
  const expected = { ...empty, delivered: 1, awaitingAnswer: 1 }
  assert.deepEqual(await report("--workspace", "studio", "--server", server), expected)
  assert.deepEqual(await report("--profile", "studio", "--server", server), expected)
  assert.deepEqual(await report("--profile=studio", "--server", server), expected)
  await assert.rejects(report("--share-usage"))
  await assert.rejects(report("--workspace", "other", "--server", server), /does not match/)
  await assert.rejects(report("--workspace", "studio"), /both/)
  assert.deepEqual(await mcp(["mcp", "--decisions"], { workspace: "studio", server }), expected)
  assert.match((await mcp(["mcp", "--decisions"], { workspace: "other", server })).why, /does not match/)
  assert.equal((await mcp(["mcp", "--workflows"])).code, -32602)
  assert.equal((await mcp(["mcp", "--decisions"], { path: file })).code, "WHOCALLS_INVALID_INPUT")
  assert.deepEqual(await mcp(["mcp", "--decisions"]), expected)
  appendFileSync(file, "\n")
  assert.equal((await report()).delivered, 2)
  pair("other")
  assert.deepEqual(await report(), empty)
  assert.deepEqual(await mcp(["mcp", "--decisions"]), empty)
  assert.equal(fetch.mock.callCount(), 0)
})

test("resuming one answer cannot clear another even at the same instant", async t => {
  const { pair, report, append, mcp } = fixture(t)
  pair("studio")
  append(row(1, 1, "answered", 101), row(1, 2, "answered", 102), row(1, 3, "resumed", 101))
  assert.equal((await report()).awaitingResumption, 1)
  append(...[row(2, 4, "resumed", 101), row(2, 5, "answered", 101), row(2, 6, "answered", 102)]
    .map(r => ({ ...r, at })))
  assert.equal((await report()).awaitingResumption, 2)
  append(row(1, 7, "resumed", 102))
  assert.equal((await mcp(["mcp", "--decisions"])).awaitingResumption, 1)
  append(row(2, 8, "resumed", 102))
  assert.equal((await report()).awaitingResumption, 0)
})

test("replaced rounds and individual revisions retire without counting as verified resolutions", async t => {
  const { pair, report, append } = fixture(t)
  pair("studio")
  append(row(1, 1, "delivered"), row(1, 2, "superseded"),
    row(2, 3, "superseded"), row(2, 4, "answered", 201),
    row(3, 5, "answered", 301), row(3, 6, "answered", 302), row(3, 7, "superseded", 301),
    row(4, 8, "delivered"), row(4, 9, "answered"), row(4, 10, "resolved", 401))
  const expected = { ...empty, delivered: 2, answered: 2, superseded: 2, awaitingAnswer: 1, awaitingResumption: 1 }
  assert.deepEqual(await report(), expected)
  append(row(3, 11, "resumed", 302))
  assert.deepEqual(await report(), { ...expected, resumed: 1, awaitingResumption: 0 })
})

test("incremental decision cache resets on truncation, same-inode replacement, rotation and removal", async t => {
  const { pair, report, append, file } = fixture(t)
  pair("studio")
  append(row(1, 1, "delivered"), row(2, 2, "delivered"))
  assert.equal((await report()).delivered, 2)
  // Cache hit when unchanged, then incremental append.
  assert.equal((await report()).delivered, 2)
  append(row(3, 3, "delivered"))
  assert.equal((await report()).delivered, 3)
  // Truncation to smaller content on the same inode resets state.
  writeFileSync(file, JSON.stringify(row(10, 10, "delivered")) + "\n")
  assert.equal((await report()).delivered, 1)
  // Same-inode overwrite with larger, different content resets state instead of merging old rounds.
  writeFileSync(file, [row(20, 20, "delivered"), row(21, 21, "delivered")].map(r => JSON.stringify(r)).join("\n") + "\n")
  assert.equal((await report()).delivered, 2)
  // Rotation (new inode) resets state.
  rmSync(file)
  writeFileSync(file, JSON.stringify(row(30, 30, "delivered")) + "\n")
  assert.equal((await report()).delivered, 1)
  // File removal returns empty counts.
  rmSync(file)
  assert.deepEqual(await report(), empty)
})

test("a report kept up to date by appends matches one read from scratch", t => {
  const { data, append, file } = fixture(t)
  const copy = fixture(t)
  const fresh = () => {
    rmSync(copy.file, { force: true })
    decisionReport(copy.data, "studio") // forgets the earlier read
    writeFileSync(copy.file, readFileSync(file))
    return decisionReport(copy.data, "studio")
  }
  const check = (label: string) => {
    const expected = fresh()
    assert.deepEqual(decisionReport(data, "studio"), expected, label)
    return expected
  }
  append()
  assert.deepEqual(check("empty file"), empty)

  const stages = ["delivered", "answered", "resumed", "rescued", "superseded", "resolved", "duplicate", "missing_context"]
  let seed = 7
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return Math.floor(seed / 65536) % below
  }
  for (let step = 0; step < 600; step++) {
    const stage = stages[random(stages.length)]!
    const receipt = stage === "answered" || stage === "resumed" || (stage === "superseded" && random(2)) ? random(4) : undefined
    // Few decisions and events, so rounds overlap and events repeat.
    append(row(random(8), random(400), stage, receipt))
    if (step % 11 === 0) appendFileSync(file, "not json\nnull\n{}\n")
    if (step % 150 === 149) writeFileSync(file, JSON.stringify(row(1, step, "delivered")) + "\n")
    check(`step ${step}`)
  }
  writeFileSync(file, "")
  assert.deepEqual(check("cleared file"), empty)
})

test("retrying a failed read counts only the replacement suffix", t => {
  const { data, append, file } = fixture(t)
  append(row(1, 1, "delivered"))
  decisionReport(data, "studio")
  const prefixSize = fs.statSync(file).size
  append(row(2, 2, "delivered"), row(1, 3, "answered", 41))
  const { closeSync } = fs
  const close = t.mock.method(fs, "closeSync", (fd: number) => {
    closeSync(fd)
    throw new Error("disk error")
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => decisionReport(data, "studio"), /disk error/)
  } finally {
    close.mock.restore()
    syncBuiltinESMExports()
  }
  fs.truncateSync(file, prefixSize)
  append(row(3, 4, "delivered"))
  assert.deepEqual(decisionReport(data, "studio"), { ...empty, delivered: 2, awaitingAnswer: 2 })
})
