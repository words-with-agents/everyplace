import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { checkQuery, posthogEvents, projectCheck, projectGet } from "../cli/src/posthog-events.mjs"

const Exec = v.strictObject({ command: v.string(), context: v.string() })
const ProjectGet = v.strictObject({ id: v.optional(v.pipe(v.number(), v.integer())) })
const QueryTrends = v.strictObject({
  series: v.pipe(v.array(v.object({ kind: v.literal("EventsNode"), event: v.string(), math: v.optional(v.string()) })), v.minLength(1)),
  dateRange: v.optional(v.object({ date_from: v.string() })),
  interval: v.optional(v.picklist(["second", "minute", "hour", "day", "week", "month", "quarter", "year"])),
  filterTestAccounts: v.optional(v.boolean()),
})
const series = [{ kind: "EventsNode", event: "$pageview" }]
const trends = (query: object) => ({
  command: `call --json query-trends ${JSON.stringify({ series, interval: "day", dateRange: { date_from: "-7d" }, ...query })}`,
  context: "count",
})

const pageviews = trends({})

test("project checks and bounded counts use the PostHog command schema", () => {
  assert.deepEqual(v.parse(ProjectGet, JSON.parse(v.parse(Exec, projectGet).command.replace("call --json project-get ", ""))), {})
  const weekly = trends({
    series: [{ ...series[0], math: "dau" }, { kind: "EventsNode", event: "user signed up" }],
    dateRange: { date_from: "-30d" }, interval: "week", filterTestAccounts: true,
  })
  for (const input of [pageviews, weekly]) {
    v.parse(QueryTrends, JSON.parse(input.command.replace("call --json query-trends ", "")))
  }
  assert.equal(checkQuery(pageviews).days, 7)
  assert.equal(checkQuery(weekly).days, 30)
})

test("the query validator rejects anything but bounded Trends counts", () => {
  for (const query of [
    { series: [] }, { series: Array(6).fill(series[0]) }, { series: [{ kind: "ActionsNode", id: 1 }] },
    { series: [{ ...series[0], event: " " }] }, { series: [{ ...series[0], math: "sum" }] },
    { series: [{ ...series[0], properties: [] }] }, { dateRange: undefined }, { dateRange: { date_from: ["-7d"] } },
    { dateRange: { date_from: "-91d" } }, { dateRange: { date_from: "-0d" } }, { dateRange: { date_from: "2026-01-01" } },
    { dateRange: { date_from: "-7d", date_to: "-1d" } }, { interval: undefined }, { interval: "hour" },
    { breakdownFilter: {} }, { properties: [] }, { kind: "HogQLQuery" }, { filterTestAccounts: "yes" },
  ]) assert.equal(checkQuery(trends(query)).ok, false, JSON.stringify(query))
  for (const input of [null, { ...pageviews, context: " " }, { ...pageviews, llm_model: "x" },
    ...["switch-project {}", "execute-sql {}", "query-trends {invalid}"].map(command => ({ command: `call --json ${command}`, context: "read" })),
  ]) assert.equal(checkQuery(input).ok, false, JSON.stringify(input))
})

const url = "https://mcp.posthog.com/mcp"
const configured = { name: "posthog", enabled: true, transport: { type: "streamable_http", url } }
const live = { name: "posthog", httpOrigin: "https://mcp.posthog.com", runtimeStatus: "connected", authStatus: "oAuth", tools: { exec: {} } }
const project = { id: 4242, name: "Example app", api_token: "phc_synthetic", timezone: "UTC" }
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const counts = { results: [{ days: ["2026-12-09"], data: [17], label: "phc_trend_secret" }] }
const responses = [text(project), text(counts), { structuredContent: project, ...text(project) }]

