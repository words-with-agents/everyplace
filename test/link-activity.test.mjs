import assert from "node:assert/strict"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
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

test("sync --watch hosts the link by default and follows the account switch from sync", async (t) => {
  const { where, env, log } = setup(t)
  const started = []
  const host = linkHost({ where, env, siteOrigin: "https://example.test", log, start: async () => {
    started.push(1)
    return { close: async () => started.push("closed") }
  } })
  await host.tick(undefined)
  await host.tick(true)
  assert.deepEqual(started, [1])
  await host.tick(false)
  await host.tick(false)
  assert.deepEqual(started, [1, "closed"])
  await host.tick(true)
  assert.deepEqual(started, [1, "closed", 1])
})

test("link on and off set the switch for the whole account through the server", async (t) => {
  const { where, env, lines, log } = setup(t)
  let shared = true
  const requests = []
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push({ url: String(url), auth: init.headers.authorization, body })
    if (typeof body.enabled === "boolean") shared = body.enabled
    return Response.json({ enabled: shared })
  })
  assert.equal(await main(["link", "off"], { env, log }), 0)
  assert.deepEqual(requests[0], { url: "https://example.test/api/device/share-sessions", auth: "Bearer t", body: { enabled: false } })
  await main(["status"], { env, log })
  assert.ok(lines.includes("Session link: off for this account"))
  assert.equal(await main(["link", "on"], { env, log }), 0)
  assert.equal(shared, true)
  await main(["status"], { env, log })
  assert.ok(lines.includes("Session link: on for this account"))
  assert.ok(!existsSync(join(where.data, "link", "off")))
  rmSync(where.config)
  await assert.rejects(main(["link", "off"], { env, log }), /isn't paired/)
  assert.equal(shared, true)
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
