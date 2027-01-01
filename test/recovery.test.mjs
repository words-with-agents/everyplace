import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { listActions } from "../cli/src/actions.mjs"
import { superviseOnce, ward } from "../cli/src/recovery.mjs"
import { memoryState } from "../cli/src/recovery-signals.mjs"
import { classify, DEAD, latestRuns, sendMessage } from "../cli/src/recovery-t3.mjs"
import { FAILURES, createT3 } from "./fixtures/recovery-t3.mjs"

const MIN = 60_000
const T0 = Date.parse("2026-12-15T22:00:00Z")

/** Whether anything has been recorded yet: the log creates its table with the first action. */
function logged(data) {
  const db = new DatabaseSync(join(data, "actions.db"), { readOnly: true })
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'actions'").get()
  } finally {
    db.close()
  }
}

/** A fake T3, a data directory for the action log, and a clock the test moves by hand. */
function ward_(t, overrides = {}, { subprocess = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-recovery-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const t3 = createT3(root)
  const data = join(root, "data")
  t3.ledger(data)

  let currentClock = 0
  let currentBehavior = {}
  let currentSettings = {}
  const inProcCalls = []
  const origClock = t3.clock
  const origBehave = t3.behave
  const origSettings = t3.settings
  t3.clock = (ms) => {
    currentClock = ms
    if (subprocess) origClock(ms)
  }
  t3.behave = (behavior) => {
    currentBehavior = behavior
    if (subprocess) origBehave(behavior)
  }
  t3.settings = (settings) => {
    currentSettings = settings
    if (subprocess) origSettings(settings)
  }

  const latestRun = thread => t3.db.prepare("SELECT run_id, ordinal, status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1").get(thread)
  const inProcess = subprocess ? {} : {
    show: (thread) => {
      const run = latestRun(thread)
      if (!run) return undefined
      const row = t3.db.prepare("SELECT archived_at AS archivedAt, json_extract(payload_json, '$.lineage.parentThreadId') AS parent FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(thread)
      return {
        threadId: thread,
        latestRunId: run.run_id,
        status: run.status,
        activeRunId: ["running", "starting", "queued"].includes(run.status) ? run.run_id : null,
        pendingRequestCount: currentSettings.pending?.includes(thread) ? 1 : 0,
        parentThreadId: row.parent,
        archived: !!row.archivedAt,
        settled: !!currentSettings.settled?.includes(thread),
        snoozedUntil: null,
        snoozed: false,
      }
    },
    sendTo: (thread, text) => {
      const ledger = new DatabaseSync(join(data, "actions.db"), { readOnly: true })
      let logged
      try {
        logged = ledger.prepare("SELECT COUNT(*) AS n FROM actions WHERE subject = ? AND kind = 'revive' AND outcome = 'pending'").get(thread).n
      } finally {
        ledger.close()
      }
      inProcCalls.push({ verb: "send", thread, at: currentClock, text, pendingRowBeforeSend: logged })
      const how = currentBehavior.threads?.[thread] ?? currentBehavior.default ?? "complete"
      const run = latestRun(thread)
      const ordinal = run.ordinal + 1
      const id = `run:${thread}:${ordinal}`
      const iso = ms => new Date(ms).toISOString()
      const status = { complete: "completed", outage: "failed", memory: "failed", restart: "interrupted", hold: "running" }[how]
      const done = how === "hold" ? null : iso(currentClock + 30_000)
      t3.db.prepare("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id) VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, 'codex')")
        .run(id, thread, ordinal, status, iso(currentClock), done, JSON.stringify({ startedAt: iso(currentClock), modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" } }))
      const failure = {
        outage: { class: "provider_error", code: "httpConnectionFailed", message: "unexpected status 503 Service Unavailable: No available subscription" },
        memory: { class: "transport_error", code: "oom_kill", message: "Killed: out of memory." },
      }[how]
      if (failure) {
        t3.db.prepare("INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, 1, 'error', 'failed', ?, ?)")
          .run(`item:${id}`, thread, id, iso(currentClock + 30_000), JSON.stringify({ failure }))
      }
      t3.db.prepare("UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = ?").run(iso(currentClock + 30_000), thread)
      return { ok: true }
    },
  }

  const options = { memory: () => ({ low: true, why: "test" }), capacity: async () => undefined, ...inProcess, ...overrides }
  return {
    t3, data, root,
    tick: (now, extra = {}) => {
      t3.clock(now)
      return superviseOnce({ dir: data, t3dir: t3.t3dir, now, send: false, t3: t3.bin, ...options, ...extra })
    },
    row: (thread) => {
      const db = new DatabaseSync(join(data, "actions.db"), { readOnly: true })
      try {
        return db.prepare("SELECT * FROM recovery_threads WHERE thread = ?").get(thread)
      } finally {
        db.close()
      }
    },
    actions: (filter = {}) => (logged(data) ? listActions(data, { limit: 500, ...filter }).reverse() : []),
    sends: () => (subprocess ? t3.calls().filter(call => call.verb === "send") : [...inProcCalls]),
  }
}

describe("recovery supervisor", { concurrency: 6 }, () => {

test("classifies a death from T3's structured failure, never from its text", () => {
  const cause = (status, failure, stopped = false) => classify({ status, failure, stopped })
  assert.equal(cause("failed", FAILURES.outage), "provider_outage")
  assert.equal(cause("failed", { class: "provider_error", code: "api_error_503" }), "provider_outage")
  assert.equal(cause("failed", { class: "provider_error", code: null }), "provider_outage")
  assert.equal(cause("failed", FAILURES.other), "other")
  assert.equal(cause("failed", FAILURES.quota), "quota")
  assert.equal(cause("failed", FAILURES.memory), "memory")
  assert.equal(cause("failed", { class: "transport_error", code: "oom_kill" }), "memory")
  assert.equal(cause("failed", FAILURES.transient), "transient")
  assert.equal(cause("interrupted", null), "restart")
  assert.equal(cause("interrupted", null, true), "stopped")
  assert.equal(cause("failed", null), "other")
  // The words do not decide: a 503 in the text of an unclassified failure changes nothing.
  assert.equal(cause("failed", { class: "validation_error", code: "x", message: "503 Service Unavailable" }), "other")
})

test("log-only: decides and records a first revival, and sends nothing", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.memory)
  // A memory kill waits in intensive care until pressure has been low for ten minutes.
  for (let minute = 1; minute <= 10; minute++) {
    await w.tick(T0 + minute * MIN)
    assert.equal(w.row("a").state, "icu", `minute ${minute}`)
  }
  await w.tick(T0 + 12 * MIN)
  assert.equal(w.row("a").state, "observation")
  assert.equal(w.row("a").attempts, 1)
  assert.deepEqual(w.sends(), [])
  const revive = w.actions({ kind: "revive" })
  assert.equal(revive.length, 1)
  assert.deepEqual([revive[0].actor, revive[0].subjectKind, revive[0].subject, revive[0].cause, revive[0].outcome], ["recovery", "thread", "a", "memory", "skipped"])
  assert.equal(revive[0].detail.mode, "log-only")
  assert.match(revive[0].detail.message, /^\[Everyplace recovery 1\/3\] .*usage|^\[Everyplace recovery 1\/3\] .*killed/)
  // Another pass makes no second decision about the same death.
  await w.tick(T0 + 30 * MIN)
  assert.equal(w.actions({ kind: "revive" }).length, 1)
})

test("a restart death is revived after a short wait, once, with the attempt on the log before the send", async (t) => {
  const w = ward_(t, {}, { subprocess: true })
  w.t3.dead("a", T0, null)
  w.t3.behave({ default: "hold" })
  await w.tick(T0 + 30_000, { send: true })
  assert.equal(w.row("a").state, "observation")
  assert.deepEqual(w.sends(), [], "waits 90 seconds first")
  await w.tick(T0 + 2 * MIN, { send: true })
  const [call] = w.sends()
  assert.equal(call.thread, "a")
  assert.equal(call.pendingRowBeforeSend, 1, "the pending row was written before the message went out")
  assert.match(call.text, /^\[Everyplace recovery 1\/3\] Your last run stopped because T3 restarted\./)
  assert.match(call.text, /check what already ran/)
  assert.equal(w.actions({ kind: "revive" })[0].outcome, "ok")
  // The new run is still going: later passes send nothing.
  await w.tick(T0 + 3 * MIN, { send: true })
  await w.tick(T0 + 20 * MIN, { send: true })
  assert.equal(w.sends().length, 1)
})

test("a send that timed out counts as sent and is never repeated", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, null)
  let calls = 0
  const sendTo = () => (calls++, { ok: false, timedOut: true })
  await w.tick(T0 + 2 * MIN, { send: true, sendTo })
  await w.tick(T0 + 3 * MIN, { send: true, sendTo })
  await w.tick(T0 + 60 * MIN, { send: true, sendTo })
  assert.equal(calls, 1)
  const [revive] = w.actions({ kind: "revive" })
  assert.equal(revive.outcome, "failed")
  assert.equal(revive.detail.timedOut, true)
  assert.equal(w.row("a").attempts, 1)
})

test("a refused send is released and tried again later, at most three times", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, null)
  let calls = 0
  const sendTo = () => (calls++, { ok: false, timedOut: false, error: "t3 is down" })
  for (let minute = 2; minute < 40; minute++) await w.tick(T0 + minute * MIN, { send: true, sendTo })
  assert.equal(calls, 3)
  assert.equal(w.actions({ kind: "revive" }).every(a => a.outcome === "failed"), true)
})

test("leaves alone what is not its own to revive", async (t) => {
  const w = ward_(t)
  w.t3.dead("stopped", T0, null, { stop: true })
  w.t3.dead("child", T0, FAILURES.transient, { parent: "boss" })
  w.t3.dead("archived", T0, FAILURES.transient, { archived: true })
  w.t3.dead("excluded", T0, FAILURES.transient)
  w.t3.dead("other", T0, FAILURES.other)
  w.t3.dead("settled", T0, FAILURES.transient)
  w.t3.dead("pending", T0, FAILURES.transient)
  w.t3.dead("manual-snooze", T0, FAILURES.transient, { snoozedUntil: "2026-12-30T00:00:00.000Z" })
  w.t3.settings({ settled: ["settled"], pending: ["pending"] })
  await w.tick(T0 + 10 * MIN, { send: true, exclude: ["excluded"] })
  const reasons = Object.fromEntries(["stopped", "child", "archived", "excluded", "other", "settled", "pending", "manual-snooze"].map(id => [id, [w.row(id).state, w.row(id).reason]]))
  assert.deepEqual(reasons, {
    stopped: ["ignored", "stopped by hand"],
    child: ["ignored", "a delegate: its parent decides"],
    archived: ["ignored", "archived"],
    excluded: ["ignored", "excluded"],
    other: ["ignored", "other: PERMISSION_DENIED"],
    settled: ["ignored", "settled or archived"],
    pending: ["ignored", "waiting for an answer from you"],
    "manual-snooze": ["ignored", "snoozed by hand"],
  })
  assert.deepEqual(w.sends(), [])
  assert.deepEqual(w.actions(), [], "nothing was done to them, so nothing is logged")
})

test("an untracked pass reads only dead runs, and tracking a thread brings every status back", async (t) => {
  const w = ward_(t)
  const statuses = ["queued", "preparing", "starting", "running", "waiting", "completed", "rolled_back", "failed", "interrupted", "cancelled"]
  for (const status of statuses) {
    for (const [suffix, options] of [["", {}], ["-stopped", { stop: true }], ["-unstarted", { started: false }], ["-failure", { failure: FAILURES.transient }]])
      w.t3.thread(status + suffix).run(status + suffix, 1, "failed", T0 - MIN).run(status + suffix, 2, status, T0, options)
  }
  w.t3.thread("old").run("old", 1, "completed", T0 - 30 * 24 * 60 * MIN)
  const since = new Date(T0 - 60 * MIN).toISOString()
  const tracked = latestRuns(w.t3.t3dir, since, ["old"])
  assert.equal(tracked.length, statuses.length * 4 + 1)
  const untracked = latestRuns(w.t3.t3dir, since)
  assert.deepEqual(untracked, tracked.filter(run => DEAD.includes(run.status)))
  assert.deepEqual(untracked.filter(run => run.dead), tracked.filter(run => run.dead))
  assert.deepEqual([...new Set(untracked.map(run => run.status))].sort(), [...DEAD].sort())
})

test("a thread that finishes after a revival is discharged", async (t) => {
  const w = ward_(t, {}, { subprocess: true })
  w.t3.dead("a", T0, FAILURES.transient)
  w.t3.behave({ default: "complete" })
  await w.tick(T0 + 2 * MIN, { send: true })
  assert.equal(w.sends().length, 1)
  await w.tick(T0 + 4 * MIN, { send: true })
  assert.equal(w.row("a").state, "discharged")
  const [discharge] = w.actions({ kind: "discharge" })
  assert.deepEqual([discharge.outcome, discharge.detail.from, discharge.detail.to], ["ok", "observation", "discharged"])
  assert.deepEqual(ward(w.data, T0 + 5 * MIN).threads, [])
})

test("a second death waits longer, a third goes to intensive care, and leaving it is one attempt", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.transient)
  w.t3.behave({ default: "restart" })
  let now = T0
  const step = async (minutes) => { now += minutes * MIN; await w.tick(now, { send: true }) }
  await step(2) // first revival: sent, dies at +30 s
  assert.equal(w.sends().length, 1)
  await step(1) // second death seen: waits 5 minutes
  assert.deepEqual([w.row("a").state, w.row("a").deaths], ["observation", 2])
  await step(3)
  assert.equal(w.sends().length, 1, "still waiting")
  await step(3)
  assert.equal(w.sends().length, 2)
  await step(1) // third death
  assert.deepEqual([w.row("a").state, w.row("a").deaths], ["icu", 3])
  const [park] = w.actions({ kind: "park" })
  assert.deepEqual([park.outcome, park.detail.from, park.detail.to], ["ok", "observation", "icu"])
  await step(20)
  assert.equal(w.sends().length, 2, "nothing is sent to a thread in intensive care")
  await step(15) // its rest is over: one attempt
  assert.equal(w.sends().length, 3)
  assert.match(w.sends()[2].text, /^\[Everyplace recovery 3\/3\]/)
  // It dies again after leaving intensive care: review, one attempt a day.
  await step(1)
  assert.equal(w.row("a").state, "review")
  assert.equal(w.row("a").next_at - w.row("a").died_at, 24 * 60 * MIN)
  for (let day = 1; day <= 3; day++) {
    now = w.row("a").next_at
    await w.tick(now, { send: true })
    assert.equal(w.sends().length, 3 + day)
    await w.tick(now + 2 * MIN, { send: true })
  }
  assert.deepEqual([w.row("a").state, JSON.parse(w.row("a").wake).kind], ["review", "none"])
  assert.equal(w.actions({ kind: "give_up" }).length, 1)
  await w.tick(now + 10 * 24 * 60 * MIN, { send: true })
  assert.equal(w.sends().length, 6, "listed and left")
  assert.match(ward(w.data, now).threads[0].next, /left for you/)
})