async function run(fixture: {
  registrations?: unknown[], servers?: unknown[], replies?: unknown[], input?: string, argv?: string[], profile?: string
} = {}) {
  const calls: unknown[] = []
  const runs: unknown[] = []
  const output: string[] = []
  const env = { CODEX_HOME: join(tmpdir(), fixture.profile ?? "posthog-profile") }
  const replies = [...(fixture.replies ?? responses)]
  type Invoke = (server: unknown, tool: string, input: unknown) => Promise<unknown>
  const status = await posthogEvents(fixture.argv ?? ["posthog", "4242", "Example app"], {
    env, input: fixture.input ?? JSON.stringify(pageviews), log: (line: string) => output.push(line),
    list: async (profile: unknown, cwd: string) => {
      runs.push(["list", profile, cwd])
      return fixture.registrations ?? [configured]
    },
    connect: async (profile: unknown, cwd: string, use: (servers: unknown[], invoke: Invoke) => unknown, options: unknown) => {
      runs.push(["connect", profile, cwd, options])
      return use(fixture.servers ?? [live], async (server, tool, input) => {
        calls.push({ server, tool, input })
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply
      })
    },
  })
  assert.equal(output.length, 1)
  assert.doesNotMatch(output[0]!, /phc_/)
  return { status, out: JSON.parse(output[0]!), calls, runs, env }
}

const exec = (input: unknown) => ({ server: live, tool: "exec", input })

test("the CLI verifies the active project around one bounded read and only prints counts", async () => {
  const result = await run()
  assert.equal(result.status, 0)
  assert.deepEqual(result.runs, [
    ["list", result.env, process.cwd()],
    ["connect", result.env, process.cwd(), {
      overrides: ["-c", 'mcp_servers.posthog.url="https://mcp.posthog.com/mcp"'], waitFor: "posthog",
    }],
  ])
  assert.deepEqual(result.calls, [exec(projectGet), exec(pageviews), exec(projectGet)])
  assert.deepEqual(result.out, {
    ok: true, project: { id: 4242, name: "Example app" }, days: 7, interval: "day",
    counts: [{ event: "$pageview", math: "total", buckets: [{ date: "2026-12-09", count: 17 }] }],
  })
})

test("the CLI keeps the read-only URL for identity checks and counts", async () => {
  const readonly = `${url}?readonly=true`
  const registrations = [{ ...configured, transport: { ...configured.transport, url: readonly } }]
  const servers = [{ ...live, httpUrl: readonly }]
  for (const operation of [check, run]) {
    const result = await operation({ registrations, servers })
    assert.equal(result.status, 0)
    assert.deepEqual(result.runs[1], ["connect", result.env, process.cwd(), {
      overrides: ["-c", `mcp_servers.posthog.url="${readonly}"`], waitFor: "posthog",
    }])
    for (const server of [live, { ...live, httpUrl: url }]) {
      const mismatch = await operation({ registrations, servers: [server] })
      assert.equal(mismatch.status, 1)
      assert.deepEqual(mismatch.calls, [])
    }
  }
})

test("the CLI discovers and waits only for the selected PostHog server", async context => {
  for (const starting of [false, true]) {
    await context.test(starting ? "PostHog starts on refresh" : "PostHog is already connected", async subtest => {
      const root = mkdtempSync(join(tmpdir(), "everyplace-posthog-"))
      subtest.after(() => rmSync(root, { recursive: true, force: true }))
      writeFileSync(join(root, "codex"), `#!${process.execPath}
const assert = require("node:assert/strict")
const { createReadStream, writeSync } = require("node:fs")
const reply = value => writeSync(1, JSON.stringify(value) + "\\n")
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  reply(${JSON.stringify([configured])})
} else {
  const live = ${JSON.stringify(live)}
  const replies = ${JSON.stringify(responses)}
  const inputs = ${JSON.stringify([projectGet, pageviews, projectGet])}
  let snapshots = 0
  require("node:readline").createInterface({ input: createReadStream(null, { fd: 0 }) }).on("line", line => {
    const { id, method, params } = JSON.parse(line)
    let result
    switch (method) {
      case "initialize": result = {}; break
      case "initialized": return
      case "thread/start": result = { thread: { id: "thread" } }; break
      case "mcpServerStatus/list": {
        assert.equal(params.threadId, "thread")
        assert.equal(params.serverName, live.name)
        const starting = ${starting} && snapshots === 0
        if (++snapshots > ${starting ? 2 : 1}) return
        result = { data: [starting ? { ...live, runtimeStatus: "starting" } : live,
          { name: "unrelated", runtimeStatus: "starting" }], nextCursor: null }
        break
      }
      case "mcpServer/tool/call":
        assert.equal(params.server, live.name)
        assert.equal(params.tool, "exec")
        assert.deepEqual(params.arguments, inputs.shift())
        result = replies.shift()
        break
      default: assert.fail(method)
    }
    reply({ id, result })
  })
}
`, { mode: 0o700 })
      const output: string[] = []
      const status = await posthogEvents(["posthog", "4242", "Example app"], {
        env: { PATH: root, CODEX_HOME: root }, input: JSON.stringify(pageviews),
        log: (line: string) => output.push(line),
      })
      assert.equal(status, 0, output.join("\n"))
      assert.doesNotMatch(output.join("\n"), /phc_/)
      assert.deepEqual(JSON.parse(output[0]!).counts, [
        { event: "$pageview", math: "total", buckets: [{ date: "2026-12-09", count: 17 }] },
      ])
    })
  }
})

