import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { activityShareCommand } from "../app/utils/action-prompt.ts"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { ask } from "../cli/src/share-activity.mjs"

test("activity sharing targets the current workspace and server with the configured CLI archive", () => {
  assert.equal(activityShareCommand("https://preview.example.test", "ws_one", "everyplace-cli/abc.tgz"),
    "npx --yes --package=https://preview.example.test/everyplace-cli/abc.tgz everyplace sync --share-activity --profile 'ws_one' --server 'https://preview.example.test'")
  assert.match(activityShareCommand("https://example.test", "ws_two"), /example\.test\/everyplace\.tgz /)
})

function setup(t: TestContext, withoutFleetjobs = false) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-activity-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "data")
  mkdirSync(data)
  const pair = (token: string) => writeFileSync(join(data, "config.json"), JSON.stringify({
    server: "https://example.test", token, machineId: "private-host", workspaceId: "w1",
  }))
  pair("private-token")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data, ...(withoutFleetjobs ? { PATH: home } : {}) }
  const lines: string[] = []
  const run = (...args: string[]) => main(args, { env, log: (line: string) => lines.push(line) })
  const activity: any[] = []
  const answers: string[] = []
  const polls: string[] = []
  const usage: object[] = []
  const syncs: object[] = []
  const items = [
    { id: "rules", kind: "instruction", name: "style.md", body: "Project rules", source: "", version: 1, updatedAt: 0 },
    { id: "docs", kind: "connection", name: "docs", body: "https://example.org/mcp", source: "", version: 1, updatedAt: 0 },
  ]
  let fail = false
  let epoch = 0
  let epochResponse: Promise<void> | undefined
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/device/sync") {
      const body = JSON.parse(String(init.body))
      syncs.push(body)
      return Response.json({ revision: 1, items: body.since === -1 ? items : undefined })
    }
    assert.equal(init.redirect, "error")
    assert.doesNotMatch(String(init.body), /private-|password|sessionId|prompt|output|arguments|ghp_|[/\\]/)
    const body = JSON.parse(String(init.body))
    if (withoutFleetjobs && url.pathname === "/api/device/jobs") {
      assert.deepEqual(body, { epoch: true })
      return Response.json({ epoch: 0 })
    }
    if (url.pathname === "/api/device/usage") {
      usage.push(body)
      return Response.json({ stored: true })
    }
    if (url.pathname === "/api/device/answer") {
      polls.push(body.id)
      return Response.json({ answer: answers.shift() ?? null })
    }
    assert.equal(url.pathname, "/api/device/activity")
    if (body.epoch === true) {
      const response = Response.json({ epoch })
      await epochResponse
      return response
    }
    activity.push(body)
    if (body.clear) epoch++
    else assert.equal(body.epoch, epoch)
    return Response.json({ ok: !fail }, { status: fail ? 503 : 200 })
  })
  return { home, run, pair, lines, activity, answers, polls, usage, syncs, offline: (value: boolean) => { fail = value }, delayEpoch: (response: Promise<void>) => { epochResponse = response } }
}

test("standalone activity consent preserves managed project instructions and MCP settings", async t => {
  const { home, run, activity, syncs } = setup(t)
  const project = join(home, "project")
  mkdirSync(project)
  assert.equal(await run("sync", "--project", project), 0)
  const links = ["AGENTS.md", ".mcp.json", ".codex/config.toml"].map(file => join(project, file))
  const readLinks = () => links.map(file => readFileSync(file, "utf8"))
  const contents = readLinks()
  const bound = ["--workspace", "w1", "--server", "https://example.test"]
  syncs.length = 0
  assert.equal(await run("sync", "--share-activity", ...bound), 0)
  assert.deepEqual(readLinks(), contents)
  assert.equal(await run("sync", "--no-share-activity"), 0)
  assert.deepEqual(readLinks(), contents)
  assert.deepEqual(activity, [{ clear: true }])
  assert.deepEqual(syncs, [])
})

test("an opt-in response received after opt-out cannot restore local sharing", async t => {
  const { run, lines, delayEpoch } = setup(t)
  const response = Promise.withResolvers<void>()
  delayEpoch(response.promise)
  const enabling = run("sync", "--share-activity")
  try {
    assert.equal(await run("sync", "--no-share-activity"), 0)
  } finally {
    response.resolve()
    await enabling
  }
  await run("status")
  assert.ok(lines.includes("Activity sharing: off"))
  assert.equal(await run("sync", "--share-activity"), 0)
  await run("status")
  assert.ok(lines.includes("Activity sharing: on"))
})

test("ask sends only an explicit question to the opted-in pairing and prints its chosen answer", async t => {
  const { run, pair, lines, activity, polls, answers } = setup(t)
  const ask = () => run("ask", "Continue?", "--choice", "Yes", "--choice", "No", "--timeout", "60")
  await assert.rejects(ask(), /share-activity/)
  await assert.rejects(run("sync", "--share-activity", "--workspace", "other", "--server", "https://example.test"), /does not match/)
  await assert.rejects(ask(), /share-activity/)
  assert.equal(await run("sync", "--share-activity"), 0)
  await assert.rejects(run("ask", "Continue?", "--choice", "Yes", "--choice", " Yes "), /choices/)
  await assert.rejects(run("ask", "Continue?", "--choice", "A", "--choice", "B", "--timeout", "1801"), /timeout/)
  assert.equal(activity.length, 0)
  answers.push("No")
  lines.length = 0
  assert.equal(await ask(), 0)
  assert.deepEqual(lines, ["No"])
  const waiting = activity[0].sessions[0]
  assert.deepEqual(waiting.question, { text: "Continue?", choices: ["Yes", "No"], expiresAt: waiting.startedAt + 60_000 })
  assert.equal(waiting.status, "waiting")
  assert.deepEqual(polls, [waiting.id])
  assert.equal(activity[1].sessions[0].id, waiting.id)
  assert.equal(activity[1].sessions[0].status, "done")
  assert.ok(!activity[1].sessions[0].question)
  pair("new-pairing")
  await assert.rejects(ask(), /share-activity/)
})

