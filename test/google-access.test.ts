import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { endpoint, preflight, probeOutcome, PRODUCTS, REJECTION_CAUSES, registration } from "../plugins/everyplace/skills/google-access/scripts/preflight.mjs"

const SCRIPT = resolve("plugins/everyplace/skills/google-access/scripts/preflight.mjs")
const skill = readFileSync("plugins/everyplace/skills/google-access/SKILL.md", "utf8")
const GMAIL = "https://gmailmcp.googleapis.com/mcp/v1"
const CALENDAR = "https://calendarmcp.googleapis.com/mcp/v1"
const row = (name: string, url: string, auth_status = "o_auth", enabled = true) =>
  ({ name, enabled, auth_status, transport: { type: "streamable_http", url } })
const both = [row("gmail", GMAIL), row("calendar", CALENDAR)]
const text = (value: string, isError = false) => ({ result: { content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) } })
const offered = (...paths: string[]) => text(JSON.stringify(paths.map(path => ({ path, description: "" }))))
// Synthetic private result. It must never reach the report.
const PRIVATE = "Label: Synthetic private label"

async function check(servers: unknown[], replies: unknown[] | null, options: { gmail?: string, calendar?: string } = {}) {
  const runs: unknown[] = []
  const report = await preflight({ home: "/profiles/google", ...options }, {
    env: {},
    list: async (env: { CODEX_HOME: string }) => (runs.push(["list", env.CODEX_HOME]), servers),
    gateway: async (env: { CODEX_HOME: string }, home: string, paths: string[], requests: unknown[]) => (runs.push(["gateway", env.CODEX_HOME, home, paths, requests]), replies),
  })
  assert.doesNotMatch(JSON.stringify(report), /Synthetic private/)
  return { report, runs }
}

test("the skill names Google's documented endpoints, probe tools and scopes", () => {
  assert.match(skill, /^name: google-access$/m)
  for (const value of [GMAIL, CALENDAR, "/mcp/v1self", "list_labels", "list_calendars", "Use this client for an AI-powered agent"]) assert.ok(skill.includes(value), value)
  for (const state of ["registration_missing", "registration_ambiguous", "registration_mismatch", "disabled", "oauth_required", "auth_unverified", "tool_unavailable", "unreachable", "call_rejected", "call_inconclusive", "ready"]) {
    assert.match(skill, new RegExp("`" + state + "`"), state)
  }
  assert.deepEqual(PRODUCTS.gmail.probe, { tool: "list_labels", input: {} })
  assert.deepEqual(PRODUCTS.calendar.probe, { tool: "list_calendars", input: { pageSize: 1 } })
  assert.ok(PRODUCTS.gmail.scopes.includes("https://www.googleapis.com/auth/gmail.labels"))
  assert.ok(PRODUCTS.calendar.scopes.includes("https://www.googleapis.com/auth/calendar.calendarlist.readonly"))
  assert.match(skill, /`https:\/\/mail\.google\.com\/`/)
})

test("only Google's hosted endpoints count as a registration", () => {
  assert.deepEqual(endpoint(GMAIL), { product: "gmail", url: GMAIL })
  assert.deepEqual(endpoint(CALENDAR + "self/"), { product: "calendar", url: CALENDAR + "self" })
  for (const url of [GMAIL + "?key=x", "https://gmailmcp.googleapis.com/mcp", "https://user@gmailmcp.googleapis.com/mcp/v1",
    "http://gmailmcp.googleapis.com/mcp/v1", "https://mcp.executor.sh/mcp", "not a url", undefined]) assert.equal(endpoint(url), null, String(url))
})

test("registration, sign-in and configuration problems are told apart per product", () => {
  assert.equal(registration("gmail", [], undefined).state, "registration_missing")
  assert.equal(registration("gmail", [row("calendar", CALENDAR)], undefined).state, "registration_missing")
  assert.deepEqual(registration("gmail", [row("a", GMAIL), row("b", GMAIL + "self")], undefined).servers, ["a", "b"])
  assert.equal(registration("gmail", [row("a", GMAIL), row("b", GMAIL)], "b").state, "signed_in")
  assert.equal(registration("gmail", both, "calendar").state, "registration_mismatch")
  assert.equal(registration("gmail", both, "absent").state, "registration_missing")
  assert.equal(registration("gmail", [row("gmail", GMAIL, "o_auth", false)], undefined).state, "disabled")
  assert.equal(registration("gmail", [row("gmail", GMAIL, "not_logged_in")], undefined).state, "oauth_required")
  for (const auth_status of ["unsupported", undefined]) {
    assert.equal(registration("gmail", [{ ...row("gmail", GMAIL), auth_status }], undefined).state, "auth_unverified")
  }
  assert.equal(registration("gmail", [row("my gmail", GMAIL)], undefined).state, "registration_mismatch")
  assert.equal(registration("calendar", [row("cal", CALENDAR, "bearer_token")], undefined).auth, "bearer-token")
})

