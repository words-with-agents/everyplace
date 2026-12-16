import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { listActions, recordAction, updateAction } from "./actions.mjs"
import { hasT3, latestRuns, leaveAlone, sendMessage, showThread, t3Home } from "./recovery-t3.mjs"
import { agentSlice, memoryState, poolCapacity } from "./recovery-signals.mjs"

/**
 * The recovery supervisor: a hospital for T3 threads whose agent died.
 *
 *   dead -> observation   a first revival
 *   observation -> discharged   a later run completes
 *   observation -> observation  a second death waits longer
 *   observation -> icu          a third death
 *   icu -> observation          the cause went away: one attempt
 *   icu -> review               it died again after leaving icu: one attempt a day, then listed and left
 *
 * Intensive care waits for the cause to go away, never for a clock time. Every transition is one row in the
 * local action log (actions.db); the current state of each thread is the `recovery_threads` table beside it.
 * Without `send` the supervisor decides and records and sends nothing.
 */

const MIN = 60_000
const HOUR = 60 * MIN
export const LOOKBACK = 3 * HOUR // deaths older than this are not looked at
const OBSERVE_WAIT = [90_000, 5 * MIN] // after the first and the second death
const MAX_DEATHS = 3 // the third death sends the thread to intensive care
const REST = 30 * MIN // a repeating transient or restart death has no cause to watch: it rests
const REVIEW_WAIT = 24 * HOUR
const REVIEW_ATTEMPTS = 3
const BREAKER_WINDOW = 5 * MIN
const BREAKER_DEATHS = 2
const PROBE_WAIT = [3 * MIN, 6 * MIN, 12 * MIN, 24 * MIN, 30 * MIN]
const PROBE_ALIVE = 3 * MIN // a probe still running after this long got through the provider
const RELEASE = 2 // threads that leave a closed breaker per tick
const MEMORY_LOW = 10 * MIN
const MEMORY_GAP = 2 * MIN
const SAMPLE_GAP = 6 * MIN // the watch loop backs off to 5 minutes while the server is unreachable
const PER_TICK = 2 // ordinary revivals per tick, so a mass kill does not come back as a mass restart
const FAILED_SEND_RETRY = 5 * MIN
const FAILED_SENDS = 3
const QUIET = 24 * HOUR // an observed thread that never got a newer run is dropped
const KEEP = 3 * 24 * HOUR
const WARD = ["observation", "icu", "review"]
const LEDGER_CAUSES = ["quota", "provider_outage", "memory", "restart", "transient"]

const WHY = {
  quota: "a usage limit",
  provider_outage: "the model provider was unavailable",
  memory: "the agent process was killed, probably for lack of memory",
  restart: "T3 restarted",
  transient: "the provider connection dropped",
}

export const message = (cause, n) => `[Everyplace recovery ${n}/3] Your last run stopped because ${WHY[cause]}. Continue the same task from the saved context: before repeating anything, check what already ran (git, pull requests, files and background jobs), because a build or test you started may still be running. Do not redo completed work.`

const SCHEMA = `
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS recovery_threads (
    thread TEXT PRIMARY KEY, title TEXT, provider TEXT, model TEXT,
    state TEXT NOT NULL, cause TEXT, reason TEXT, run TEXT, died_at INTEGER,
    deaths INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, review_attempts INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, after_icu INTEGER NOT NULL DEFAULT 0, tried INTEGER NOT NULL DEFAULT 0,
    wake TEXT, next_at INTEGER, entered_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS recovery_deaths (run TEXT PRIMARY KEY, thread TEXT NOT NULL, provider TEXT, cause TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery_breakers (
    provider TEXT PRIMARY KEY, state TEXT NOT NULL, opened_at INTEGER NOT NULL,
    probe_thread TEXT, probes INTEGER NOT NULL DEFAULT 0, next_probe_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS recovery_claims (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS recovery_kv (key TEXT PRIMARY KEY, value TEXT);
`

function openState(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, "actions.db")
  const fresh = !existsSync(file)
  const db = new DatabaseSync(file)
  if (fresh) chmodSync(file, 0o600)
  db.exec(SCHEMA)
  return db
}