test("the CLI never calls exec for missing, duplicate, or unverified registrations", async () => {
  for (const registrations of [[], [configured, configured], ...[
    `${url}?readonly=false`, `${url}?readonly=true&connection=one`,
    "https://other.invalid/mcp", "https://mcp.posthog.com/not-mcp", `${url}?connection=one`, "https://mcp.executor.sh/mcp",
  ].map(url => [{ ...configured, transport: { ...configured.transport, url } }])]) {
    const result = await run({ registrations })
    assert.equal(result.status, 1)
    assert.match(result.out.reason, /one enabled registration/)
    assert.deepEqual(result.calls, [])
  }
  for (const servers of [[], [live, live], ...[
    { httpOrigin: null }, { httpOrigin: "https://other.invalid" }, { httpUrl: `${url}?connection=one` }, { pluginId: "plugin" },
    { authStatus: "notLoggedIn" }, { authStatus: "bearerToken" }, { runtimeStatus: "failed" }, { tools: {} },
  ].map(fields => [{ ...live, ...fields }])]) {
    const result = await run({ servers })
    assert.equal(result.status, 1)
    assert.match(result.out.reason, /did not discover/)
    assert.deepEqual(result.calls, [])
  }
})

test("the CLI withholds the query on an unverified project and withholds counts on a failed recheck", async () => {
  for (const invalid of [null, { ...project, id: "4242" }, { ...project, id: 7 }, { ...project, name: "phc_hidden" }]) {
    const before = await run({ replies: [text(invalid)] })
    assert.equal(before.status, 1)
    assert.match(before.out.reason, /before the query/)
    assert.deepEqual(before.calls, [exec(projectGet)])
  }
  const after = await run({ replies: [text(project), text(counts), text({ ...project, id: 7 })] })
  assert.equal(after.status, 1)
  assert.deepEqual(after.calls, [exec(projectGet), exec(pageviews), exec(projectGet)])
  assert.deepEqual(after.out, { ok: false, reason: "Could not reverify the active PostHog project; counts discarded." })
})

test("the CLI distinguishes a denied Trends query from malformed counts without printing provider errors", async () => {
  const denied = { isError: true, content: [{ type: "text", text: "Permission denied: missing scope phc_private" }] }
  const result = await run({ replies: [text(project), denied, text(project)] })
  assert.equal(result.status, 1)
  assert.match(result.out.reason, /permission/i)
  assert.deepEqual(result.calls, [exec(projectGet), exec(pageviews), exec(projectGet)])
})

test("the CLI rejects invalid input and never prints unrecognized provider responses", async () => {
  const invalid = await run({ input: JSON.stringify(trends({ dateRange: { date_from: ["-7d"] } })) })
  assert.equal(invalid.status, 1)
  assert.match(invalid.out.reason, /-1d to -90d/)
  assert.deepEqual(invalid.calls, [])
  const bad = await run({ replies: [text(project), text({ error: "phc_private" }), text(project)] })
  assert.equal(bad.status, 1)
  assert.match(bad.out.reason, /recognizable Trends counts/)
})

const check = (fixture: Parameters<typeof run>[0] = {}) =>
  run({ argv: ["--check", "posthog", "4242", "Example app"], input: "not read in check mode", ...fixture })
const noQuery = (calls: unknown[]) => {
  for (const call of calls) assert.deepEqual(call, exec(projectCheck))
  assert.ok(calls.length <= 1)
}

