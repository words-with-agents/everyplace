import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { recordAction } from "../cli/src/actions.mjs"
import { activityMethods, ask } from "../cli/src/link-activity.mjs"
import { linkHost } from "../cli/src/link.mjs"
import { main, paths } from "../cli/src/main.mjs"

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-activity-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  writeFileSync(where.config, JSON.stringify({ server: "https://example.test", token: "t", machineId: "host-1", workspaceId: "w1" }))
  const lines = []
  return { home, env, where, lines, log: line => lines.push(line) }
}

function codexSession(home, now) {
  const dir = join(home, ".codex", "sessions")
  mkdirSync(dir, { recursive: true })
  const cwd = join(home, "work", "demo")
  mkdirSync(join(cwd, ".git"), { recursive: true })
  const file = join(dir, "rollout-demo.jsonl")
  const event = (type, timestamp) => JSON.stringify({ type: "event_msg", timestamp, payload: { type } }) + "\n"
  writeFileSync(file, JSON.stringify({ type: "session_meta", timestamp: now - 1000, payload: { id: "s1", cwd } }) + "\n" + event("task_started", now - 500))
  return { file, event }
}

test("activity.list returns this computer's sessions and goes idle after 120 seconds", async (t) => {
  const { home, where } = setup(t)
  let now = Date.now()
  codexSession(home, now)
  const { "activity.list": list } = activityMethods({ where, now: () => now })
  assert.equal(list.scope, "read")
  const first = await list.run()
  assert.deepEqual(first.computers, ["host-1"])
  assert.equal(first.checkedAt, now)
  assert.equal(first.sessions.length, 1)
  assert.equal(first.sessions[0].agent, "codex")
  assert.equal(first.sessions[0].project, "demo")
  assert.equal(first.sessions[0].status, "running")
  assert.equal(first.sessions[0].machineId, undefined)
  now += 121_000
  assert.equal((await list.run()).sessions[0].status, "idle")
})

