import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { pairingKey } from "../cli/src/files.mjs"

const sample = { feedback_type: "issue", tool_name: "drop.publish", summary: "private-goal", details: "private-workaround", task_completed: false }
const read = ["--workflows"]
const write = ["--report-limitations"]
const share = ["--share-limitations", "--limitation-tool", "drop.publish"]

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "limitations-"))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const pair = (workspaceId: string) => writeFileSync(join(home, "config.json"), JSON.stringify({
    workspaceId, machineId: "machine", token: "fake", server: "https://example.test",
  }))
  const run = (...args: string[]) => main(["workflows", ...args], { env, log() {} })
  const rpc = async (command: string[], requests: object[]) => {
    const input = Readable.from(requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(command, { env, input, output })
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  const mcp = async (flags: string[], name: string, args = {}) =>
    (await rpc(["mcp", ...flags], [{ method: "tools/call", params: { name, arguments: args } }]))[0]
  const get = async (details = false, ...flags: string[]) => {
    const lines: string[] = []
    await main(["limitations", ...flags, ...(details ? ["--include-details"] : [])], { env, log: (line: string) => lines.push(line) })
    if (!details) assert.doesNotMatch(lines.join(""), /private-/)
    return JSON.parse(lines[0]!).rows
  }
  const config = join(home, "config.json")
  const pairedFile = () => join(home, "workflows", pairingKey(JSON.parse(readFileSync(config, "utf8"))), "workflows.db")
  const unpair = () => main(["unpair"], { env, log() {} })
  return { home, pair, run, rpc, mcp, get, config, pairedFile, unpair }
}

test("MCP and gateway only guide enabled writers and never expose the product query", async t => {
  const { home, rpc } = fixture(t)
  for (const command of [["mcp"], ["gateway", "--codex-home", home, "--allow", "docs.read"]]) {
    for (const flags of [[], read, ["--decisions"], [...read, "--decisions"]]) {
      for (const reporting of [false, true]) {
        const [init, list, guessed] = await rpc([...command, ...flags, ...(reporting ? write : [])], [
          { method: "initialize" },
          { method: "tools/list" },
          { method: "tools/call", params: { name: "get_limitations", arguments: {} } },
        ])
        const names = list.result.tools.map((tool: { name: string }) => tool.name)
        assert.equal(names.includes("report_limitation"), reporting)
        assert.equal(names.includes("get_tool_friction"), flags.includes("--workflows"))
        assert.equal(names.includes("get_decisions"), flags.includes("--decisions"))
        assert.ok(!names.includes("get_limitations"))
        assert.equal(guessed.error.code, -32602)
        if (reporting) assert.match(init.result.instructions, /report_limitation.*once per MCP issue.*workaround.*secrets.*continue/i)
        else assert.equal(init.result.instructions, undefined)
      }
    }
  }
})

test("a server filter keeps its examples and observed runs without dropping days from coverage", async t => {
  const { home, mcp } = fixture(t)
  for (const name of ["drop", "dropbox"]) await mcp(write, "report_limitation", { ...sample, tool_name: name + ".publish" })
  const file = join(home, "workflows", "local", "workflows.db")
  const db = new DatabaseSync(file)
  const day = new Date().toISOString().slice(0, 10)
  db.prepare("INSERT INTO days VALUES (?, ?)").run(day, Date.now())
  const attempts = ["drop", "dropbox"].map(server => ({ key: server, server, tool: "publish", status: "success", clientStatus: "success" }))
  const run = { key: "run", day, source: "gateway", attributed: true, intent: "publish", actor: "agent", attempts }
  db.prepare("INSERT INTO runs VALUES ('run', NULL, ?, ?)").run(day, JSON.stringify(run))
  // Active and archived transcripts can contain different copies of the same turn.
  const copy = db.prepare("INSERT INTO runs VALUES ('turn', ?, ?, ?)")
  copy.run("active", day, JSON.stringify({ ...run, key: "turn", attempts: attempts.slice(0, 1) }))
  copy.run("archive", day, JSON.stringify({ ...run, key: "turn", attempts: attempts.slice(1) }))
  db.close()
  const report = async (...flags: string[]) => {
    const lines: string[] = []
    await main(["limitations", "--include-details", ...flags], { env: { EVERYPLACE_HOME: home, EVERYPLACE_TEST_HOME: home }, log: (line: string) => lines.push(line) })
    return JSON.parse(lines[0]!)
  }
  const all = await report()
  const one = await report("--limitation-server", "drop")
  assert.equal(one.rows[0].examples[0].summary, sample.summary)
  assert.equal(one.observed.rows[0].attempts, 1)
  assert.deepEqual(one.rows, all.rows.filter((row: { server: string }) => row.server === "drop"))
  assert.deepEqual(one.observed.rows, all.observed.rows.filter((row: { server: string }) => row.server === "drop"))
  const empty = await report("--limitation-server", "docs")
  assert.deepEqual(empty.coverage, all.coverage)
  assert.equal(empty.observed.coverage.completeDays, 1)
  assert.deepEqual(empty.observed.rows, [])
})

test("reports are private to the pairing and require explicit grants for writes and details", async t => {
  const { home, pair, run, mcp, get } = fixture(t)
  for (const flags of [[], read]) assert.equal((await mcp(flags, "report_limitation", sample)).error.code, -32602)
  for (const extra of [{ summary: " " }, { details: "token=private-credential" }, { id: "another" }]) {
    const response = await mcp(write, "report_limitation", { ...sample, ...extra })
    assert.equal(response.result.structuredContent.changed, "no")
    assert.ok(response.result.isError)
    assert.doesNotMatch(JSON.stringify(response), /private-/)
  }
  assert.deepEqual(await get(), [])
  assert.ok(!existsSync(join(home, "workflows")))
  const saved = await mcp(write, "report_limitation", sample)
  assert.ok(!saved.result.isError)
  assert.doesNotMatch(JSON.stringify(saved), /private-/)
  const db = join(home, "workflows", "local", "workflows.db")
  assert.equal(statSync(db).mode & 0o777, 0o600)
  await run("--clear-workflows")
  assert.equal((await get())[0].blocked, 1)
  assert.equal((await mcp([...read, ...write], "get_limitations", { includeDetails: true })).error.code, -32602)
  assert.deepEqual(await get(true, "--limitation-server", "other"), [])
  assert.deepEqual(await get(false, "--page", "2"), [])
  await assert.rejects(get(false, "--days", "2"), /1, 7 or 30/)
  await assert.rejects(get(true, "--share-limitations"))
  await assert.rejects(get(true, "--server", "https://example.test", "--workspace", "wrong"), /does not match/)
  assert.equal((await get(true))[0].examples[0].details, sample.details)
  await run("--clear-limitations")
  assert.deepEqual(await get(true), [])
  assert.doesNotMatch(readFileSync(db, "utf8"), /private-/)
  pair("studio")
  await mcp(write, "report_limitation", sample)
  pair("personal")
  assert.deepEqual(await get(true), [])
  pair("studio")
  assert.equal((await get())[0].reports, 1)
})

test("limitation sharing sends only selected names and counters, and retries failed retractions", async t => {
  const { home, pair, run, mcp, get } = fixture(t)
  await assert.rejects(run(...share), /Pair this computer/)
  pair("studio")
  const sent: { updatedAt: number, limitations: { version: number, rows: object[] } }[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://example.test/api/device/limitations")
    assert.equal(init.redirect, "error")
    const body = String(init.body)
    assert.doesNotMatch(body, /private-|summary|details|report_id|task_completed|unlisted/)
    sent.push(JSON.parse(body))
    return Response.json({ stored: sent.length !== 3 })
  })
  await mcp(write, "report_limitation", sample)
  await mcp(write, "report_limitation", { ...sample, tool_name: "unlisted.secret", task_completed: true })
  await run("--share-workflows")
  await assert.rejects(run("--limitation-tool", "drop.publish"), /--share-limitations/)
  await assert.rejects(run(...share, "--limitation-tool", "drop.*"), /--limitation-tool/)
  await assert.rejects(run(...share, "--server", "https://example.test", "--workspace", "wrong"), /does not match/)
  const workspace = join(home, "workspace")
  mkdirSync(workspace)
  writeFileSync(join(workspace, ".everyplace-manifest.json"), '{"skillsOnly":true}')
  await assert.rejects(run(...share), /full pairing/)
  rmSync(workspace, { recursive: true })
  assert.equal(sent.length, 0)
  await run("--share-limitations")
  await run(...share)
  await run(...share)
  const group = { server: null, tool: null, feedback_type: "issue", reports: 1, completed: 1, blocked: 0 }
  assert.deepEqual(sent[0]!.limitations, { version: 1, rows: [{ ...group, reports: 2, blocked: 1 }] })
  assert.deepEqual(sent[1]!.limitations.rows, [{ ...group, server: "drop", tool: "publish", completed: 0, blocked: 1 }, group])
  await assert.rejects(run("--clear-limitations", "--share-limitations"), /did not store/)
  assert.deepEqual(await get(), [])
  await run("--share-limitations")
  await run("--share-limitations")
  assert.deepEqual(sent.map(s => s.limitations.rows.length), [1, 2, 0, 0])
  assert.ok(sent[3]!.updatedAt > sent[2]!.updatedAt)
})