const iso = ms => new Date(ms).toISOString()
const json = row => (row?.wake ? JSON.parse(row.wake) : null)
const readLines = file => (existsSync(file) ? readFileSync(file, "utf8").split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#")) : [])
export const settingsFile = dir => join(dir, "recovery", "settings.json")

export function readSettings(dir) {
  try {
    return { send: JSON.parse(readFileSync(settingsFile(dir), "utf8")).send === true }
  } catch {
    return { send: false }
  }
}

function writeSettings(dir, settings) {
  mkdirSync(join(dir, "recovery"), { recursive: true, mode: 0o700 })
  writeFileSync(settingsFile(dir), JSON.stringify(settings) + "\n", { mode: 0o600 })
}

// ---- state and ledger -------------------------------------------------------------------------

const thread = (c, id) => c.db.prepare("SELECT * FROM recovery_threads WHERE thread = ?").get(id)
const inWard = c => c.db.prepare(`SELECT * FROM recovery_threads WHERE state IN (${WARD.map(() => "?").join(",")}) ORDER BY died_at`).all(...WARD)
/** Whether the thread's latest run is still the death it is in the ward for. A resumed thread keeps its place but takes no turn. */
const stillDead = (c, row) => c.latest.get(row.thread)?.run === row.run
const breaker = (c, provider) => c.db.prepare("SELECT * FROM recovery_breakers WHERE provider = ?").get(provider)

function put(c, id, patch) {
  const before = thread(c, id)
  const next = { ...patch, updated_at: c.now }
  if (patch.state && patch.state !== before?.state) next.entered_at = c.now
  if (!before) c.db.prepare("INSERT INTO recovery_threads (thread, state, entered_at, updated_at) VALUES (?, 'ignored', ?, ?)").run(id, c.now, c.now)
  const keys = Object.keys(next)
  c.db.prepare(`UPDATE recovery_threads SET ${keys.map(key => `${key} = ?`).join(", ")} WHERE thread = ?`)
    .run(...keys.map(key => (key === "wake" && next.wake ? JSON.stringify(next.wake) : next[key] ?? null)), id)
}

/** The id is fixed by the thread, the dead run and the step, so repeating a tick adds nothing. The log asks for a uuid. */
function actionId(row, step) {
  const h = createHash("sha256").update(`recovery:${row.thread}:${row.run}:${step}`).digest("hex")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** One row in the action log. */
function act(c, kind, row, step, outcome, detail) {
  return recordAction(c.dir, {
    id: actionId(row, step), at: c.now, kind, actor: "recovery", subjectKind: "thread", subject: row.thread,
    cause: LEDGER_CAUSES.includes(row.cause) ? row.cause : undefined, outcome, detail: { provider: row.provider, ...detail },
  })
}

// ---- reading T3 -------------------------------------------------------------------------------

/** Takes a dead thread out of the ward, or never lets it in. A thread that was in the ward gets a skipped discharge. */
function ignore(c, d, reason) {
  const before = thread(c, d.thread)
  if (WARD.includes(before?.state)) act(c, "discharge", { ...before, run: d.run }, "ignore", "skipped", { from: before.state, to: "ignored", reason })
  put(c, d.thread, { title: d.title, provider: d.provider, model: d.model, state: "ignored", cause: d.cause, reason, run: d.run, wake: null, next_at: null })
}

function discharge(c, row, latest) {
  act(c, "discharge", row, "discharge", "ok", { from: row.state, to: "discharged", run: latest.run })
  put(c, row.thread, { state: "discharged", reason: null, run: latest.run, wake: null, next_at: null, deaths: 0, attempts: 0, review_attempts: 0, failures: 0, after_icu: 0, tried: 0 })
  const probe = c.db.prepare("SELECT provider FROM recovery_breakers WHERE probe_thread = ?").get(row.thread)
  if (probe) c.db.prepare("UPDATE recovery_breakers SET state = 'closing', probe_thread = NULL WHERE provider = ?").run(probe.provider)
}

/** A tracked thread that is no longer dead: finished, or running again. */
function progress(c, row, latest) {
  if (latest.status === "completed") return discharge(c, row, latest)
  const probing = c.db.prepare("SELECT * FROM recovery_breakers WHERE probe_thread = ?").get(row.thread)
  if (probing && latest.startedAt && c.now - Date.parse(latest.startedAt) >= PROBE_ALIVE) {
    // The probe got through the provider: it is back, whatever the run does next.
    c.db.prepare("UPDATE recovery_breakers SET state = 'closing', probe_thread = NULL WHERE provider = ?").run(probing.provider)
    put(c, row.thread, { state: "observation", wake: null, after_icu: 1, tried: 1, next_at: null })
  }
  if (row.reason !== "running again") put(c, row.thread, { reason: "running again" })
}

function sawDeath(c, d) {
  if (d.cause === "provider_outage") c.outages.push(d)
  c.db.prepare("INSERT OR IGNORE INTO recovery_deaths (run, thread, provider, cause, at) VALUES (?, ?, ?, ?, ?)").run(d.run, d.thread, d.provider, d.cause, Date.parse(d.completedAt))
}

/** Reads T3 and returns the deaths that are new. Everything that is not a death is settled here. */
function ingest(c) {
  const tracked = inWard(c)
  const latest = latestRuns(c.t3dir, iso(c.now - LOOKBACK), tracked.map(row => row.thread))
  c.latest = new Map(latest.map(r => [r.thread, r]))
  for (const row of tracked) if (!c.latest.has(row.thread)) ignore(c, row, "deleted")
  const fresh = []
  for (const r of latest) {
    const row = thread(c, r.thread)
    const tracking = WARD.includes(row?.state)
    if (tracking && (r.archivedAt || c.exclude.has(r.thread))) {
      ignore(c, r, r.archivedAt ? "archived" : "excluded")
      continue
    }
    if (!r.dead) {
      if (tracking && r.run !== row.run) progress(c, row, r)
      continue
    }
    // A death is settled once the thread's own row names its run: a pass cut short between the two starts over.
    if (row?.run === r.run && (tracking || c.db.prepare("SELECT 1 FROM recovery_deaths WHERE run = ?").get(r.run))) continue
    if (!tracking && Date.parse(r.completedAt) < c.now - LOOKBACK) continue // an old death in a thread that was only touched
    const reason = r.archivedAt ? "archived" : r.parent ? "a delegate: its parent decides" : c.exclude.has(r.thread) ? "excluded"
      : r.cause === "stopped" ? "stopped by hand" : r.cause === "other" ? `other: ${r.detail?.code ?? r.detail?.class ?? "no error recorded"}`
        : r.snoozedUntil > iso(c.now) && !r.armed ? "snoozed by hand" : null
    if (reason) {
      sawDeath(c, r)
      ignore(c, r, reason)
      continue
    }
    const left = leaveAlone(c.show(r.thread), r.thread, r.run)
    if (left?.startsWith("moved on") || left === "T3 could not show the thread") continue // look again next tick
    sawDeath(c, r)
    if (left) ignore(c, r, left)
    else fresh.push(r)
  }
  return fresh.sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt))
}