test("a quota death T3 has armed is left to T3, however long it takes", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.quotaReset(T0 + 3 * 60 * MIN))
  for (let minute = 1; minute <= 240; minute += 5) await w.tick(T0 + minute * MIN, { send: true })
  assert.deepEqual([w.row("a").state, JSON.parse(w.row("a").wake).kind], ["icu", "t3"])
  assert.deepEqual(w.sends(), [])
  assert.match(ward(w.data, T0 + MIN).threads[0].next, /^T3 resumes it at /)
})

test("a manual stop or T3 claiming the same run while it waits cancels a pending retry", async t => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.transient)
  w.t3.dead("b", T0, FAILURES.quota)
  await w.tick(T0 + MIN, { send: true })
  w.t3.db.exec(`
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('stop', 'a', 'run:a:1', NULL, NULL, NULL, NULL, 2, 'run_interrupt_request', 'completed', '2026', '{}', 0);
    UPDATE orchestration_v2_projection_threads SET payload_json = '{"limitRecovery":{"runId":"run:b:1","autoResume":false}}' WHERE thread_id = 'b';`)
  await w.tick(T0 + 2 * MIN, { send: true, capacity: async () => ({ available: true }) })
  assert.equal(w.row("a").state, "ignored")
  assert.equal(JSON.parse(w.row("b").wake).kind, "t3")
  assert.deepEqual(w.sends(), [])
})