test("ask reaches a paired device as a waiting row and returns the answer given through activity.answer", async (t) => {
  const { where, lines, log } = setup(t)
  const { "activity.list": list, "activity.answer": answer } = activityMethods({ where })
  assert.equal(answer.scope, "send")
  const asking = ask("Continue?", { choice: ["Yes", "No"], timeout: "60" }, where, log)
  let row
  while (!row) {
    row = (await list.run()).sessions.find(session => session.status === "waiting")
    if (!row) await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(row.agent, "Everyplace")
  assert.deepEqual(row.question, { text: "Continue?", choices: ["Yes", "No"], expiresAt: row.startedAt + 60_000 })
  assert.throws(() => answer.run({ id: row.id, answer: "Maybe" }), { code: "question_closed" })
  assert.deepEqual(answer.run({ id: row.id, answer: "No" }), { ok: true })
  assert.equal(await asking, 0)
  assert.deepEqual(lines, ["No"])
  assert.throws(() => answer.run({ id: row.id, answer: "Yes" }), { code: "question_closed" })
  assert.throws(() => answer.run({ id: "../config", answer: "Yes" }), { code: "question_closed" })
  const after = (await list.run()).sessions.find(session => session.id === row.id)
  assert.equal(after.status, "done")
  assert.equal(after.question, undefined)
})

test("an expired question fails and is closed to answers", async (t) => {
  const { where, lines, log } = setup(t)
  const { "activity.list": list, "activity.answer": answer } = activityMethods({ where })
  await assert.rejects(ask("Continue?", { choice: ["A", "B"], timeout: "1" }, where, log), /timed out/)
  assert.deepEqual(lines, [])
  const [row] = (await list.run()).sessions.filter(session => session.agent === "Everyplace")
  assert.equal(row.status, "failed")
  assert.throws(() => answer.run({ id: row.id, answer: "A" }), { code: "question_closed" })
})

test("ask keeps its validation rules and works without pairing", async (t) => {
  const { where, env, log } = setup(t)
  await assert.rejects(ask("Continue?", { choice: ["Yes", " Yes "] }, where, log), /choices/)
  await assert.rejects(ask("Continue?", { choice: ["A", "B"], timeout: "1801" }, where, log), /timeout/)
  await assert.rejects(ask("Open /etc/passwd", { choice: ["A", "B"] }, where, log), /local paths/)
  rmSync(where.config)
  await assert.rejects(main(["ask", "Which?", "--choice", "A", "--choice", "B", "--timeout", "1"], { env, log }), /timed out/)
  assert.equal(readdirSync(join(where.data, "link", "questions")).length, 1)
})

test("jobs.report returns this computer's fleetjobs report, or none when fleetjobs is not installed", async (t) => {
  const { home, where } = setup(t)
  const now = Date.now()
  const env = { PATH: home, FLEETJOBS_DIR: home }
  const { "jobs.report": jobs } = activityMethods({ where, env, now: () => now })
  assert.equal(jobs.scope, "read")
  assert.deepEqual(await jobs.run(), { computers: ["host-1"], report: null })
  const queued = { schema: "fleetjobs/job@1", lane: "light", cwd: "/private/app", argv: ["secret"], state: "queued", submittedAt: now / 1000 - 5 }
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '${JSON.stringify({ schema: "fleetjobs/status@1", jobs: [queued] })}'`, { mode: 0o700 })
  const { computers, report } = await jobs.run()
  assert.deepEqual(computers, ["host-1"])
  assert.equal(report.reportedAt, now)
  assert.equal(report.liveCount, 1)
  assert.deepEqual(report.queue.map(job => [job.project, job.lane]), [["app", "light"]])
  assert.doesNotMatch(JSON.stringify(report), /secret|private/)
})

test("actions.list returns 30 days of actions with hashed subjects and no detail", async (t) => {
  const { where } = setup(t)
  const now = Date.now()
  const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
  const base = { kind: "revive", actor: "recovery", subjectKind: "thread", outcome: "ok" }
  recordAction(where.data, { ...base, id: uuid(1), at: now - 1000, subject: "private-thread", cause: "quota", detail: { title: "private title", project: "app" } })
  recordAction(where.data, { ...base, id: uuid(2), at: now - 2000, subject: "private-thread" })
  recordAction(where.data, { ...base, id: uuid(3), at: now - 31 * 86_400_000, subject: "old" })
  const { "actions.list": list } = activityMethods({ where, now: () => now })
  assert.equal(list.scope, "read")
  const answer = list.run()
  assert.deepEqual(answer.computers, ["host-1"])
  assert.equal(answer.more, false)
  assert.deepEqual(answer.actions.map(row => row.id), [uuid(1), uuid(2)])
  assert.deepEqual(Object.keys(answer.actions[0]).sort(), ["actor", "at", "cause", "id", "kind", "outcome", "project", "subject", "subjectKind"])
  assert.match(answer.actions[0].subject, /^[a-f0-9]{64}$/)
  assert.equal(answer.actions[0].subject, answer.actions[1].subject)
  assert.doesNotMatch(JSON.stringify(answer), /private/)
  assert.equal(list.run({ limit: 1 }).more, true)
  assert.throws(() => list.run({ limit: 201 }), { code: "invalid_request" })
})

test("activity.list collects at most once every 30 seconds", async (t) => {
  const { home, where } = setup(t)
  let now = Date.now()
  const { file, event } = codexSession(home, now)
  const { "activity.list": list } = activityMethods({ where, now: () => now })
  await list.run()
  appendFileSync(file, event("task_complete", now))
  now += 1000
  assert.equal((await list.run()).sessions[0].status, "running")
  now += 31_000
  assert.equal((await list.run()).sessions[0].status, "done")
})

test("link off and on switch the session link, and sync --watch hosts it only while on", async (t) => {
  const { where, env, lines, log } = setup(t)
  const started = []
  const host = linkHost({ where, env, siteOrigin: "https://example.test", log, start: async () => {
    started.push(1)
    return { close: async () => started.push("closed") }
  } })
  await host.tick()
  await host.tick()
  assert.deepEqual(started, [1])
  assert.equal(await main(["link", "off"], { env, log }), 0)
  await host.tick()
  assert.deepEqual(started, [1, "closed"])
  await host.tick()
  assert.deepEqual(started, [1, "closed"])
  assert.ok(existsSync(join(where.data, "link", "off")))
  await main(["status"], { env, log })
  assert.ok(lines.includes("Session link: off"))
  assert.equal(await main(["link", "on"], { env, log }), 0)
  await host.tick()
  assert.deepEqual(started, [1, "closed", 1])
})

test("a link that cannot start logs one line and never throws; one already serving is skipped quietly", async (t) => {
  const { where, env, lines, log } = setup(t)
  let error = new Error("listen EADDRINUSE: address already in use")
  const host = linkHost({ where, env, siteOrigin: "https://example.test", log, start: async () => { throw error } })
  await host.tick()
  await host.tick()
  assert.equal(lines.length, 1)
  assert.match(lines[0], /EADDRINUSE/)
  error = new Error("everyplace link serve is already running.")
  await host.tick()
  assert.equal(lines.length, 1)
})