// ---- breakers ---------------------------------------------------------------------------------

function openBreakers(c) {
  for (const d of c.outages) {
    const at = Date.parse(d.completedAt)
    const recent = c.db.prepare("SELECT COUNT(*) AS n FROM recovery_deaths WHERE provider = ? AND cause = 'provider_outage' AND at BETWEEN ? AND ?").get(d.provider, at - BREAKER_WINDOW, at).n
    const current = breaker(c, d.provider)
    if (recent < BREAKER_DEATHS || current?.state === "open") continue
    c.db.prepare("INSERT OR REPLACE INTO recovery_breakers (provider, state, opened_at, probe_thread, probes, next_probe_at) VALUES (?, 'open', ?, NULL, 0, ?)")
      .run(d.provider, c.now, c.now + PROBE_WAIT[0])
  }
}

const probeWait = probes => PROBE_WAIT[Math.min(probes, PROBE_WAIT.length - 1)]

function failProbe(c, b) {
  c.db.prepare("UPDATE recovery_breakers SET probe_thread = NULL, next_probe_at = ? WHERE provider = ?").run(c.now + probeWait(b.probes), b.provider)
}

// ---- routing a new death ----------------------------------------------------------------------

function park(c, d, before, to, wake, patch = {}) {
  act(c, "park", d, `park:${to}`, "ok", { from: before?.state ?? "dead", to, wake: wake?.kind })
  put(c, d.thread, { state: to, wake, next_at: patch.next_at ?? null, ...patch })
}

