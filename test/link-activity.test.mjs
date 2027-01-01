import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { recordAction } from "../cli/src/actions.mjs"
import { linkEnabled, saveSessionPolicy } from "../cli/src/link-policy.mjs"
import { activityMethods, ask } from "../cli/src/link-activity.mjs"
import { answerActivity, questionPairing, readLink } from "../app/utils/link-activity.ts"
import { pairDevice, SITE } from "./link-fixtures.mjs"
import { startLink, linkHost } from "../cli/src/link.mjs"
import { main, paths, syncOnce } from "../cli/src/main.mjs"

function setup(t, synced = true) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-activity-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  const where = paths(env)
  mkdirSync(where.data, { recursive: true })
  const config = { server: "https://example.test", token: "t", machineId: "host-1", workspaceId: "w1" }
  writeFileSync(where.config, JSON.stringify(config))
  if (synced) saveSessionPolicy(where, config, {})
  const lines = []
  return { home, env, config, where, lines, log: line => lines.push(line) }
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

describe("link activity (isolated)", { concurrency: 6 }, () => {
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
  const [accepted] = (await list.run()).sessions
  assert.equal(accepted.status, "done")
  assert.equal(await asking, 0)
  assert.deepEqual(lines, ["No"])
  assert.throws(() => answer.run({ id: row.id, answer: "Yes" }), { code: "question_closed" })
  assert.throws(() => answer.run({ id: "../config", answer: "Yes" }), { code: "question_closed" })
  const after = (await list.run()).sessions.find(session => session.id === row.id)
  assert.equal(after.updatedAt, accepted.updatedAt)
  assert.equal(after.status, "done")
  assert.equal(after.question, undefined)
})

test("an expired question fails and is closed to answers", async (t) => {
  const { where, lines, log } = setup(t)
  const { "activity.list": list, "activity.answer": answer } = activityMethods({ where })
  await assert.rejects(ask("Continue?", { choice: ["A", "B"], timeoutMs: 50 }, where, log), /timed out/)
  assert.deepEqual(lines, [])
  const [row] = (await list.run()).sessions.filter(session => session.agent === "Everyplace")
  assert.equal(row.status, "failed")
  assert.throws(() => answer.run({ id: row.id, answer: "A" }), { code: "question_closed" })
})

test("ask keeps its validation rules and works without pairing", async (t) => {
  const { where, log } = setup(t)
  await assert.rejects(ask("Continue?", { choice: ["Yes", " Yes "] }, where, log), /choices/)
  await assert.rejects(ask("Continue?", { choice: ["A", "B"], timeout: "1801" }, where, log), /timeout/)
  await assert.rejects(ask("Open /etc/passwd", { choice: ["A", "B"] }, where, log), /local paths/)
  rmSync(where.config)
  await assert.rejects(ask("Which?", { choice: ["A", "B"], timeoutMs: 50 }, where, log), /timed out/)
  assert.equal(readdirSync(join(where.data, "link", "questions")).length, 1)
})

