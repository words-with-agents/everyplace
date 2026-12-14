import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as v from "valibot"
import { checkConnection, checkProject, checkQuery } from "../plugins/everyplace/skills/posthog-events/scripts/check.mjs"

// The hosted PostHog MCP exposes one `exec` tool. Input schemas below are from its `info` output in December 2026:
// exec { command, context, llm_model?, conversation_id? }, project-get { id? }, query-trends { series (required),
// kind, dateRange, interval, filterTestAccounts, properties, breakdownFilter, compareFilter, trendsFilter, aggregation_group_type_index }.
const Exec = v.strictObject({ command: v.string(), context: v.string(), llm_model: v.optional(v.string()), conversation_id: v.optional(v.string()) })
const ProjectGet = v.strictObject({ id: v.optional(v.pipe(v.number(), v.integer())) })
const EventsNode = v.object({ kind: v.literal("EventsNode"), event: v.string(), math: v.optional(v.string()) })
const QueryTrends = v.strictObject({
  kind: v.optional(v.literal("TrendsQuery")),
  series: v.pipe(v.array(EventsNode), v.minLength(1)),
  dateRange: v.optional(v.object({ date_from: v.string() })),
  interval: v.optional(v.picklist(["second", "minute", "hour", "day", "week", "month", "quarter", "year"])),
  filterTestAccounts: v.optional(v.boolean()),
  properties: v.optional(v.array(v.unknown())),
  breakdownFilter: v.optional(v.record(v.string(), v.unknown())),
  compareFilter: v.optional(v.record(v.string(), v.unknown())),
  trendsFilter: v.optional(v.record(v.string(), v.unknown())),
  aggregation_group_type_index: v.optional(v.pipe(v.number(), v.integer())),
})

const SKILL_DIR = "plugins/everyplace/skills/posthog-events"
const skill = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8")
const examples = [...skill.matchAll(/```json exec\n([\s\S]*?)```/g)].map(match => v.parse(Exec, JSON.parse(match[1]!)))
const call = (command: string) => /^call --json ([a-z-]+) (\{[\s\S]*\})$/.exec(command)!
const queries = examples.filter(input => input.command.includes("query-trends"))
const pageviews = queries[0]!

const report = (rows: object[]) => ({ toolsCalled: false, executor: false, connections: rows })
const posthog = { origin: "workspace", name: "PostHog", server: "posthog", status: "discovered", auth: "oAuth", tools: 1, executor: false }
// Synthetic project; the token field shows the check drops it.
const project = { id: 4242, name: "Example app", api_token: "phc_synthetic", timezone: "UTC" }
const trends = (query: object) => ({ command: `call --json query-trends ${JSON.stringify(query)}`, context: "count" })
const series = [{ kind: "EventsNode", event: "$pageview" }]

test("every example matches PostHog's exec and sub-tool schemas", () => {
  assert.equal(examples.length, 3)
  const [check, ...rest] = examples
  const [, tool, args] = call(check!.command)
  assert.equal(tool, "project-get")
  assert.deepEqual(v.parse(ProjectGet, JSON.parse(args!)), {})
  assert.equal(rest.length, 2)
  for (const input of rest) {
    const [, name, query] = call(input.command)
    assert.equal(name, "query-trends")
    v.parse(QueryTrends, JSON.parse(query!))
  }
})

test("every query example passes the bounded check", () => {
  assert.deepEqual(checkQuery(pageviews), { ok: true, events: ["$pageview"], days: 7 })
  assert.deepEqual(checkQuery(queries[1]), { ok: true, events: ["$pageview", "user signed up"], days: 30 })
})

test("the connection check passes one direct OAuth registration", () => {
  assert.deepEqual(checkConnection(report([posthog, { ...posthog, server: "drop", name: "Drop" }]), "posthog"), { ok: true, server: "posthog" })
})

test("the connection check fails closed", () => {
  const cases: [unknown, string | undefined, RegExp][] = [
    [report([posthog]), undefined, /Name the PostHog server/],
    [report([{ ...posthog, server: "[hidden]" }]), "[hidden]", /Name the PostHog server/],
    [{}, "posthog", /Not an everyplace/],
    [report([]), "posthog", /found 0/],
    [report([posthog, { ...posthog, origin: "local" }]), "posthog", /found 2/],
    [report([{ ...posthog, executor: true }]), "posthog", /Executor/],
    [report([{ ...posthog, status: "login-required" }]), "posthog", /login-required/],
    [report([{ ...posthog, status: "missing" }]), "posthog", /missing/],
    [report([{ ...posthog, auth: "bearerToken" }]), "posthog", /bearerToken/],
    [report([{ ...posthog, server: "[hidden]" }]), "posthog", /found 0/],
  ]
  for (const [input, server, reason] of cases) {
    const result = checkConnection(input, server!)
    assert.equal(result.ok, false)
    assert.match(result.reason, reason)
  }
})

test("the project check passes only the expected project and drops the token", () => {
  const result = checkProject(project, "4242", "Example app")
  assert.deepEqual(result, { ok: true, project: { id: 4242, name: "Example app" } })
  assert.doesNotMatch(JSON.stringify(result), /phc_/)
})