function route(c, d) {
  const before = thread(c, d.thread)
  const continuing = WARD.includes(before?.state)
  const base = {
    title: d.title, provider: d.provider, model: d.model, cause: d.cause, run: d.run, died_at: Date.parse(d.completedAt), reason: null, tried: 0, failures: 0,
    deaths: continuing ? before.deaths + 1 : 1, attempts: continuing ? before.attempts : 0, review_attempts: continuing ? before.review_attempts : 0, after_icu: continuing ? before.after_icu : 0,
  }
  const died = base.died_at
  const open = d.cause === "provider_outage" ? breaker(c, d.provider) : undefined
  const probing = c.db.prepare("SELECT * FROM recovery_breakers WHERE probe_thread = ?").get(d.thread)
  if (probing && d.cause === "provider_outage") failProbe(c, probing)
  else if (probing) c.db.prepare("UPDATE recovery_breakers SET state = 'closing', probe_thread = NULL WHERE provider = ?").run(probing.provider) // the provider answered
  if (d.cause === "quota" && d.armed) return park(c, d, before, "icu", { kind: "t3", resetAt: d.armed.resetAt }, base) // T3 resumes it itself
  if (open?.state === "open") return park(c, d, before, "icu", { kind: "breaker", provider: d.provider }, base)
  if (before?.state === "review") {
    if (before.review_attempts >= REVIEW_ATTEMPTS) {
      act(c, "give_up", d, "give_up", "ok", { from: "review", attempts: before.review_attempts })
      return put(c, d.thread, { ...base, state: "review", wake: { kind: "none" }, next_at: null })
    }
    return put(c, d.thread, { ...base, state: "review", wake: null, next_at: died + REVIEW_WAIT })
  }
  if (continuing && before.after_icu) return park(c, d, before, "review", null, { ...base, next_at: died + REVIEW_WAIT })
  if (d.cause === "quota") return park(c, d, before, "icu", { kind: "capacity", provider: d.provider }, base)
  if (d.cause === "memory") return park(c, d, before, "icu", { kind: "memory" }, base)
  if (base.deaths >= MAX_DEATHS) return park(c, d, before, "icu", { kind: "rest", until: c.now + REST }, base)
  put(c, d.thread, { ...base, state: "observation", wake: null, next_at: died + OBSERVE_WAIT[base.deaths - 1] })
}

/** A breaker that opened after some threads were already waiting sends them to intensive care too, without spending attempts. */
function parkOnBreakers(c) {
  for (const row of inWard(c)) {
    if (!stillDead(c, row) || row.cause !== "provider_outage" || row.state === "review" || json(row)?.kind === "breaker") continue
    if (breaker(c, row.provider)?.state !== "open") continue
    park(c, { ...row, completedAt: iso(row.died_at) }, row, "icu", { kind: "breaker", provider: row.provider }, {})
  }
}

// ---- attempts ---------------------------------------------------------------------------------

/**
 * One revival. `probe` is a breaker's test thread: it spends no attempt of its own.
 * Writes the claim and the log row before sending, and counts a timeout as sent.
 */
