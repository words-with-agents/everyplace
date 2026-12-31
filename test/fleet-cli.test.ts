import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { setImmediate } from "node:timers/promises"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const pairing = { workspaceId: "ws_demo", machineId: "mc_a", token: "fake", server: "https://example.test" }
const fleet = {
  machines: [{ id: "mc_a", name: "First", reporting: true }, { id: "mc_b", name: "Other", reporting: false }],
  coverage: { from: "2026-12-15", to: "2026-12-15", expectedMachines: 1, reportingMachines: 1, completeDays: 1, cutoff: 1 },
  rows: [{
    server: "drop", tool: "send", tool_name: "drop.send", feedback_type: "issue", reports: 2, completed: 0, blocked: 2, unknown: 0,
    daily: [{ day: "2026-12-15", reports: 2, completed: 0, blocked: 2 }],
  }], praise: [], nextPage: null,
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "fleet-reports-"))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const pair = (token = pairing.token) => writeFileSync(join(home, "config.json"), JSON.stringify({ ...pairing, token }))
  const skillsOnly = () => {
    mkdirSync(join(home, "workspace"), { recursive: true })
    writeFileSync(join(home, "workspace/.everyplace-manifest.json"), '{"skillsOnly":true,"files":{},"links":{}}')
  }
  // The limitations controls are subcommands of one operation each; a failure rejects with what the Result says.
  const commands: Record<string, string[]> = {
    "--fleet": ["fleet"], "--status": ["sharing", "status"], "--sync": ["sharing", "sync"],
    "--pause": ["sharing", "pause"], "--withdraw": ["sharing", "withdraw"],
  }
  const renamed: Record<string, string> = { "--machine": "--machine-id", "--limitation-server": "--server" }
  const run = async (control: string, ...flags: string[]) => {
    let output = ""
    await main(["limitations", ...(commands[control] ?? [control]), ...flags.map(flag => renamed[flag] ?? flag)], { env, log: (line: string) => output = line })
    const result = JSON.parse(output)
    if (!commands[control]) return result
    if (!result.ok) throw new Error(result.failure.why)
    return result.output
  }
  const rpc = async (command: string[], ...requests: object[]) => {
    const input = Readable.from(requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    await main(command, { env, input, output })
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  const sync = () => main(["sync"], { env, log() {} })
  const report = async (tool_name = "drop.publish") => {
    const [reply] = await rpc(["mcp", "--report-limitations"], { method: "tools/call", params: {
      name: "report_limitation", arguments: { tool_name, feedback_type: "issue", task_completed: false, summary: "private-goal", details: "private-details" },
    } })
    assert.equal(reply.result.content[0].text, "Report saved locally.")
    await setImmediate()
  }
  return { home, pair, run, rpc, skillsOnly, sync, report }
}

test("fleet reads use only the saved full pairing and reject invalid filters before sending", async t => {
  const { pair, run, skillsOnly } = fixture(t)
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.origin + url.pathname, "https://example.test/api/device/limitations")
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake")
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      days: "1", page: "2", machineId: "mc_a", server: "drop", tool: "send", minReports: "2", impact: "blocked",
    })
    return Response.json(fleet)
  })
  await assert.rejects(run("--fleet"), /full pairing/)
  pair()
  for (const flags of [["--include-details"], ["--days", "3"], ["--machine", "ws_a"], ["--page", "0"],
    ["--tool", "a.b"], ["--min-reports", "0"], ["--impact", "other"], ["--workspace", "ws_other", "--pairing-server", pairing.server]])
    await assert.rejects(run("--fleet", ...flags))
  await assert.rejects(run("--fleet", "--workspace", "ws_other", "--pairing-server", pairing.server), /does not match/)
  assert.deepEqual(await run("--fleet", "--days", "1", "--machine", "mc_a", "--limitation-server", "drop",
    "--tool", "send", "--page", "2", "--min-reports", "2", "--impact", "blocked"), fleet)
  skillsOnly()
  await assert.rejects(run("--fleet"), /full pairing/)
  assert.equal(fetch.mock.callCount(), 1)
})

test("the old limitations control flags fail with the command that replaced them", async t => {
  const { home } = fixture(t)
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home }
  const moved = [
    ["--fleet", /everyplace limitations fleet, with --machine-id and --server/], ["--sync", /everyplace limitations sharing sync\./],
    ["--status", /limitations sharing status/], ["--pause", /limitations sharing pause/], ["--withdraw", /limitations sharing withdraw/],
  ] as const
  for (const [flag, message] of moved)
    await assert.rejects(main(["limitations", flag, "--days", "1"], { env }), message)
})