test("the next write removes report text after 90 UTC days", async t => {
  const { home, mcp } = fixture(t)
  const day = 86_400_000
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-03T23:59:00Z") })
  await mcp(write, "report_limitation", sample)
  const db = join(home, "workflows", "local", "workflows.db")
  const next = () => mcp(write, "report_limitation", { feedback_type: "issue", summary: "new" })
  t.mock.timers.tick(89 * day)
  await next()
  assert.match(readFileSync(db, "utf8"), /private-goal/)
  t.mock.timers.tick(60_000)
  await next()
  assert.doesNotMatch(readFileSync(db, "utf8"), /private-/)
})

for (const status of [200, 401]) {
  test(`unpair after ${status} erases only this pairing's reports and preserves workflow history`, async t => {
    const { home, pair, unpair, mcp, get, config, pairedFile } = fixture(t)
    t.mock.method(globalThis, "fetch", async () => Response.json({ ok: status === 200 }, { status }))
    pair("unused")
    await unpair()
    assert.ok(!existsSync(join(home, "workflows")))
    await mcp(write, "report_limitation", sample)
    pair("personal")
    await mcp(write, "report_limitation", sample)
    pair("studio")
    await mcp(write, "report_limitation", sample)
    const file = pairedFile()
    const db = new DatabaseSync(file)
    db.exec("INSERT INTO days VALUES (date('now'), 123)")
    db.close()
    assert.match(readFileSync(file, "utf8"), /private-goal/)
    await unpair()
    assert.ok(!existsSync(config))
    assert.doesNotMatch(readFileSync(file, "utf8"), /private-/)
    const history = new DatabaseSync(file, { readOnly: true })
    assert.equal(history.prepare("SELECT updated FROM days").get()!.updated, 123)
    history.close()
    assert.equal((await get(true))[0].examples[0].summary, sample.summary)
    pair("personal")
    assert.equal((await get(true))[0].examples[0].summary, sample.summary)
  })
}

test("failed erasure keeps the pairing key so unpair can retry after revocation", async t => {
  const { pair, unpair, mcp, config, pairedFile } = fixture(t)
  pair("studio")
  await mcp(write, "report_limitation", sample)
  const file = pairedFile()
  const db = new DatabaseSync(file)
  db.exec("CREATE TRIGGER blocked BEFORE DELETE ON limitations BEGIN SELECT RAISE(ABORT, 'delete failed'); END")
  db.close()
  let status = 200
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: status === 200 }, { status }))
  await assert.rejects(unpair, /delete failed/)
  assert.equal(pairedFile(), file)
  const retry = new DatabaseSync(file)
  retry.exec("DROP TRIGGER blocked")
  retry.close()
  status = 401
  await unpair()
  assert.ok(!existsSync(config))
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-/)
})