async function attempt(c, row, { probe = false } = {}) {
  if (!stillDead(c, row)) return // it moved on; progress will settle it
  const view = c.show(row.thread)
  if (view === undefined) return
  const left = leaveAlone(view, row.thread, row.run)
  const b = probe ? breaker(c, row.provider) : undefined
  const review = row.state === "review"
  const n = Math.min((review ? row.review_attempts : row.attempts) + 1, 3)
  const step = probe ? `probe-${b.probes + 1}` : `revive-${row.attempts + row.review_attempts + 1}.${row.failures}`
  if (left) {
    if (!left.startsWith("moved on")) ignore(c, { ...row, run: row.run }, left)
    return
  }
  const text = message(row.cause, n)
  const detail = { attempt: n, probe: probe || undefined, message: text }
  const done = (patch) => {
    if (probe) c.db.prepare("UPDATE recovery_breakers SET probe_thread = ?, probes = probes + 1, next_probe_at = ? WHERE provider = ?").run(row.thread, c.now + probeWait(b.probes + 1), row.provider)
    put(c, row.thread, probe ? { tried: 1, next_at: null, wake: { kind: "breaker", provider: row.provider, probing: true }, ...patch }
      : { state: review ? "review" : "observation", wake: null, next_at: null, tried: 1, after_icu: row.state === "icu" ? 1 : row.after_icu,
        attempts: review ? row.attempts : row.attempts + 1, review_attempts: row.review_attempts + (review ? 1 : 0), ...patch })
  }
  if (!c.send) {
    act(c, "revive", row, step, "skipped", { ...detail, mode: "log-only" })
    return done()
  }
  const id = actionId(row, step)
  if (!c.db.prepare("INSERT OR IGNORE INTO recovery_claims (id, at) VALUES (?, ?)").run(id, c.now).changes) {
    // An earlier pass stopped after its claim. The message may have gone out, so it counts as sent.
    updateAction(c.dir, id, { outcome: "failed", detail: { cutShort: true } })
    return done()
  }
  act(c, "revive", row, step, "pending", detail)
  const sent = c.sendMessage(row.thread, text)
  if (sent.ok || sent.timedOut) {
    updateAction(c.dir, id, { outcome: sent.ok ? "ok" : "failed", detail: sent.timedOut ? { timedOut: true } : undefined })
    return done()
  }
  // T3 refused: nothing was sent, so the claim is released and the same death is tried again later.
  updateAction(c.dir, id, { outcome: "failed", detail: { error: sent.error } })
  c.db.prepare("DELETE FROM recovery_claims WHERE id = ?").run(id)
  if (row.failures + 1 >= FAILED_SENDS) return done()
  put(c, row.thread, { failures: row.failures + 1, next_at: c.now + FAILED_SEND_RETRY })
}

/** An icu thread leaves for observation and gets one attempt. */
const release = (c, row) => attempt(c, row)

async function wake(c) {
  const rows = inWard(c).filter(row => row.state === "icu" && stillDead(c, row))
  const lowFor = c.memorySince
  const waking = { memory: 0, capacity: new Set() }
  for (const row of rows) {
    const w = json(row)
    if (w.kind === "rest" && w.until <= c.now) await release(c, row)
    else if (w.kind === "memory" && !waking.memory && lowFor !== undefined && c.now - Math.max(lowFor, row.died_at) >= MEMORY_LOW && c.now - Number(kv(c, "memory_released_at") ?? 0) >= MEMORY_GAP) {
      waking.memory++
      c.db.prepare("INSERT OR REPLACE INTO recovery_kv (key, value) VALUES ('memory_released_at', ?)").run(String(c.now))
      await release(c, row)
    } else if (w.kind === "capacity") {
      const capacity = await c.capacity(row.provider)
      const resetAt = capacity?.resetAt ?? w.resetAt
      if (resetAt !== w.resetAt) put(c, row.thread, { wake: { ...w, resetAt } })
      if (!waking.capacity.has(row.provider) && (capacity?.available || (resetAt && resetAt <= c.now))) {
        waking.capacity.add(row.provider)
        await release(c, row)
      }
    }
  }
  for (const b of c.db.prepare("SELECT * FROM recovery_breakers ORDER BY opened_at").all()) {
    const waiting = inWard(c).filter(row => row.state === "icu" && row.provider === b.provider && json(row)?.kind === "breaker")
    const ready = waiting.filter(row => stillDead(c, row))
    const probing = waiting.find(row => row.thread === b.probe_thread)
    // A probe that was never answered (log-only, or a send that went nowhere) is tried again after its wait.
    if (b.probe_thread && (!probing || (stillDead(c, probing) && c.now >= b.next_probe_at)))
      c.db.prepare("UPDATE recovery_breakers SET probe_thread = NULL WHERE provider = ?").run(b.provider)
    b.probe_thread = c.db.prepare("SELECT probe_thread FROM recovery_breakers WHERE provider = ?").get(b.provider).probe_thread
    if (!waiting.length && !b.probe_thread) {
      c.db.prepare("DELETE FROM recovery_breakers WHERE provider = ?").run(b.provider)
    } else if (b.state === "open" && !b.probe_thread && ready.length && c.now >= b.next_probe_at) {
      await attempt(c, ready[0], { probe: true })
    } else if (b.state === "closing") {
      for (const row of ready.filter(row => row.thread !== b.probe_thread).slice(0, RELEASE)) await release(c, row)
    }
  }
}

const kv = (c, key) => c.db.prepare("SELECT value FROM recovery_kv WHERE key = ?").get(key)?.value