test("ask collects replies from the last polling interval even if the status update fails", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 })
  const lines: string[] = []
  const reads: number[] = []
  const send = async (path: string, body: { sessions: { status: string }[] }, timeout: number) => {
    if (path === "answer") {
      reads.push(Date.now())
      assert.ok(timeout > 0 && timeout <= 10_000)
      return { answer: Date.now() >= 2000 ? "B" : null }
    }
    if (body.sessions[0]!.status !== "waiting") throw new Error("Status update failed.")
    return { ok: true }
  }
  const result = ask("Which?", { choice: ["A", "B"], timeout: 2 }, send, (line: string) => lines.push(line))
  await new Promise<void>(resolve => setImmediate(resolve))
  t.mock.timers.tick(2000)
  assert.equal(await result, 0)
  assert.deepEqual(reads, [1000, 3000])
  assert.deepEqual(lines, ["B"])
})

test("ask preserves a polling error if the final status update fails too", async () => {
  const send = async (path: string, body: { sessions: { status: string }[] }) => {
    if (path === "answer") throw new Error("Polling failed.")
    if (body.sessions[0]!.status !== "waiting") throw new Error("Status update failed.")
    return { ok: true }
  }
  await assert.rejects(ask("Which?", { choice: ["A", "B"] }, send, assert.fail), /Polling failed/)
})

test("ask expires without accepting any implicit answer and reports failure", async t => {
  const { run, activity, lines } = setup(t)
  await run("sync", "--share-activity")
  lines.length = 0
  await assert.rejects(run("ask", "Continue?", "--choice", "A", "--choice", "B", "--timeout", "1"), /timed out/)
  assert.deepEqual(lines, [])
  assert.equal(activity.at(-1).sessions[0].status, "failed")
})

test("activity uses real session state, safe project labels and a 30-day window independently from usage", async t => {
  const { home, run, activity, usage, offline, pair } = setup(t)
  const dir = join(home, ".codex", "sessions")
  mkdirSync(dir, { recursive: true })
  const cwd = join(home, "private-user", "demo")
  mkdirSync(join(cwd, ".git"), { recursive: true })
  const now = Date.now()
  const file = join(dir, "rollout-private-file.jsonl")
  const event = (type: string, timestamp: number, error?: object | null) => JSON.stringify({ type: "event_msg", timestamp, payload: { type, error, prompt: "private-text" } }) + "\n"
  writeFileSync(file, JSON.stringify({ type: "session_meta", timestamp: now - 1000, payload: { id: "private-session", cwd } }) + "\n" + event("task_started", now - 500))
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  const claude = (age: number) => JSON.stringify({
    timestamp: now - age, sessionId: "private-" + age, type: "assistant", cwd: join(home, "ghp_example"),
    message: { content: [{ type: "tool_use", id: "private-call", name: "Read", input: { password: "private-value" } }] },
  }) + "\n"
  writeFileSync(join(folder, "private-log.jsonl"), claude(31 * 86400000) + claude(600000))
  assert.equal(await run("sync", "--no-share-activity"), 0)
  assert.equal(await run("sync", "--share-usage"), 0)
  assert.ok(usage.length)
  usage.length = 0
  activity.length = 0
  offline(true)
  assert.equal(await run("sync", "--share-activity"), 1)
  offline(false)
  assert.equal(await run("sync"), 0)
  assert.equal(activity.length, 2)
  const [codex, stale] = activity[1].sessions
  assert.equal(activity[1].sessions.length, 2)
  assert.equal(codex.project, "demo")
  assert.equal(codex.status, "running")
  assert.equal(stale.status, "idle")
  assert.equal(stale.project, undefined)
  assert.equal(usage.length, 0)
  await run("sync")
  assert.equal(activity.length, 2)
  appendFileSync(file, event("task_complete", now, { message: "private-message" }))
  await run("sync")
  assert.deepEqual(activity.at(-1).sessions, [{ ...codex, updatedAt: now, status: "failed" }])
  await run("sync", "--no-share-activity")
  assert.deepEqual(activity.at(-1), { clear: true })
  await run("sync")
  assert.equal(activity.length, 4)
  await run("sync", "--share-activity")
  assert.equal(activity.at(-1).sessions.length, 2)
  pair("new-pairing")
  await run("sync")
  // A new pairing starts with sharing on and its own history.
  assert.equal(activity.length, 6)
  assert.notEqual(activity.at(-1).sessions[0].id, codex.id)
})

test("one-shot sync reports missing fleetjobs without skipping usage or activity uploads", async t => {
  const { home, run, lines, activity, usage } = setup(t, true)
  assert.equal(await run("sync", "--share-activity"), 0)
  const folder = join(home, ".claude", "projects")
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, "session.jsonl"), JSON.stringify({
    timestamp: Date.now(), sessionId: "private-session", type: "assistant",
    message: { content: [{ type: "tool_use", id: "private-call", name: "Read", input: {} }] },
  }) + "\n")
  assert.equal(await run("sync", "--share-jobs", "--share-usage"), 1)
  assert.ok(lines.some(line => line.includes("Couldn't share jobs")))
  assert.equal(usage.length, 1)
  assert.equal(activity.at(-1).sessions.length, 1)
})