function quotaRace(t, custom) {
  const w = ward_(t, { capacity: async () => ({ available: true }) })
  const now = Date.now()
  w.t3.dead("quota", now - MIN, { class: "usage_limit", code: "usageLimitExceeded" })
  w.t3.db.exec(`
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, provider_thread_id, payload_json);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('quota', 'p', '{"nativeThreadRef":{"nativeId":"session"}}');
    UPDATE orchestration_v2_projection_runs SET provider_thread_id = 'p';
    UPDATE orchestration_v2_projection_turn_items SET provider_thread_id = 'p';
    UPDATE orchestration_v2_projection_threads SET active_provider_thread_id = 'p', payload_json = json_set(payload_json,
      '$.modelSelection', json('{"instanceId":"codex","model":"gpt-6.3-astra"}'));`)
  if (!custom) symlinkSync(w.t3.t3dir, join(w.root, ".t3"))
  const bin = mkdtempSync(join(w.root, "bin-"))
  const env = { HOME: w.root, T3CODE_HOME: custom ? w.t3.t3dir : "", PATH: bin + ":/usr/bin:/bin" }
  const view = { thread: { threadId: "quota", latestRunId: "run:quota:1", providerInstanceId: "codex",
    status: "failed", model: "gpt-6.3-astra", pendingRequestCount: 0, parentThreadId: null, archived: false,
    settled: false, activeRunId: null, snoozedUntil: null, snoozed: false } }
  writeFileSync(join(bin, "teleproxy-pilot"), '#!/bin/sh\necho \'{"ready":true}\'\n', { mode: 0o700 })
  writeFileSync(join(bin, "t3"), `#!/bin/sh
if [ "$2" = show ]; then echo '${JSON.stringify(view)}'; else exit 1; fi
`, { mode: 0o700 })
  const script = fileURLToPath(new URL("../packages/teleproxy/src/t3-recovery.ts", import.meta.url))
  const pool = () => JSON.parse(execFileSync(process.execPath, [script], { env, encoding: "utf8", timeout: 60_000 }))
  return { w, now, pool, bin }
}