test("the project check fails closed on a missing or wrong project", () => {
  const cases: [unknown, string, string, RegExp][] = [
    [project, "", "Example app", /expected project/],
    [project, "4242", "", /expected project/],
    [project, "0x1092", "Example app", /expected project/],
    [project, "abc", "Example app", /expected project/],
    [null, "4242", "Example app", /not a project/],
    [{ name: "Example app" }, "4242", "Example app", /not a project/],
    [{ ...project, id: "4242" }, "4242", "Example app", /not a project/],
    [{ ...project, id: 7 }, "4242", "Example app", /active project is 7/],
    [{ ...project, name: "Other app" }, "4242", "Example app", /named "Other app"/],
  ]
  for (const [input, id, name, reason] of cases) {
    const result = checkProject(input, id, name)
    assert.equal(result.ok, false)
    assert.match(result.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /phc_/)
  }
})

test("the query check rejects anything but a bounded trends count", () => {
  const cases: [unknown, RegExp][] = [
    [null, /exec input/],
    [{ ...pageviews, llm_model: "x" }, /Unexpected exec fields: llm_model/],
    [{ ...pageviews, context: " " }, /context/],
    [{ command: "call --json execute-sql {\"query\":\"select 1\"}", context: "x" }, /Only/],
    [{ command: "call --json switch-project {\"projectId\":1}", context: "x" }, /Only/],
    [{ command: "call query-trends {}", context: "x" }, /Only/],
    [{ command: "call --json query-trends {nope}", context: "x" }, /not JSON/],
    [trends({ series }), /dateRange/],
    [trends({ series: [], dateRange: { date_from: "-7d" } }), /1 to 5 series/],
    [trends({ series: Array(6).fill(series[0]), dateRange: { date_from: "-7d" } }), /1 to 5 series/],
    [trends({ series: [{ kind: "ActionsNode", id: 1 }], dateRange: { date_from: "-7d" } }), /\{ kind, event, math\? \}/],
    [trends({ series: [{ kind: "ActionsNode", event: "x" }], dateRange: { date_from: "-7d" } }), /EventsNode/],
    [trends({ series: [{ kind: "EventsNode", event: "" }], dateRange: { date_from: "-7d" } }), /names one event/],
    [trends({ series: [{ ...series[0], math: "sum" }], dateRange: { date_from: "-7d" } }), /math/],
    [trends({ series: [{ ...series[0], properties: [] }], dateRange: { date_from: "-7d" } }), /\{ kind, event, math\? \}/],
    [trends({ series: [{ ...series[0], event: " " }], dateRange: { date_from: "-7d" } }), /names one event/],
    [trends({ series, dateRange: { date_from: ["-7d"] } }), /-1d to -90d/],
    [trends({ series, dateRange: { date_from: "-91d" } }), /-1d to -90d/],
    [trends({ series, dateRange: { date_from: "-0d" } }), /-1d to -90d/],
    [trends({ series, dateRange: { date_from: "2026-01-01" } }), /-1d to -90d/],
    [trends({ series, dateRange: { date_from: "-7d", date_to: "-1d" } }), /dateRange must be/],
    [trends({ series, dateRange: { date_from: "-7d" }, interval: "hour" }), /interval/],
    [trends({ series, dateRange: { date_from: "-7d" }, breakdownFilter: {} }), /breakdownFilter/],
    [trends({ series, dateRange: { date_from: "-7d" }, properties: [] }), /properties/],
    [trends({ series, dateRange: { date_from: "-7d" }, kind: "HogQLQuery" }), /TrendsQuery/],
    [trends({ series, dateRange: { date_from: "-7d" }, filterTestAccounts: "yes" }), /boolean/],
  ]
  for (const [input, reason] of cases) {
    const result = checkQuery(input)
    assert.equal(result.ok, false, JSON.stringify(input))
    assert.match(result.reason, reason)
  }
})

test("the script exits 1 with a reason and 0 on a pass", () => {
  const run = (args: string[], input: string) => {
    try {
      return { code: 0, out: JSON.parse(execFileSync(process.execPath, [`${SKILL_DIR}/scripts/check.mjs`, ...args], { input, encoding: "utf8" })) }
    } catch (error) {
      const { status, stdout } = error as { status: number, stdout: string }
      return { code: status, out: JSON.parse(stdout) }
    }
  }
  assert.deepEqual(run(["project", "4242", "Example app"], JSON.stringify(project)), { code: 0, out: { ok: true, project: { id: 4242, name: "Example app" } } })
  assert.equal(run(["project", "4242", "Example app"], JSON.stringify({ ...project, id: 1 })).code, 1)
  assert.equal(run(["query"], JSON.stringify(pageviews)).code, 0)
  assert.equal(run(["query"], "not json").code, 1)
  assert.equal(run(["connection", "posthog"], JSON.stringify(report([{ ...posthog, auth: "notLoggedIn" }]))).code, 1)
  for (const command of ["nope", "constructor", "__proto__", "toString"]) {
    const rejected = run([command], JSON.stringify(project))
    assert.equal(rejected.code, 1)
    assert.match(rejected.out.reason, /Usage/)
    assert.doesNotMatch(JSON.stringify(rejected.out), /phc_synthetic/)
  }
})

test("the skill stays read-only and keeps the token out", () => {
  assert.match(skill, /Never call `switch-project`, `switch-organization`, `execute-sql`/)
  assert.match(skill, /never capture events/)
  assert.match(skill, /A check in one profile proves nothing about another/)
  assert.match(skill, /run the project check from step 3 again\. If the project changed, discard the counts/)
  assert.match(skill, /Never repeat, store or log it/)
  assert.match(skill, /Never pick another project from `projects-get`/)
})