function sampleMemory(c) {
  const { low } = c.memory()
  const seen = Number(kv(c, "memory_seen") ?? 0)
  let since = kv(c, "memory_low_since")
  // After a gap in sampling the pressure in between is unknown.
  if (!low) since = undefined
  else if (since === undefined || c.now - seen > SAMPLE_GAP) since = String(c.now)
  const set = c.db.prepare("INSERT OR REPLACE INTO recovery_kv (key, value) VALUES (?, ?)")
  set.run("memory_seen", String(c.now))
  if (since === undefined) c.db.prepare("DELETE FROM recovery_kv WHERE key = 'memory_low_since'").run()
  else set.run("memory_low_since", since)
  return since === undefined ? undefined : Number(since)
}

// ---- one pass ---------------------------------------------------------------------------------

/**
 * One supervisor pass. Reads T3 read-only, moves threads between states, writes the action log, and
 * sends a message only when `send` is true.
 */
export async function superviseOnce({ dir, t3dir, now = Date.now(), send = false, t3 = "t3", exclude = [], poolDir, memory, capacity, show, sendTo }) {
  const db = openState(dir)
  try {
    const c = {
      dir, t3dir, now, send, db, exclude: new Set(exclude), latest: new Map(), outages: [],
      show: show ?? (thread => showThread({ t3, dir: t3dir, thread })),
      sendMessage: sendTo ?? ((thread, text) => sendMessage({ t3, dir: t3dir, thread, text })),
      memory: memory ?? (() => memoryState({ slice: agentSlice(process.getuid?.() ?? 0) })),
      capacity: capacity ?? ((provider) => poolCapacity(poolDir, provider, now)),
    }
    const fresh = ingest(c)
    openBreakers(c)
    for (const d of fresh) route(c, d)
    parkOnBreakers(c)
    c.memorySince = sampleMemory(c)
    await wake(c)
    let sent = 0
    for (const row of inWard(c).filter(row => ["observation", "review"].includes(row.state) && stillDead(c, row) && !row.tried && row.next_at != null && row.next_at <= now).sort((a, b) => a.next_at - b.next_at)) {
      if (sent >= PER_TICK) break
      sent++
      await attempt(c, row)
    }
    for (const row of inWard(c).filter(row => row.state === "observation" && row.tried && now - row.updated_at > QUIET)) {
      ignore(c, { ...row, completedAt: iso(row.died_at) }, "no newer run after 24 h")
    }
    db.prepare("DELETE FROM recovery_deaths WHERE at < ?").run(now - 7 * 24 * HOUR)
    db.prepare("DELETE FROM recovery_claims WHERE at < ?").run(now - 7 * 24 * HOUR)
    db.prepare("DELETE FROM recovery_threads WHERE state IN ('ignored', 'discharged') AND updated_at < ?").run(now - KEEP)
    return { deaths: fresh.length }
  } finally {
    db.close()
  }
}

// ---- the watch loop ---------------------------------------------------------------------------

const TICK = MIN

/** For `sync --watch`: undefined when this computer has no T3 data directory. */
export function watcher({ where, env, log }) {
  const t3dir = t3Home(env, where.home)
  if (!hasT3(t3dir)) return undefined
  let next = 0
  let failing = false
  return {
    async tick(now = Date.now()) {
      if (now < next) return
      next = now + TICK
      try {
        await superviseOnce({
          dir: where.data, t3dir, now, send: readSettings(where.data).send, t3: env.EVERYPLACE_T3 || "t3",
          exclude: readLines(join(where.data, "recovery", "exclude")), poolDir: env.TELEPROXY_POOL_DIR,
        })
        failing = false
      } catch (error) {
        if (!failing) log(`Recovery supervisor could not run: ${error.message}`)
        failing = true
      }
    },
  }
}

// ---- the ward ---------------------------------------------------------------------------------

const clock = ms => new Date(ms).toLocaleString("sv").slice(0, 16)
const label = { observation: "observation", icu: "intensive care", review: "review" }