test("Teleproxy cannot send while a supervisor dispatch is in flight in the default home", async t => {
  const { w, now, pool, bin } = quotaRace(t, false)
  let calls = 0
  const sendTo = () => {
    calls++
    assert.equal(pool().attempts, 0)
    return sendMessage({ t3: join(bin, "t3"), dir: w.t3.t3dir, thread: "quota", text: "resume" })
  }
  await w.tick(now, { send: true, sendTo })
  await w.tick(now + MIN, { send: true, sendTo })
  assert.equal(calls, 1)
  assert.equal(w.actions({ kind: "revive" })[0].detail.uncertain, true)
  assert.equal(pool().attempts, 0)
})

test("a lost Teleproxy response in a custom T3 home leaves no supervisor retry", async t => {
  const { w, now, pool } = quotaRace(t, true)
  assert.deepEqual(pool(), { attempts: 1, sent: 0 })
  await w.tick(now, { send: true, sendTo: () => assert.fail("duplicate send") })
  assert.equal(w.actions({ kind: "revive" })[0].outcome, "skipped")
})

test("a definite supervisor refusal releases the run for a real pool retry", async t => {
  const { w, now, pool } = quotaRace(t, true)
  const sendTo = () => sendMessage({ t3: join(w.root, "missing"), dir: w.t3.t3dir, thread: "quota", text: "resume" })
  await w.tick(now, { send: true, sendTo })
  assert.equal(pool().attempts, 1)
  assert.equal(pool().attempts, 0)
})

test("a quota death without a reset leaves when Teleproxy has an account with capacity, one thread a tick", async (t) => {
  let capacity = { available: false }
  const w = ward_(t, { capacity: async () => capacity })
  for (const id of ["a", "b", "c"]) w.t3.dead(id, T0 - MIN, FAILURES.quota)
  w.t3.behave({ default: "hold" })
  await w.tick(T0, { send: true })
  await w.tick(T0 + MIN, { send: true })
  assert.deepEqual(["a", "b", "c"].map(id => w.row(id).state), ["icu", "icu", "icu"])
  assert.deepEqual(w.sends(), [])
  capacity = { available: true }
  await w.tick(T0 + 2 * MIN, { send: true })
  assert.deepEqual(w.sends().map(call => call.thread), ["a"])
  assert.match(w.sends()[0].text, /usage limit/)
  await w.tick(T0 + 3 * MIN, { send: true })
  assert.deepEqual(w.sends().map(call => call.thread), ["a", "b"])
})

test("a successful pool report without a reset clears the cached quota deadline", async (t) => {
  let capacity = { available: false, resetAt: T0 + 30 * MIN }
  const w = ward_(t, { capacity: async () => capacity })
  w.t3.dead("a", T0, FAILURES.quota)
  w.t3.behave({ default: "hold" })
  await w.tick(T0 + 10 * MIN, { send: true })
  capacity = { available: false }
  await w.tick(T0 + 20 * MIN, { send: true })
  capacity = undefined
  await w.tick(T0 + 31 * MIN, { send: true })
  assert.deepEqual(w.sends(), [])
})

test("a quota death leaves when the reset Teleproxy knows has passed", async (t) => {
  const w = ward_(t, { capacity: async () => ({ available: false, resetAt: T0 + 30 * MIN }) })
  w.t3.dead("a", T0, FAILURES.quota)
  w.t3.behave({ default: "hold" })
  await w.tick(T0 + 10 * MIN, { send: true })
  assert.deepEqual(w.sends(), [])
  await w.tick(T0 + 31 * MIN, { send: true })
  assert.equal(w.sends().length, 1)
})

test("memory deaths leave intensive care one at a time, while pressure stays low", async (t) => {
  let low = true
  const w = ward_(t, { memory: () => ({ low, why: "test" }) })
  for (const id of ["a", "b", "c"]) w.t3.dead(id, T0, FAILURES.memory)
  w.t3.behave({ default: "hold" })
  const out = []
  for (let minute = 1; minute <= 30; minute++) {
    if (minute === 5) low = false // pressure spikes: the ten minutes start over
    if (minute === 6) low = true
    await w.tick(T0 + minute * MIN, { send: true })
    out.push(w.sends().length)
  }
  assert.equal(out[14], 0, "ten minutes after the spike have not passed")
  assert.equal(out[15], 1, "one thread leaves")
  assert.equal(out[16], 1)
  assert.equal(out[17], 2, "the next two minutes later")
  assert.equal(out[18], 2)
  assert.equal(out[19], 3, "and the last two minutes after that")
  assert.match(w.sends()[0].text, /killed|memory/)
})