test("CLI ask --timeout 0 and --timeout 1801 still reject", async (t) => {
  const { env, log } = setup(t)
  await assert.rejects(main(["ask", "Which?", "--choice", "A", "--choice", "B", "--timeout", "0"], { env, log }), /timeout/)
  await assert.rejects(main(["ask", "Which?", "--choice", "A", "--choice", "B", "--timeout", "1801"], { env, log }), /timeout/)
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

test("jobs.report withholds an in-flight report when the link switches off", async (t) => {
  const { where, env } = setup(t)
  const pending = activityMethods({ where, env })["jobs.report"].run()
  mkdirSync(join(where.data, "link"), { recursive: true })
  writeFileSync(join(where.data, "link", "off"), "")
  await assert.rejects(pending, { code: "link_off" })
})

test("sync --watch follows the account switch across separate hosts", async (t) => {
  const { where, env, log, config } = setup(t, false)
  const started = []
  const methods = activityMethods({ where: paths(env), env })
  const host = linkHost({ where, env, siteOrigin: "https://example.test", log, start: async () => {
    started.push(1)
    return { close: async () => started.push("closed") }
  } })
  await host.tick()
  assert.deepEqual(started, [])
  saveSessionPolicy(where, config, {})
  await host.tick()
  assert.deepEqual(started, [1])
  saveSessionPolicy(where, config, { shareSessions: false })
  await host.tick()
  await host.tick()
  assert.deepEqual(started, [1, "closed"])
  await assert.rejects(methods["activity.list"].run(), /Session link is off/)
  await assert.rejects(methods["jobs.report"].run(), { code: "link_off" })
  assert.throws(() => methods["actions.list"].run(), { code: "link_off" })
  assert.throws(() => methods["activity.answer"].run({ id: "q", answer: "yes" }), /Session link is off/)
  saveSessionPolicy(where, config, {})
  assert.deepEqual((await methods["activity.list"].run()).computers, ["host-1"])
  assert.deepEqual((await methods["jobs.report"].run()).computers, ["host-1"])
  assert.deepEqual(methods["actions.list"].run().computers, ["host-1"])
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

/** A host whose starts wait for the test, and what happened to them in order. */
function slowHost(t) {
  const { where, env, config, lines, log } = setup(t)
  const events = []
  const starts = []
  const host = linkHost({ where, env, siteOrigin: "https://example.test", log, start: () => {
    events.push("start")
    const { promise, resolve, reject } = Promise.withResolvers()
    starts.push({ reject, finish: () => resolve({ close: async () => events.push("closed") }) })
    return promise
  } })
  return { where, config, lines, events, starts, host }
}

test("closing the host waits for a start in progress and then closes what it started", async (t) => {
  const { events, starts, host } = slowHost(t)
  const ticks = [host.tick(), host.tick()]
  const closing = host.close().then(() => events.push("done"))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ["start"])
  starts[0].finish()
  await Promise.all([...ticks, closing])
  assert.deepEqual(events, ["start", "closed", "done"])
  await host.tick()
  assert.equal(starts.length, 1)
})

test("closing the host also waits for a start that fails", async (t) => {
  const { lines, starts, host } = slowHost(t)
  host.tick()
  const closing = host.close()
  starts[0].reject(new Error("no port"))
  await closing
  assert.deepEqual(lines, ["Session link is off for now: no port"])
})

test("sharing switched off while the host starts closes it without another tick", async (t) => {
  const { where, config, events, starts, host } = slowHost(t)
  const tick = host.tick()
  saveSessionPolicy(where, config, { shareSessions: false })
  starts[0].finish()
  await tick
  assert.deepEqual(events, ["start", "closed"])
})

test("browser activity routes a question back through the paired send connection", async (t) => {
  const { where, env, lines, log } = setup(t)
  env.PATH = process.env.PATH
  env.EVERYPLACE_SERVER = SITE
  const logger = { info() {}, warn() {} }
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port: 0, tailscale: false })
  t.after(() => served.close())
  const phone = await pairDevice(env, "phone", "--send")
  const connection = phone.open()
  t.after(() => connection.close())
  const host = { id: phone.credential.sessionId, scopes: phone.credential.scopes }
  const request = async (id, method, params) => {
    assert.equal(id, host.id)
    return { result: await connection.request(method, params) }
  }
  const asking = ask("Continue?", { choice: ["Yes", "No"], timeout: "10" }, where, log)
  const [{ result }] = await readLink(request, [host], "activity.list")
  const row = result.sessions[0]
  assert.equal(result.computers[0], "host-1")
  assert.equal(row.question.text, "Continue?")
  assert.throws(() => answerActivity(request, { ...host, scopes: ["read"] }, row.id, "No"), /send permission/)
  await answerActivity(request, host, row.id, "Yes")
  assert.equal(await asking, 0)
  assert.deepEqual(lines, ["Yes"])
})

test("activity keeps the send pairing for duplicate rows and tolerates an unavailable host", async () => {
  const calls = []
  const request = async (id, method, params) => {
    if (id === "offline") throw new Error("offline")
    calls.push([id, method, params])
    return { result: { computers: ["machine"], sessions: [{ id: "question", question: {} }] } }
  }
  const hosts = [
    { id: "offline", scopes: ["read"] },
    { id: "writer", scopes: ["read", "send"] },
    { id: "reader", scopes: ["read"] },
  ]
  const results = await readLink(request, hosts, "activity.list")
  assert.match(results[0].error.message, /offline/)
  const answers = new Map(results.filter(r => r.result).map(r => [r.id, r.result]))
  const via = questionPairing(hosts, answers, "machine", "question")
  await answerActivity(request, via, "question", "Yes")
  answers.delete("writer")
  assert.equal(questionPairing(hosts, answers, "machine", "question"), undefined)
  assert.deepEqual(calls.at(-1), ["writer", "activity.answer", { id: "question", answer: "Yes" }])
})

test("activity publishes a healthy pairing while another request is pending", async () => {
  const slow = Promise.withResolvers()
  const seen = []
  const batch = readLink(async id => id === "slow" ? slow.promise : { result: {} },
    [{ id: "slow" }, { id: "fast" }], "activity.list", {}, entry => seen.push(entry.id))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ["fast"])
  slow.resolve({ result: {} })
  await batch
  assert.deepEqual(seen, ["fast", "slow"])
})