function nextStep(row, b, now) {
  const w = json(row)
  if (row.reason === "running again") return "running again: waiting for the run to finish"
  if (row.state === "icu") {
    if (w.kind === "t3") return w.resetAt ? `T3 resumes it at ${clock(Date.parse(w.resetAt))}` : "T3 resumes it"
    if (w.kind === "capacity") return w.resetAt ? `a Teleproxy account with capacity, or the reset it knows at ${clock(w.resetAt)}` : "a Teleproxy account with capacity"
    if (w.kind === "memory") return "memory pressure low for 10 minutes"
    if (w.kind === "rest") return `rest until ${clock(w.until)}`
    if (b?.probe_thread === row.thread) return `probing ${row.provider} now`
    return b?.state === "closing" ? `${row.provider} answers again: leaving soon` : `${row.provider} answers again (next probe ${clock(b?.next_probe_at ?? now)})`
  }
  if (row.state === "review" && w?.kind === "none") return "left for you: nothing more will be sent"
  if (row.tried) return row.state === "review" ? `waiting for a newer run (${row.review_attempts} of ${REVIEW_ATTEMPTS})` : "waiting for a newer run"
  return `${row.state === "review" ? `attempt ${row.review_attempts + 1} of ${REVIEW_ATTEMPTS}` : `attempt ${row.attempts + 1}`} at ${clock(row.next_at)}`
}

/** The ward as data: threads in observation, intensive care and review, and the open breakers. */
export function ward(dir, now = Date.now()) {
  if (!existsSync(join(dir, "actions.db"))) return { send: readSettings(dir).send, threads: [], breakers: [], recent: [] }
  const db = openState(dir)
  try {
    const breakers = db.prepare("SELECT * FROM recovery_breakers ORDER BY opened_at").all()
    const rows = db.prepare(`SELECT * FROM recovery_threads WHERE state IN ('observation', 'icu', 'review') ORDER BY CASE state WHEN 'icu' THEN 0 WHEN 'review' THEN 1 ELSE 2 END, died_at`).all()
    return {
      send: readSettings(dir).send,
      threads: rows.map(row => ({
        thread: row.thread, title: row.title, state: row.state, cause: row.cause, provider: row.provider, deaths: row.deaths,
        next: nextStep(row, breakers.find(b => b.provider === row.provider), now),
      })),
      breakers: breakers.map(b => ({ provider: b.provider, state: b.state, probes: b.probes, nextProbeAt: b.next_probe_at })),
      // The log's table exists once anything has been recorded, which may be after the ward's own tables.
      recent: db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'actions'").get() ? listActions(dir, { limit: 10 }).filter(a => a.actor === "recovery") : [],
    }
  } finally {
    db.close()
  }
}

export function recovery(argv, where, { log = console.log } = {}) {
  const [command, arg] = argv
  if (command === "send") {
    if (!["on", "off", "status", undefined].includes(arg)) throw new Error("Use everyplace recovery send on, off or status.")
    if (arg === "on" || arg === "off") writeSettings(where.data, { send: arg === "on" })
    const { send } = readSettings(where.data)
    log(send ? "Recovery sends messages to dead threads." : "Recovery is in log-only mode: it decides and records, and sends nothing.")
    return 0
  }
  if (command !== "ward" || argv.slice(1).some(a => a !== "--json")) throw new Error("Use everyplace recovery ward [--json] or everyplace recovery send on|off|status.")
  const state = ward(where.data)
  if (arg === "--json") {
    log(JSON.stringify(state, null, 2))
    return 0
  }
  log(state.send ? "Recovery is sending messages." : "Recovery is in log-only mode: decisions are recorded, nothing is sent.")
  for (const b of state.breakers) log(`Breaker ${b.state}: ${b.provider}, ${b.probes} probe${b.probes === 1 ? "" : "s"}${b.state === "open" ? `, next probe ${clock(b.nextProbeAt)}` : ""}`)
  if (!state.threads.length) log("The ward is empty.")
  for (const t of state.threads) log(`${label[t.state].padEnd(14)} ${(t.cause ?? "").padEnd(15)} ${(t.title ?? t.thread).slice(0, 50)}  -> ${t.next}`)
  if (state.recent.length) {
    log("\nLast decisions:")
    for (const a of state.recent) log(`  ${clock(a.at)} ${a.kind.padEnd(9)} ${a.outcome.padEnd(8)} ${a.subject.slice(0, 40)}${a.detail?.to ? ` -> ${a.detail.to}` : ""}${a.detail?.mode ? ` (${a.detail.mode})` : ""}`)
  }
  return 0
}