test("the breaker opens on two provider errors, parks every thread of that provider, and leaves one probe at a time", async (t) => {
  const w = ward_(t)
  for (let i = 0; i < 6; i++) w.t3.dead(`codex-${i}`, T0 + i * 20_000, FAILURES.outage)
  w.t3.dead("claude-0", T0, FAILURES.outage, { provider: "claudeAgent" })
  w.t3.behave({ default: "outage" })
  await w.tick(T0 + 2 * MIN, { send: true })
  for (let i = 0; i < 6; i++) assert.deepEqual([w.row(`codex-${i}`).state, JSON.parse(w.row(`codex-${i}`).wake).kind, w.row(`codex-${i}`).attempts], ["icu", "breaker", 0])
  assert.equal(w.row("claude-0").state, "observation", "one death does not make an outage")
  assert.equal(w.actions({ kind: "park" }).filter(a => a.detail.to === "icu").length, 6)
  for (let minute = 3; minute <= 120; minute++) await w.tick(T0 + minute * MIN, { send: true })
  const codex = w.sends().filter(call => call.thread.startsWith("codex"))
  assert.ok(codex.length >= 4 && codex.length <= 7, `${codex.length} probes`)
  const gaps = codex.slice(1).map((call, i) => call.at - codex[i].at)
  assert.deepEqual([...gaps].sort((a, b) => a - b), gaps, "the waits grow")
  assert.ok(gaps.at(-1) >= 24 * MIN)
  for (let i = 0; i < 6; i++) assert.equal(w.row(`codex-${i}`).attempts, 0, "probes spend no attempts")
  assert.equal(w.row(`codex-0`).state, "icu")
})

test("replays the 15 December outage: a handful of probes, nothing abandoned, everything back", async (t) => {
  const w = ward_(t)
  const outageEnds = T0 + 50 * MIN
  for (let i = 0; i < 30; i++) {
    const id = `codex-${i}`
    const at = T0 + i * 15_000
    // A third of the threads had already died of the same outage an hour earlier.
    if (i % 3 === 0) w.t3.thread(id, { at: at - 60 * MIN }).run(id, 1, "failed", at - 60 * MIN, { failure: FAILURES.outage }).run(id, 2, "completed", at - 40 * MIN)
    else w.t3.thread(id, { at })
    w.t3.run(id, i % 3 === 0 ? 3 : 1, "failed", at, { failure: FAILURES.outage })
  }
  const sentWhileDown = []
  let now = T0
  for (; now <= T0 + 4 * 60 * MIN; now += MIN) {
    w.t3.behave({ default: now < outageEnds ? "outage" : "complete" })
    const before = w.sends().length
    await w.tick(now, { send: true })
    if (now < outageEnds) sentWhileDown.push(...w.sends().slice(before))
  }
  assert.ok(sentWhileDown.length >= 2 && sentWhileDown.length <= 6, `${sentWhileDown.length} probe attempts during the outage`)
  assert.equal(w.actions({ kind: "give_up" }).length, 0)
  const states = new Set(Array.from({ length: 30 }, (_, i) => w.row(`codex-${i}`).state))
  assert.deepEqual([...states], ["discharged"])
  assert.equal(new Set(w.sends().map(call => call.thread)).size, 30, "every thread got its message")
  assert.ok(w.sends().length <= 36, `${w.sends().length} messages in all`)
  assert.deepEqual(ward(w.data, now).threads, [])
})

test("memory is low only with 3 GB of headroom on the slice, or 2 GB free without one", (t) => {
  const slice = mkdtempSync(join(tmpdir(), "everyplace-slice-"))
  t.after(() => rmSync(slice, { recursive: true, force: true }))
  const GB = 2 ** 30
  const use = (current, full = 0) => {
    writeFileSync(join(slice, "memory.pressure"), `some avg10=9.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=${full} avg60=0.00 avg300=0.00 total=1\n`)
    writeFileSync(join(slice, "memory.current"), `${current * GB}\n`)
    writeFileSync(join(slice, "memory.high"), `${20 * GB}\n`)
    return memoryState({ slice })
  }
  assert.equal(use(16).low, true)
  assert.deepEqual(use(18), { low: false, why: "agents use 18 of 20 GB" })
  assert.equal(use(16, 12).low, false)
  assert.equal(memoryState({ free: 1.5 * GB, total: 8 * GB }).low, false)
  assert.equal(memoryState({ free: 3 * GB, total: 8 * GB }).low, true)
})

test("memory samples five minutes apart, as while the server is unreachable, still add up", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.memory)
  w.t3.behave({ default: "hold" })
  for (let i = 1; i <= 4; i++) await w.tick(T0 + i * (5 * MIN + 5_000), { send: true })
  assert.equal(w.sends().length, 1)
})

test("threads resumed by someone else or deleted hold no turn and no probe", async (t) => {
  const w = ward_(t)
  for (const [i, id] of ["deleted", "resumed", "waiting"].entries()) w.t3.dead(id, T0 + i * 1000, FAILURES.outage)
  for (const id of ["resumed-1", "resumed-2", "dead"]) w.t3.dead(id, T0, null)
  w.t3.behave({ default: "hold" })
  await w.tick(T0 + 30_000, { send: true })
  for (const id of ["resumed", "resumed-1", "resumed-2"]) w.t3.run(id, 2, "running", T0 + MIN)
  w.t3.db.prepare("UPDATE orchestration_v2_projection_threads SET deleted_at = 'now' WHERE thread_id = 'deleted'").run()
  for (let minute = 1; minute <= 6; minute++) await w.tick(T0 + minute * MIN, { send: true })
  assert.deepEqual(w.sends().map(call => call.thread), ["dead", "waiting"])
  assert.deepEqual([w.row("deleted").state, w.row("deleted").reason], ["ignored", "deleted"])
})