test("ask wakes immediately via fs.watch on answer, tolerates transient parse errors, expires cleanly, and closes its watcher", async (t) => {
  const { where, lines, log } = setup(t)
  const { "activity.list": list, "activity.answer": answer } = activityMethods({ where })
  const asking = ask("Deploy now?", { choice: ["Yes", "No"], timeout: "10" }, where, log)
  let row
  while (!row) {
    row = (await list.run()).sessions.find(session => session.status === "waiting")
    if (!row) await new Promise(resolve => setTimeout(resolve, 10))
  }
  // Write a briefly corrupted JSON file to ensure transient parse errors do not fail ask().
  const qFile = join(where.data, "link", "questions", `${row.id}.json`)
  writeFileSync(qFile, "{truncated")
  await new Promise(resolve => setTimeout(resolve, 15))
  // Restore valid open question then answer through activity.answer and measure wakeup latency.
  writeFileSync(qFile, JSON.stringify({ id: row.id, text: "Deploy now?", choices: ["Yes", "No"], startedAt: row.startedAt, expiresAt: row.question.expiresAt, status: "open" }))
  const t0 = performance.now()
  assert.deepEqual(answer.run({ id: row.id, answer: "Yes" }), { ok: true })
  assert.equal(await asking, 0)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 250, `expected fs.watch wakeup < 250ms, got ${elapsed.toFixed(1)}ms`)
  assert.deepEqual(lines, ["Yes"])

  // Verify the fs.watch handle is closed on completion so a child process exits naturally without hanging.
  const activityHref = new URL("../cli/src/link-activity.mjs", import.meta.url).href
  const script = `
    import { activityMethods, ask } from ${JSON.stringify(activityHref)}
    const where = ${JSON.stringify(where)}
    const { "activity.list": list, "activity.answer": answer } = activityMethods({ where })
    const out = []
    const pending = ask("Exit cleanly?", { choice: ["A", "B"], timeout: "10" }, where, line => out.push(line))
    setTimeout(async () => {
      const row = (await list.run()).sessions.find(s => s.status === "waiting")
      answer.run({ id: row.id, answer: "B" })
    }, 20)
    await pending
    process.stdout.write(out.join(""))
  `
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000 })
  assert.equal(stdout, "B")
})
})

// Serial: these tests mock globalThis.fetch.
test("a sync reply for a replaced pairing cannot change the account or run hooks", async (t) => {
  const { config, where, env, log } = setup(t, false)
  const pool = join(where.home, "pool")
  const hooks = t.mock.fn()
  t.mock.method(globalThis, "fetch", async () => {
    writeFileSync(where.config, JSON.stringify({ ...config, token: "new" }))
    return Response.json({ revision: 1, items: [], accountSelection: { codex: "work" }, hooks: true })
  })
  await assert.rejects(syncOnce({ config, where, env: { ...env, TELEPROXY_POOL_DIR: pool },
    since: -1, applied: -1, log, hooks }), { status: 401 })
  assert.equal(existsSync(join(pool, "selection.json")), false)
  assert.equal(hooks.mock.callCount(), 0)
  assert.equal(existsSync(join(where.data, "agent-files-sent")), false)
})

test("a late sync confirmation cannot replace the last session policy after unpairing", async (t) => {
  const { config, where, env, log } = setup(t, false)
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (JSON.parse(init.body).since === -1) return Response.json({ revision: 1, items: [], skillsOnly: true, shareSessions: false })
    rmSync(where.config)
    return Response.json({ revision: 1 })
  })
  await assert.rejects(syncOnce({ config, where, env, since: -1, applied: -1, log }), { status: 401 })
  writeFileSync(where.config, JSON.stringify(config))
  assert.equal(linkEnabled(where), false)
})

test("unpair keeps standalone activity off after an account opt-out", async (t) => {
  const { where, config, env, log } = setup(t)
  const list = activityMethods({ where: paths(env) })["activity.list"]
  saveSessionPolicy(where, config, { shareSessions: false })
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }))
  await main(["unpair"], { env, log })
  assert.equal(existsSync(where.config), false)
  await assert.rejects(list.run(), { code: "link_off" })
})

test("a default-on sync preserves a legacy opt-out until explicit link on", async (t) => {
  const { where, config, env, log } = setup(t)
  const marker = join(where.data, "link", "off")
  writeFileSync(marker, "")
  saveSessionPolicy(where, config, {})
  const list = activityMethods({ where: paths(env) })["activity.list"]
  await assert.rejects(list.run(), { code: "link_off" })
  t.mock.method(globalThis, "fetch", async () => Response.json({ enabled: true }))
  await main(["link", "on"], { env, log })
  assert.equal(existsSync(marker), false)
  assert.deepEqual((await list.run()).computers, ["host-1"])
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
  rmSync(where.config)
  await assert.rejects(main(["link", "off"], { env, log }), /isn't paired/)
  assert.equal(shared, true)
})