test("listed tools are not readiness: only a successful probe call is", async () => {
  const listedOnly = await check(both, [offered("gmail.list_labels", "calendar.list_calendars"), text("Read 1 failed. No further calls were made.", true), text("Read 1 failed. No further calls were made.", true)])
  assert.equal(listedOnly.report.ok, false)
  for (const product of ["gmail", "calendar"]) {
    assert.equal(listedOnly.report.products[product].state, "call_rejected")
    assert.deepEqual(listedOnly.report.products[product].possibleCauses, REJECTION_CAUSES)
  }
  assert.match(REJECTION_CAUSES.join(" "), /AI-powered agent/)

  const ready = await check(both, [offered("gmail.list_labels", "calendar.list_calendars"), text(PRIVATE), text(PRIVATE)])
  assert.equal(ready.report.ok, true)
  assert.deepEqual(ready.runs, [
    ["list", "/profiles/google"],
    ["gateway", "/profiles/google", "/profiles/google", ["gmail.list_labels", "calendar.list_calendars"], [
      ["search", {}],
      ["call", { path: "gmail.list_labels", input: {} }],
      ["call", { path: "calendar.list_calendars", input: { pageSize: 1 } }],
    ]],
  ])
  assert.equal(ready.report.products.gmail.proves.tool, "list_labels")
  assert.ok(ready.report.products.gmail.proves.scopesAnyOf.includes("https://mail.google.com/"))
  assert.ok(ready.report.products.calendar.proves.scopesAnyOf.includes("https://www.googleapis.com/auth/calendar.calendarlist.readonly"))
})

test("each product keeps its own state and only signed-in ones are probed", async () => {
  const { report, runs } = await check([row("gmail", GMAIL, "not_logged_in"), row("calendar", CALENDAR)], [offered("calendar.list_calendars"), text(PRIVATE)])
  assert.equal(report.products.gmail.state, "oauth_required")
  assert.equal(report.products.calendar.state, "ready")
  assert.deepEqual((runs[1] as unknown[])[3], ["calendar.list_calendars"])

  const none = await check([], null)
  assert.deepEqual([none.report.products.gmail.state, none.report.products.calendar.state], ["registration_missing", "registration_missing"])
  assert.equal(none.runs.length, 1)
})

test("gateway outcomes map to states without echoing results", async () => {
  const notOffered = await check(both, [offered("calendar.list_calendars"), text("Tool unavailable. Search this profile for allowed reads.", true), text(PRIVATE)])
  assert.equal(notOffered.report.products.gmail.state, "tool_unavailable")
  assert.equal((await check(both, null)).report.products.calendar.state, "unreachable")
  assert.deepEqual(probeOutcome("gmail", text("Stopped before returning potentially sensitive data.", true)).resultWithheld, true)
  assert.equal(probeOutcome("gmail", { error: { code: -32602 } }).state, "unreachable")
  assert.equal(probeOutcome("calendar", text(PRIVATE + " Read 1 failed.", true)).state, "unreachable")
})

test("an opaque gateway error after discovery includes Google troubleshooting without attributing the failure", async () => {
  const { report } = await check(both, [
    offered("gmail.list_labels", "calendar.list_calendars"),
    text("Could not complete the read. Check the selected Codex profile and its connections.", true),
    null,
  ])
  assert.equal(report.products.gmail.state, "call_inconclusive")
  assert.deepEqual(report.products.gmail.possibleCauses, REJECTION_CAUSES)
  assert.equal(report.products.calendar.state, "unreachable")
  assert.equal(report.products.calendar.possibleCauses, undefined)
})

test("the script lists registrations from the selected profile directory and prints no probe content", context => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "everyplace-google-")))
  context.after(() => rmSync(bin, { recursive: true, force: true }))
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.slice(2).join(" ") !== "mcp list --json" || process.env.CODEX_HOME !== ${JSON.stringify(bin)} || process.cwd() !== process.env.CODEX_HOME) process.exit(3)
console.log(${JSON.stringify(JSON.stringify(both))})
`)
  writeFileSync(join(bin, "everyplace"), `#!${process.execPath}
const args = process.argv.slice(2).join(" ")
if (args !== ${JSON.stringify(`gateway --codex-home ${bin} --allow gmail.list_labels --allow calendar.list_calendars`)}) process.exit(3)
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === "initialize") return reply(id, { protocolVersion: "2025-11-25", capabilities: { tools: {} } })
  if (params.name === "search") return reply(id, { content: [{ type: "text", text: JSON.stringify([{ path: "gmail.list_labels" }, { path: "calendar.list_calendars" }]) }] })
  if (params.arguments.path === "gmail.list_labels") return reply(id, { content: [{ type: "text", text: ${JSON.stringify(PRIVATE)} }] })
  reply(id, { isError: true, content: [{ type: "text", text: "Could not complete the read. Check the selected Codex profile and its connections." }] })
})
`)
  for (const name of ["codex", "everyplace"]) chmodSync(join(bin, name), 0o755)
  const run = spawnSync(process.execPath, [SCRIPT, "--codex-home", bin], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" })
  assert.ifError(run.error)
  assert.equal(run.status, 1, run.stderr)
  assert.ok(run.stdout, run.stderr)
  assert.doesNotMatch(run.stdout, /Synthetic private/)
  const report = JSON.parse(run.stdout)
  assert.equal(report.products.gmail.state, "ready")
  assert.equal(report.products.calendar.state, "call_inconclusive")
  assert.deepEqual(report.products.calendar.possibleCauses, REJECTION_CAUSES)

  for (const args of [[], ["--codex-home", "relative"], ["--codex-home", "/p", "--gmail", "a b"], ["--codex-home", "/p", "--other"]]) {
    assert.equal(spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" }).status, 2, args.join(" "))
  }
})