test("excluding a thread takes it out of the ward", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, null)
  await w.tick(T0 + MIN, { send: true })
  assert.equal(w.row("a").state, "observation")
  await w.tick(T0 + 5 * MIN, { send: true, exclude: ["a"] })
  assert.deepEqual([w.row("a").state, w.row("a").reason], ["ignored", "excluded"])
  assert.deepEqual(w.sends(), [])
})

test("an old death in a thread that was only touched is not revived, and an expired snooze holds nothing back", async (t) => {
  const w = ward_(t)
  w.t3.dead("old", T0 - 5 * 24 * 60 * MIN, null)
  w.t3.db.prepare("UPDATE orchestration_v2_projection_threads SET updated_at = ? WHERE thread_id = 'old'").run(new Date(T0).toISOString())
  w.t3.dead("woken", T0, null, { snoozedUntil: new Date(T0 - 60 * MIN).toISOString() })
  await w.tick(T0 + 2 * MIN, { send: true })
  assert.deepEqual(w.sends().map(call => call.thread), ["woken"])
  assert.equal(w.row("old"), undefined)
})

test("a pass cut short loses no death and repeats no message", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, null)
  w.t3.dead("b", T0 + 1000, null)
  // Stops after the first death was read and before either was routed.
  const show = (id) => {
    if (id === "b") throw new Error("stopped")
    return { threadId: id, latestRunId: `run:${id}:1`, status: "interrupted", activeRunId: null,
      pendingRequestCount: 0, parentThreadId: null, archived: false, settled: false, snoozedUntil: null, snoozed: false }
  }
  await assert.rejects(w.tick(T0 + MIN, { send: true, show }), /stopped/)
  await w.tick(T0 + MIN, { send: true })
  assert.deepEqual([w.row("a").state, w.row("b").state], ["observation", "observation"])
  // Stops between the claim and the result of the send.
  let calls = 0
  const sendTo = () => { calls++; throw new Error("stopped") }
  await assert.rejects(w.tick(T0 + 2 * MIN, { send: true, sendTo }), /stopped/)
  await w.tick(T0 + 3 * MIN, { send: true, sendTo: () => (calls++, { ok: true }) })
  await w.tick(T0 + 4 * MIN, { send: true, sendTo: () => (calls++, { ok: true }) })
  assert.equal(calls, 2, "one message each")
  assert.deepEqual([w.row("a").attempts, w.row("b").attempts], [1, 1])
})

test("a thread that waits in the ward for more than a week is not counted as dying again", async (t) => {
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.quotaReset(T0 + 9 * 24 * 60 * MIN))
  for (let day = 0; day <= 8; day++) {
    await w.tick(T0 + day * 24 * 60 * MIN + MIN)
    await w.tick(T0 + day * 24 * 60 * MIN + 2 * MIN)
  }
  assert.deepEqual([w.row("a").state, w.row("a").deaths], ["icu", 1])
})

test("the ward prints its threads, and sending is a setting that starts off", async (t) => {
  const { recovery, readSettings, watcher } = await import("../cli/src/recovery.mjs")
  const w = ward_(t)
  w.t3.dead("a", T0, FAILURES.quotaReset(T0 + 60 * MIN), { title: "Fix the thing" })
  w.t3.dead("b", T0, FAILURES.memory, { title: "Build the other" })
  await w.tick(T0 + MIN)
  const lines = []
  const where = { data: w.data }
  assert.equal(recovery(["ward"], where, { log: line => lines.push(line) }), 0)
  assert.match(lines[0], /log-only mode/)
  assert.ok(lines.some(line => /intensive care\s+quota\s+Fix the thing\s+-> T3 resumes it at/.test(line)))
  assert.ok(lines.some(line => /intensive care\s+memory\s+Build the other\s+-> memory pressure low for 10 minutes/.test(line)))
  const json = []
  recovery(["ward", "--json"], where, { log: line => json.push(line) })
  assert.deepEqual(JSON.parse(json[0]).threads.map(row => row.thread).sort(), ["a", "b"])

  assert.equal(readSettings(w.data).send, false)
  recovery(["send", "on"], where, { log: line => lines.push(line) })
  assert.equal(readSettings(w.data).send, true)
  assert.match(lines.at(-1), /sends messages/)
  recovery(["send", "off"], where, { log: line => lines.push(line) })
  assert.equal(readSettings(w.data).send, false)
  assert.throws(() => recovery(["send", "maybe"], where), /Use everyplace recovery send/)
  assert.throws(() => recovery(["fix"], where), /Use everyplace recovery ward/)

  // Without a T3 data directory there is nothing to supervise.
  assert.equal(watcher({ where: { data: w.data, home: join(w.root, "nobody") }, env: {}, log() {} }), undefined)
})