test("both local transports require an independent read grant and deny admin and workspace overrides", async t => {
  const { home, pair, rpc } = fixture(t)
  pair()
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(fleet))
  const call = (args = {}, name = "get_my_limitations") => ({ method: "tools/call", params: { name, arguments: args } })
  for (const command of [["mcp"], ["gateway", "--codex-home", home, "--allow", "docs.read"]]) {
    const [off, denied] = await rpc([...command, "--report-limitations", "--workflows"], { method: "tools/list" }, call())
    assert.doesNotMatch(JSON.stringify(off), /get_my_limitations/)
    assert.equal(denied.error.code, -32602)
    const [on, read, wrong, details, invalid, admin] = await rpc([...command, "--fleet-limitations"],
      { method: "tools/list" }, call({ days: 7 }), call({ id: "ws_other" }), call({ includeDetails: true }),
      call({ days: "7" }), call({}, "get_limitations"))
    assert.match(JSON.stringify(on), /get_my_limitations/)
    assert.doesNotMatch(JSON.stringify(on), /get_limitations|report_limitation/)
    assert.deepEqual(JSON.parse(read.result.content[0].text), fleet)
    assert.equal(invalid.result.isError, true)
    for (const response of [wrong, details]) assert.equal(response.result.structuredContent.failure.code, "WHOCALLS_INVALID_INPUT")
    assert.equal(admin.error.code, -32602)
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test("reads discard private error bodies, old responses and results after a pairing change", async t => {
  const { pair, run } = fixture(t)
  pair()
  const responses = [
    Response.json({ message: "private-message" }, { status: 403 }),
    new Response("<html>private-message</html>"),
    Response.json({ ...fleet, rows: [{ ...fleet.rows[0], examples: ["private-message"] }] }),
  ]
  t.mock.method(globalThis, "fetch", async () => {
    if (responses.length) return responses.shift()!
    pair("new")
    return Response.json(fleet)
  })
  for (let i = 0; i < 3; i++) await assert.rejects(run("--fleet"), (error: Error) => {
    assert.doesNotMatch(error.message, /private-message|example.test|fake/)
    return true
  })
  await assert.rejects(run("--fleet"), /pairing changed/)
})

test("HTML from an older server gives sanitized fleet advice in the CLI and MCP", async t => {
  const { pair, run, rpc } = fixture(t)
  pair()
  t.mock.method(globalThis, "fetch", async () => new Response("<html>private-message</html>"))
  await assert.rejects(run("--fleet"), /server version/)
  const [reply] = await rpc(["mcp", "--fleet-limitations"], { method: "tools/call", params: { name: "get_my_limitations" } })
  assert.equal(reply.result.isError, true)
  assert.match(reply.result.content[0].text, /server version/)
  assert.doesNotMatch(JSON.stringify(reply), /workflow files|private-message|example.test|fake/)
})

test("fleet MCP failures say whether Everyplace refused, timed out or could not be reached", async t => {
  const { pair, rpc } = fixture(t)
  pair()
  const answers = [
    () => Response.json({ message: "private-message" }, { status: 403 }),
    () => new Response("private-message", { status: 502 }),
    () => { throw Object.assign(new Error("private-message"), { name: "TimeoutError" }) },
    () => { throw new TypeError("fetch failed private-message") },
  ]
  t.mock.method(globalThis, "fetch", async () => answers.shift()!())
  const replies = await rpc(["mcp", "--fleet-limitations"], ...Array.from({ length: 4 }, () => (
    { method: "tools/call", params: { name: "get_my_limitations" } })))
  const [rejected, bad, slow, offline] = replies.map(reply => reply.result.content[0].text)
  assert.match(rejected, /^EVERYPLACE_FAILED: get_my_limitations was refused by Everyplace \(HTTP 403\): this computer's pairing does not allow it, for example a skills-only pairing\./)
  assert.match(bad, /^EVERYPLACE_FAILED: get_my_limitations failed: Everyplace answered HTTP 502\. Retry later\./)
  assert.match(slow, /^EVERYPLACE_FAILED: get_my_limitations failed: Everyplace did not answer within 10 s\. Retry once\./)
  assert.match(offline, /^EVERYPLACE_FAILED: get_my_limitations failed: Could not reach Everyplace\. Check the network/)
  assert.doesNotMatch(JSON.stringify(replies), /private-message|example.test|fake/)
  const [invalid] = await rpc(["mcp", "--fleet-limitations"], { method: "tools/call", params: { name: "get_my_limitations", arguments: { days: "7" } } })
  assert.equal(invalid.result.structuredContent.failure.code, "WHOCALLS_INVALID_INPUT")
})

type Upload = { day: string, updatedAt: number, limitations: { rows: { server: string | null, tool: string | null, reports: number }[] } }

function uploads(t: TestContext, send: () => Promise<Response> = async () => Response.json({ stored: true }), skillsOnly = false): Upload[] {
  const sent: Upload[] = []
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/device/sync") return Response.json({ revision: 1, items: [], skillsOnly })
    assert.equal(url.href, "https://example.test/api/device/limitations")
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake")
    assert.doesNotMatch(String(init.body), /private-|summary|details|task_completed|other-name/)
    sent.push(JSON.parse(String(init.body)))
    return send()
  })
  return sent
}

const disabled = { sync: false, tools: [], withdrawalPending: false }
const grant = ["--sync", "--limitation-tool", "drop.publish"]

test("only explicit pairing consent backfills reports, shares exact names and records observed zero days", async t => {
  const { pair, report, run, sync, skillsOnly } = fixture(t)
  const sent = uploads(t)
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00Z") })
  await assert.rejects(run("--sync"), /Pair this computer/)
  pair()
  await assert.rejects(run("--pause", "--sync"))
  await assert.rejects(run("--sync", "--limitation-tool", "drop.*"))
  await assert.rejects(run("--sync", "--workspace", "ws_wrong", "--server", pairing.server))
  await report()
  await report("other-name.send")
  assert.equal(await sync(), 0)
  assert.deepEqual(await run("--status"), disabled)
  assert.deepEqual(sent, [])
  assert.deepEqual(await run(...grant), { sync: true, tools: ["drop.publish"], withdrawalPending: false })
  assert.deepEqual(sent[0]!.limitations.rows.map(r => [r.server, r.tool, r.reports]), [["drop", "publish", 1], [null, null, 1]])
  await sync()
  assert.equal(sent.length, 1)
  t.mock.timers.tick(2 * 86_400_000)
  assert.equal(await sync(), 0)
  assert.equal(sent[1]!.day, "2026-12-03")
  assert.deepEqual(sent[1]!.limitations.rows, [])
  await run("--sync")
  assert.equal(sent[2]!.day, "2026-12-01")
  assert.deepEqual(sent[2]!.limitations.rows, [{ server: null, tool: null, feedback_type: "issue", reports: 2, completed: 0, blocked: 2 }])
  await report()
  assert.equal(sent[3]!.limitations.rows[0]!.tool, null)
  pair("other")
  await report()
  assert.deepEqual(await run("--status"), disabled)
  pair()
  skillsOnly()
  await assert.rejects(run("--sync"), /full pairing/)
  await report()
  assert.deepEqual(await run("--pause"), disabled)
  await report()
  assert.equal(sent.length, 4)
})

test("a persisted skills-only downgrade skips automatic counts and allows ordinary sync", async t => {
  const { pair, run, skillsOnly, report, sync } = fixture(t)
  pair()
  const sent = uploads(t, undefined, true)
  await run("--sync")
  skillsOnly()
  await report()
  assert.equal(await sync(), 0)
  assert.equal(sent.length, 1)
})

test("offline withdrawal retries on ordinary sync and preserves local history and unshared days", async t => {
  const { pair, run, report, sync } = fixture(t)
  pair()
  let online = false
  const sent = uploads(t, async () => online ? Response.json({ stored: true }) : Response.json({ message: "private-error" }, { status: 500 }))
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00Z") })
  await report()
  await assert.rejects(run(...grant), /sharing is enabled.*everyplace limitations sharing pause/)
  assert.equal((await run("--status")).sync, true)
  online = true
  assert.equal(await sync(), 0)
  assert.equal(sent[1]!.limitations.rows[0]!.reports, 1)
  assert.deepEqual(await run("--pause"), disabled)
  t.mock.timers.tick(86_400_000)
  await report()
  await sync()
  assert.equal(sent.length, 2)
  online = false
  await assert.rejects(run("--withdraw"), /Withdrawal is pending/)
  assert.deepEqual(await run("--status"), { ...disabled, withdrawalPending: true })
  online = true
  assert.equal(await sync(), 0)
  assert.deepEqual(await run("--status"), disabled)
  assert.equal(sent.length, 4)
  assert.deepEqual(sent.slice(-2).map(s => [s.day, s.limitations.rows]), [["2026-12-01", []], ["2026-12-01", []]])
  const local = await run("--include-details")
  assert.equal(local.rows[0].reports, 2)
  assert.equal(local.rows[0].examples[0].summary, "private-goal")
})

test("the MCP reply does not wait for upload and withdrawal outruns a delayed acknowledgement", async t => {
  const { pair, run, report, sync } = fixture(t)
  pair()
  const pending = Promise.withResolvers<Response>()
  const sent = uploads(t, async () => sent.length === 2 ? pending.promise : Response.json({ stored: true }))
  await run(...grant)
  await report()
  assert.equal(sent.length, 2)
  assert.deepEqual(await run("--withdraw"), disabled)
  assert.ok(sent[2]!.updatedAt > sent[1]!.updatedAt)
  assert.deepEqual(sent[2]!.limitations.rows, [])
  pending.resolve(Response.json({ stored: true }))
  await setImmediate()
  await sync()
  assert.equal(sent.length, 3)
})

test("an older multi-day upload stops sending approved names when the grant is replaced", async t => {
  const { pair, run, report } = fixture(t)
  pair()
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00Z") })
  await report()
  t.mock.timers.tick(86_400_000)
  await report()
  const pending = Promise.withResolvers<Response>()
  const sent = uploads(t, async () => sent.length === 1 ? pending.promise : Response.json({ stored: true }))
  const old = run(...grant)
  await setImmediate()
  assert.equal(sent.length, 1)
  await run("--sync")
  pending.resolve(Response.json({ stored: true }))
  await assert.rejects(old, /Could not sync limitation counts/)
  assert.deepEqual(sent.map(s => s.limitations.rows[0]!.tool), ["publish", null, null])
})

test("fallback tools require a full pairing, separate grants and a confirmed revision", async t => {
  const { home, pair, rpc, skillsOnly } = fixture(t)
  const list = { method: "tools/list" }
  const get = { method: "tools/call", params: { name: "get_claude_fallback", arguments: {} } }
  const set = (args: object) => ({ method: "tools/call", params: { name: "set_claude_fallback", arguments: args } })
  const rule = { appliesTo: "sdk", remainingPercent: 10 }
  const initial = { machineId: pairing.machineId, revision: 0, rule: null }
  const edit = { ...initial, rule, confirm: true }
  const saved = { ...initial, revision: 1, rule }
  const fake = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, pairing.server + "/api/device/claude-fallback")
    assert.equal(init.redirect, "error")
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake")
    const body = JSON.parse(String(init.body))
    if (body.revision === 1) return Response.json({ ...initial, revision: 2 })
    if (body.revision === 2) return Response.json({ message: "private-message" }, { status: 409 })
    if (body.revision === 3) return Response.json({ message: "private-message" }, { status: 403 })
    return Response.json(body.confirm ? { ...saved, rule: body.rule } : initial)
  })
  await assert.rejects(rpc(["mcp", "--claude-fallback"], list), /full pairing/)
  pair()
  for (const command of [["mcp"], ["gateway", "--codex-home", home, "--allow", "docs.read"]]) {
    const [off, denied] = await rpc(command, list, get)
    assert.doesNotMatch(JSON.stringify(off), /claude_fallback/)
    assert.equal(denied.error.code, -32602)
    const [readOnly, read, blocked] = await rpc([...command, "--claude-fallback"], list, get, set(edit))
    assert.doesNotMatch(JSON.stringify(readOnly), /set_claude_fallback/)
    assert.deepEqual(JSON.parse(read.result.content[0].text), initial)
    assert.equal(blocked.error.code, -32602)
    const [manage, noApproval, grant, wrong, store, remove, stale, refused] = await rpc([...command, "--manage-claude-fallback"],
      list, set(initial), set({ ...edit, allowDeviceEdits: true }), set({ ...edit, machineId: "mc_other" }),
      set(edit), set({ ...saved, rule: null, confirm: true }), set({ ...edit, revision: 2 }), set({ ...edit, revision: 3 }))
    const tools = Object.fromEntries(manage.result.tools.map((tool: { name: string; annotations: object }) => [tool.name, tool.annotations]))
    assert.equal(tools.get_claude_fallback.readOnlyHint, true)
    assert.equal(tools.set_claude_fallback.destructiveHint, true)
    for (const failure of [noApproval, grant, wrong, stale, refused]) assert.equal(failure.result.isError, true)
    assert.match(stale.result.content[0].text, /get_claude_fallback/)
    assert.doesNotMatch(JSON.stringify([stale, refused]), /private-message/)
    assert.match(store.result.content[0].text, /10%/)
    assert.match(remove.result.content[0].text, /Removed/)
    const rules = [{ ...rule, from: "opus", to: "haiku" }, { ...rule, from: "sonnet", to: "fable" }]
    const [invalid, ordered] = await rpc([...command, "--manage-claude-fallback"],
      set({ ...edit, rule: [{ ...rules[0], to: "opus" }] }), set({ ...edit, rule: rules }))
    assert.equal(invalid.result.isError, true)
    assert.match(ordered.result.content[0].text, /2 Claude fallback rules/)
    assert.deepEqual(JSON.parse(String(fake.mock.calls.at(-1)!.arguments[1].body)).rule, rules)
  }
  assert.equal(fake.mock.callCount(), 12)
  fake.mock.mockImplementationOnce(async () => {
    pair("changed")
    return Response.json(initial)
  })
  const [changed] = await rpc(["mcp", "--claude-fallback"], get)
  assert.equal(changed.result.isError, true)
  assert.doesNotMatch(JSON.stringify(changed), /mc_a/)
  skillsOnly()
  await assert.rejects(rpc(["mcp", "--manage-claude-fallback"], list), /full pairing/)
})