test("check mode verifies identity with one project-get and never queries, switches or logs in", async () => {
  const result = await check({ replies: [text(project)] })
  assert.equal(result.status, 0)
  assert.deepEqual(result.runs, [
    ["list", result.env, process.cwd()],
    ["connect", result.env, process.cwd(), {
      overrides: ["-c", 'mcp_servers.posthog.url="https://mcp.posthog.com/mcp"'], waitFor: "posthog",
    }],
  ])
  assert.deepEqual(result.calls, [exec(projectCheck)])
  assert.deepEqual(v.parse(ProjectGet, JSON.parse(v.parse(Exec, projectCheck).command.replace("call --json project-get ", ""))), {})
  assert.deepEqual(result.out, { ok: true, check: "identity", project: { id: 4242, name: "Example app" } })
})

test("check mode compares each active project with the expected ID and name", async () => {
  const personal = { id: 4242, name: "Example app", api_token: "phc_personal" }
  const work = { id: 9001, name: "Work app", api_token: "phc_work" }
  const expect = { Personal: ["4242", "Example app"], Work: ["9001", "Work app"] } as const
  for (const [profile, active] of [["Personal", personal], ["Work", work]] as const) {
    for (const [target, [id, name]] of Object.entries(expect)) {
      const result = await check({ profile, argv: ["--check", "posthog", id, name], replies: [text(active)] })
      noQuery(result.calls)
      if (target === profile) {
        assert.equal(result.status, 0, `${profile} → ${target}`)
        assert.deepEqual(result.out.project, { id: Number(id), name })
        assert.equal(result.env.CODEX_HOME, join(tmpdir(), profile))
      } else {
        assert.equal(result.status, 1, `${profile} → ${target}`)
        assert.equal(result.out.code, "project-mismatch")
        assert.doesNotMatch(JSON.stringify(result.out), /Example app|Work app|4242|9001/)
      }
    }
  }
})

test("two profile directories can reach the same project with a shared login", async () => {
  for (const profile of ["Personal", "Work"]) {
    const result = await check({ profile, replies: [text(project)] })
    assert.deepEqual(result.out, { ok: true, check: "identity", project: { id: 4242, name: "Example app" } })
    assert.deepEqual(result.calls, [exec(projectCheck)])
  }
})

test("check mode separates missing sign-in, unsafe runtimes and unverified projects without a query", async () => {
  const signedOut = await check({ servers: [{ ...live, authStatus: "notLoggedIn", runtimeStatus: "failed", tools: {} }] })
  assert.equal(signedOut.status, 1)
  assert.equal(signedOut.out.code, "signed-out")
  assert.deepEqual(signedOut.calls, [])

  for (const servers of [[], [live, live], ...[
    { httpOrigin: "https://other.invalid" }, { httpUrl: `${url}?connection=one` }, { pluginId: "plugin" },
    { pluginId: "plugin", authStatus: "notLoggedIn" }, { authStatus: "bearerToken" }, { runtimeStatus: "failed" }, { tools: {} },
  ].map(fields => [{ ...live, ...fields }])]) {
    const result = await check({ servers })
    assert.equal(result.out.code, "unsafe-runtime", JSON.stringify(servers))
    assert.deepEqual(result.calls, [])
  }

  for (const url of ["https://other.invalid/mcp", "https://mcp.executor.sh/mcp"]) {
    const result = await check({ registrations: [{ ...configured, transport: { ...configured.transport, url } }] })
    assert.equal(result.out.code, "unregistered")
    assert.deepEqual(result.calls, [])
  }

  for (const reply of [text(null), text({ ...project, id: "4242" }), { isError: true, ...text(project) }, text({ error: "phc_private" })]) {
    const result = await check({ replies: [reply] })
    assert.equal(result.out.code, "unverified")
    noQuery(result.calls)
  }

  const thrown = await check({ replies: [new Error("phc_thrown")] })
  assert.equal(thrown.out.code, "unavailable")
  noQuery(thrown.calls)
})

test("check mode refuses extra arguments", async () => {
  for (const argv of [["--check", "posthog", "4242"], ["--check", "posthog", "4242", "Example app", "extra"], ["posthog", "--check", "4242", "Example app"]]) {
    const result = await run({ argv })
    assert.equal(result.status, 1)
    assert.match(result.out.reason, /--check/)
    assert.deepEqual(result.calls, [])
  }
})