test("recovery indexes existing actions databases, memoizes capacity per provider and skips idle memory writes", async (t) => {
  // Upgrade an existing actions.db that has the 5 recovery tables without the new indexes.
  const w = ward_(t)
  mkdirSync(w.data, { recursive: true })
  const legacy = new DatabaseSync(join(w.data, "actions.db"))
  legacy.exec(`
    CREATE TABLE recovery_threads (thread TEXT PRIMARY KEY, title TEXT, provider TEXT, model TEXT, state TEXT NOT NULL, cause TEXT, reason TEXT, run TEXT, died_at INTEGER, deaths INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, review_attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0, after_icu INTEGER NOT NULL DEFAULT 0, tried INTEGER NOT NULL DEFAULT 0, wake TEXT, next_at INTEGER, entered_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE recovery_deaths (run TEXT PRIMARY KEY, thread TEXT NOT NULL, provider TEXT, cause TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE recovery_breakers (provider TEXT PRIMARY KEY, state TEXT NOT NULL, opened_at INTEGER NOT NULL, probe_thread TEXT, probes INTEGER NOT NULL DEFAULT 0, next_probe_at INTEGER NOT NULL);
    CREATE TABLE recovery_claims (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE recovery_kv (key TEXT PRIMARY KEY, value TEXT);
  `)
  legacy.close()

  let memCalls = 0
  await w.tick(T0, { memory: () => (memCalls++, { low: true, why: "test" }) })
  assert.equal(memCalls, 0, "idle tick skips sampling memory when no thread is waiting on memory")

  const db = new DatabaseSync(join(w.data, "actions.db"), { readOnly: true })
  t.after(() => db.close())
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'recovery_threads_ward_idx'").get())
  const breakerPlan = db.prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM recovery_deaths WHERE provider = ? AND cause = 'provider_outage' AND at BETWEEN ? AND ?").all("codex", T0 - 5 * MIN, T0).map(r => r.detail)
  assert.ok(breakerPlan.some(d => d.includes("recovery_deaths_provider_cause_at_idx")), breakerPlan.join(" | "))

  // A subsequent idle tick writes nothing to actions.db.
  const versionBefore = db.prepare("PRAGMA data_version").get().data_version
  await w.tick(T0 + MIN, { memory: () => (memCalls++, { low: true, why: "test" }) })
  assert.equal(memCalls, 0)
  assert.equal(db.prepare("PRAGMA data_version").get().data_version, versionBefore)

  // Memoize capacity() once per provider per tick across many ICU quota threads, including when Teleproxy is down.
  for (let i = 0; i < 5; i++) w.t3.dead(`codex-q-${i}`, T0 + MIN, FAILURES.quota, { provider: "codex" })
  for (let i = 0; i < 3; i++) w.t3.dead(`claude-q-${i}`, T0 + MIN, FAILURES.quota, { provider: "claudeAgent" })
  const calls = []
  await w.tick(T0 + 2 * MIN, { capacity: async provider => (calls.push(provider), { available: false }) })
  assert.deepEqual(calls.sort(), ["claudeAgent", "codex"])
  calls.length = 0
  await w.tick(T0 + 3 * MIN, { capacity: async provider => (calls.push(provider), undefined) })
  assert.deepEqual(calls.sort(), ["claudeAgent", "codex"])
})
})

test("ward queries read only the active rows, in the same order, on empty and analyzed tables", async (t) => {
  const w = ward_(t)
  // An actions.db from before the ward index: the next open adds it.
  await w.tick(T0)
  const file = join(w.data, "actions.db")
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec("DROP INDEX recovery_threads_ward_idx")

  const queries = new Set()
  const prepare = DatabaseSync.prototype.prepare
  const spy = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (/^SELECT \* FROM recovery_threads .*WHERE state IN/.test(sql)) queries.add(sql)
    return prepare.call(this, sql)
  })
  await w.tick(T0 + MIN)
  ward(w.data)
  spy.mock.restore()
  const [inWard, wardList] = queries
  assert.equal(queries.size, 2)
  assert.match(inWard, /ORDER BY died_at$/)
  assert.match(wardList, /ORDER BY CASE state/)
  const plan = sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail)
  const checkPlans = () => {
    assert.deepEqual(plan(inWard), ["SCAN recovery_threads USING INDEX recovery_threads_ward_idx"])
    assert.equal(plan(wardList)[0], "SCAN recovery_threads USING INDEX recovery_threads_ward_idx")
  }
  checkPlans()

  // Ties and missing deaths in every state, among many closed threads.
  const insert = db.prepare("INSERT INTO recovery_threads (thread, state, died_at, entered_at, updated_at) VALUES (?, ?, ?, 0, ?)")
  const states = ["review", "ignored", "icu", "discharged", "observation"]
  db.exec("BEGIN")
  for (let i = 0; i < 2000; i++) insert.run(`closed-${i}`, i % 2 ? "ignored" : "discharged", i % 50 || null, T0)
  for (let i = 0; i < 20; i++) insert.run(`mixed-${i}`, states[i % 5], [7, null, 3][i % 3], T0)
  db.exec("COMMIT")
  checkPlans()
  db.exec("ANALYZE")
  checkPlans()

  const ids = sql => db.prepare(sql).all().map(row => row.thread)
  const unindexed = sql => sql.replace("INDEXED BY recovery_threads_ward_idx", "NOT INDEXED")
  assert.equal(ids(inWard).length, 12)
  for (const sql of [inWard, wardList]) assert.deepEqual(ids(sql), ids(unindexed(sql)))
})

test("superviseOnce batches synchronous actions.db mutations into atomic transactions", async (t) => {
  const w = ward_(t)
  // Warm schema & maintenance markers first.
  await w.tick(T0)
  for (let i = 0; i < 15; i++) w.t3.dead(`batch-${i}`, T0 + i * 1000, FAILURES.outage)

  let begins = 0
  const origExec = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, "exec", function (sql, ...rest) {
    if (typeof sql === "string" && /^\s*BEGIN\b/i.test(sql)) begins += 1
    return origExec.call(this, sql, ...rest)
  })

  await w.tick(T0 + 2 * MIN, { send: false })
  // 15 deaths -> 15 sawDeath + 1 breaker + 15 route (act + put) + parkOnBreakers batched into <= 3 transactions.
  assert.ok(begins >= 1 && begins <= 3, `expected <= 3 batched transactions for 15 deaths, saw ${begins}`)
  for (let i = 0; i < 15; i++) assert.equal(w.row(`batch-${i}`).state, "icu")
})

test("superviseOnce does not block the event loop on slow t3 spawns and stays compatible with sync mocks", async (t) => {
  // 1. Default showThreadLater + sendMessageLater with a slow t3 binary let 20ms timers fire smoothly.
  const w = ward_(t, {}, { subprocess: true })
  w.t3.dead("slow", T0, null)
  const slowT3 = join(w.root, "slow-t3")
  writeFileSync(slowT3, `#!/bin/sh
sleep 0.12
exec "${w.t3.bin}" "$@"
`, { mode: 0o700 })
  const tickGaps = []
  let lastTick = performance.now()
  const timer = setInterval(() => {
    const nowMs = performance.now()
    tickGaps.push(nowMs - lastTick)
    lastTick = nowMs
  }, 20)
  try {
    await w.tick(T0 + 2 * MIN, { send: true, t3: slowT3 })
  } finally {
    clearInterval(timer)
  }
  assert.equal(w.sends().length, 1)
  assert.equal(w.row("slow").attempts, 1)
  assert.ok(tickGaps.length >= 6, `expected >= 6 timer ticks during ~360ms of async spawns, got ${tickGaps.length}`)
  assert.ok(Math.max(...tickGaps) < 100, `event loop stalled for ${Math.max(...tickGaps).toFixed(1)}ms`)

  // 2. Slow async custom show/sendTo hooks also keep timers flowing.
  const wAsync = ward_(t)
  wAsync.t3.dead("async-hook", T0, null)
  const delay = (ms, value) => new Promise(resolve => setTimeout(() => resolve(value), ms))
  const hookView = {
    threadId: "async-hook", latestRunId: "run:async-hook:1", status: "interrupted", activeRunId: null,
    pendingRequestCount: 0, parentThreadId: null, archived: false, settled: false, snoozedUntil: null, snoozed: false,
  }
  let asyncTicks = 0
  const hookTimer = setInterval(() => { asyncTicks++ }, 20)
  try {
    await wAsync.tick(T0 + 2 * MIN, {
      send: true,
      show: () => delay(70, hookView),
      sendTo: () => delay(70, { ok: true }),
    })
  } finally {
    clearInterval(hookTimer)
  }
  assert.equal(wAsync.row("async-hook").attempts, 1)
  assert.ok(asyncTicks >= 5, `expected >= 5 ticks during async hooks, got ${asyncTicks}`)

  // 3. Synchronous show and sendTo mocks remain 100% supported.
  const wSync = ward_(t)
  wSync.t3.dead("sync-hook", T0, null)
  let syncShows = 0
  let syncSends = 0
  await wSync.tick(T0 + 2 * MIN, {
    send: true,
    show: (id) => {
      syncShows++
      return {
        threadId: id, latestRunId: `run:${id}:1`, status: "interrupted", activeRunId: null,
        pendingRequestCount: 0, parentThreadId: null, archived: false, settled: false, snoozedUntil: null, snoozed: false,
      }
    },
    sendTo: () => {
      syncSends++
      return { ok: true }
    },
  })
  assert.equal(syncShows, 2)
  assert.equal(syncSends, 1)
  assert.equal(wSync.row("sync-hook").attempts, 1)
})

test("ingest parallelizes c.show with bounded concurrency <= 6, deterministic order, and error propagation before sawDeath", async (t) => {
  const w = ward_(t)
  const count = 12
  for (let i = 0; i < count; i++) {
    const id = `par-${String(i).padStart(2, "0")}`
    w.t3.dead(id, T0 + i * 1000, FAILURES.transient)
  }
  let inFlight = 0
  let maxInFlight = 0
  const show = async (id) => {
    inFlight++
    if (inFlight > maxInFlight) maxInFlight = inFlight
    const idx = Number(id.slice(4))
    // Reverse delays so later threads resolve before earlier threads.
    await new Promise(resolve => setTimeout(resolve, (count - idx) * 6))
    inFlight--
    return {
      threadId: id, latestRunId: `run:${id}:1`, status: "failed", activeRunId: null,
      pendingRequestCount: 0, parentThreadId: null, archived: false, settled: false, snoozedUntil: null, snoozed: false,
    }
  }
  const res = await w.tick(T0 + 60_000, { send: false, show })
  assert.equal(res.deaths, count)
  assert.ok(maxInFlight > 1 && maxInFlight <= 6, `expected concurrency in (1, 6], got ${maxInFlight}`)
  for (let i = 0; i < count; i++) {
    const id = `par-${String(i).padStart(2, "0")}`
    assert.equal(w.row(id).state, "observation")
  }

  // Error propagation: if one c.show rejects, ingest throws before recording sawDeath for any candidate in that batch.
  const wErr = ward_(t)
  for (let i = 0; i < 8; i++) wErr.t3.dead(`err-${i}`, T0 + i * 1000, FAILURES.transient)
  await assert.rejects(wErr.tick(T0 + 60_000, {
    send: false,
    show: async (id) => {
      if (id === "err-3") {
        await new Promise(resolve => setTimeout(resolve, 10))
        throw new Error("boom-show")
      }
      return {
        threadId: id, latestRunId: `run:${id}:1`, status: "failed", activeRunId: null,
        pendingRequestCount: 0, parentThreadId: null, archived: false, settled: false, snoozedUntil: null, snoozed: false,
      }
    },
  }), /boom-show/)

  const db = new DatabaseSync(join(wErr.data, "actions.db"), { readOnly: true })
  t.after(() => db.close())
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recovery_deaths").get().n, 0, "no sawDeath recorded when c.show fails")

  // Next tick recovers all 8 cleanly.
  const retry = await wErr.tick(T0 + 60_000, { send: false })
  assert.equal(retry.deaths, 8)
  for (let i = 0; i < 8; i++) assert.equal(wErr.row(`err-${i}`).state, "observation")
})
