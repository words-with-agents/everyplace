import { readFileSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { MAX_BODY, regularFile, SKILL_NAME } from "../files.mjs"
import { claudeLine, codexLine, digest, label, proxyLine } from "./parse.mjs"
import { hasT3, readT3, t3Home } from "../t3-threads.mjs"
import { attribution } from "./attribution.mjs"
import { aggregateUsage } from "./model-library.mjs"
import { readNew, walk } from "./read.mjs"
import { DAY, EVENT_KEEP_MS, hasher, open, recentQuery, skillSamplesQuery, summaryQuery, tokensQuery, writer } from "./store.mjs"

const SOURCES = [
  { parse: claudeLine, root: (home) => join(home, ".claude", "projects"), match: /\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "archived_sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: proxyLine, root: (_home, data) => join(data, "usage", "inbox"), match: /\.jsonl$/, depth: 0 },
]
const ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const TRANSCRIPT_CURSOR_VERSION = 4
const SAFE_REDACTION = { builtins: ["bearer", "apiKeys", "privateKey", "urlPassword", "jwt", "email"] }

let evlogLog
let currentDrain
async function getLogger() {
  if (!evlogLog) {
    const { initLogger, log } = await import("evlog")
    initLogger({
      env: { service: "everyplace-usage", environment: "local" },
      silent: true,
      pretty: false,
      redact: SAFE_REDACTION,
      drain: (ctx) => currentDrain?.(ctx),
    })
    evlogLog = log
  }
  return evlogLog
}

async function collectWith({ home, data, now = Date.now() }, onDb) {
  const db = open(data)
  const hash = hasher(db)
  const write = writer(db)
  const stats = { files: 0, lines: 0, records: 0 }
  let batch = []
  let logger

  function flush() {
    if (!batch.length) return
    let sanitized
    currentDrain = ({ event }) => { sanitized = event.usage }
    try {
      logger.info({ usage: batch })
    } finally {
      currentDrain = undefined
    }
    // evlog catches drain errors. Write outside the drain so a failure rolls the cursor back too.
    if (sanitized?.length !== batch.length) throw new Error("Usage batch was not delivered.")
    for (const record of sanitized) write({
      ...record,
      name: record.name == null ? record.name : label(record.name),
      server: record.server ? label(record.server) : record.server,
    })
    stats.records += sanitized.length
    batch = []
  }

  const projectCache = new Map()
  const sessionIds = new Map()
  const sessionHash = (source, session) => {
    const key = `${source}\0${session}`
    let sid = sessionIds.get(key)
    if (sid === undefined) {
      sid = hash(source, "session", session)
      sessionIds.set(key, sid)
    }
    return sid
  }

  const sessions = new Map()
  function emit({ key, invocationKey, session, ...record }) {
    const at = record.ts ?? record.endTs
    if (at < now - EVENT_KEEP_MS || at > now + 300_000) return
    if (record.kind === "session") {
      const sid = sessionHash(record.source, session)
      if (record.status) record.stateAt = at
      const current = sessions.get(sid)
      if (current) {
        current.project ??= record.project
        if (record.status && at >= (current.stateAt ?? 0)) {
          current.status = record.status
          current.stateAt = at
        }
        current.ts = Math.min(current.ts, record.ts)
        current.endTs = Math.max(current.endTs, record.endTs)
        return
      }
      sessions.set(sid, record)
      return
    }
    const sid = session ? sessionHash(record.source, session) : null
    batch.push({
      ...record, id: hash(record.source, sid, "call", key), session: sid,
      invocationId: invocationKey ? hash(record.source, sid, "call", invocationKey) : null,
    })
    if (batch.length >= 128) flush()
  }

  try {
    db.exec("BEGIN IMMEDIATE")
    // A real call replayed from another file has an attribution row, even when its actor is unknown.
    const removeCopy = db.prepare(`DELETE FROM events WHERE id = ? AND kind = 'model'
      AND NOT EXISTS (SELECT 1 FROM model_attribution WHERE id = events.id)`)
    function discardCopy({ source, session, key, kind }) {
      if (kind === "model") removeCopy.run(hash(source, sessionHash(source, session), "call", key))
    }
    const getCursor = db.prepare("SELECT cursor FROM files WHERE id = ?")
    const putCursor = db.prepare("INSERT OR REPLACE INTO files (id, cursor, mtime) VALUES (?, ?, ?)")
    let sharedBuf
    for (const source of SOURCES) {
      for (const path of walk(source.root(home, data), source.match, source.depth)) {
        const stat = statSync(path, { throwIfNoEntry: false })
        if (!stat) continue
        const id = hash("file", path)
        const row = getCursor.get(id)
        const cursor = row && JSON.parse(row.cursor)
        const codex = source.parse === codexLine
        const transcript = source.parse !== proxyLine
        const resume = !transcript || cursor?.parserVersion === TRANSCRIPT_CURSOR_VERSION ? cursor : undefined
        if (resume && resume.ino === String(stat.ino) && resume.size === stat.size && resume.mtime === stat.mtimeMs) continue
        logger ??= await getLogger()
        const rollout = codex && ROLLOUT_ID.exec(path)?.[1]
        const attribute = transcript && attribution({ home, path, codex, hash })
        // Reconstruct the old parser's keys for skipped rows without changing the live session.
        const legacy = transcript && !resume && { session: rollout ? digest(rollout) : undefined }
        sharedBuf ??= Buffer.allocUnsafe(1 << 20)
        const next = readNew(path, stat, resume, (line, ctx) => {
          stats.lines++
          if (!ctx.session && rollout) ctx.session = digest(rollout)
          let o
          try {
            o = JSON.parse(line)
          } catch {
            return
          }
          if (!o || typeof o !== "object") return
          const copied = attribute && !attribute(o, ctx)
          if (legacy && (copied || (codex && (o.type === "session_meta" || o.type === "turn_context"))))
            source.parse(o, legacy, discardCopy, projectCache)
          if (!copied) source.parse(o, ctx, emit, projectCache)
        }, { skipMissing: true, buffer: sharedBuf })
        if (!next) continue
        for (const [sid, record] of sessions) {
          batch.push({ ...record, id: sid, session: sid })
          if (batch.length >= 128) flush()
        }
        sessions.clear()
        if (transcript) next.parserVersion = TRANSCRIPT_CURSOR_VERSION
        putCursor.run(id, JSON.stringify(next), stat.mtimeMs)
        stats.files++
        if (stats.files % 100 === 0) {
          flush()
          db.exec("COMMIT; BEGIN IMMEDIATE")
          await new Promise(resolve => setImmediate(resolve))
        }
      }
    }
    flush()
    db.exec("COMMIT")
    return onDb ? onDb(db) : stats
  } finally {
    db.close()
  }
}

export async function collect(where) {
  return collectWith(where)
}

const read = (data, fn, empty = []) => {
  const db = open(data, { create: false })
  if (!db) return empty
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

const querySummary = (db, { now = Date.now(), start = 0, end = Math.floor(now / DAY) * DAY + DAY, limit = -1, offset = 0 } = {}) =>
  db.prepare(summaryQuery).all(start, end, limit, offset).map((r) => ({ ...r }))

const queryTokens = (db, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY } = {}) =>
  db.prepare(tokensQuery).all(start, end).map((r) => ({ ...r }))

const queryRecent = (db, limit = 50, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY, offset = 0 } = {}) =>
  db.prepare(recentQuery).all(start, end, Math.max(1, Math.min(1000, Math.floor(limit) || 50)), offset).map((r) => ({
    at: new Date(r.at).toISOString(), source: r.source, kind: r.kind, name: r.name, server: r.server ?? "",
    session: r.session, durationMs: r.dur ?? null, error: r.error === 1,
  }))

export function summary(data, opts) {
  return read(data, (db) => querySummary(db, opts))
}

export function tokenSummary(data, opts) {
  return read(data, (db) => queryTokens(db, opts))
}

export function activitySessions(data, now = Date.now()) {
  return read(data, db => db.prepare(`
    SELECT id, source AS agent, ts AS startedAt, end_ts AS updatedAt, project,
      CASE WHEN status = 'running' AND state_at <= ? THEN 'idle' ELSE coalesce(status, 'idle') END AS status
    FROM events LEFT JOIN session_state USING (id)
    WHERE kind = 'session' AND end_ts BETWEEN ? AND ? ORDER BY end_ts DESC
  `).all(now - 120_000, now - 30 * DAY, now))
}

export function sharedSummary(data, now = Date.now(), days = 30) {
  const end = Math.floor(now / DAY) * DAY + DAY
  const range = { start: end - days * DAY, end }
  return read(data, (db) => {
    const models = queryTokens(db, range).map(({ calls, input, cacheRead, cacheWrite, output, ...row }) => ({
      ...row, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
    }))
    return [...querySummary(db, range), ...models]
  })
}

export function recent(data, limit = 50, opts) {
  return read(data, (db) => queryRecent(db, limit, opts))
}

function dayStart(value) {
  const ms = Date.parse(value)
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value)
    throw new Error("Use a UTC date in YYYY-MM-DD format.")
  return ms
}

// A PR link belongs to a thread. Attribute a provider session only when every link
// agrees. A stack or a reused native session must not multiply one model request.
function pullRequests(where, hash) {
  const dir = t3Home(where.agentEnv ?? {}, where.home)
  const links = new Map()
  if (!hasT3(dir)) return links
  const rows = readT3(dir, `
    SELECT p.provider, json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native,
      json_extract(pr.value, '$.host') AS host, json_extract(pr.value, '$.repository') AS repo,
      json_extract(pr.value, '$.number') AS number
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_provider_threads p ON t.thread_id = p.thread_id
    JOIN json_each(t.payload_json, '$.pullRequests') pr
    WHERE t.deleted_at IS NULL AND p.provider IN ('claudeAgent', 'codex')`)
  for (const { provider, native, host, repo, number } of rows) {
    if (!native || !host || !repo || !Number.isSafeInteger(number) || number < 1) continue
    const id = provider === "codex" ? hash("codex", "session", digest(native)) : hash("claude", "session", native)
    const pr = hash("pr", host, repo, number)
    links.set(id, links.has(id) && links.get(id) !== pr ? null : pr)
  }
  return links
}

export function usageCosts(where, { groupBy = "actor", from, to } = {}) {
  const end = to === undefined ? Math.floor((where.now ?? Date.now()) / DAY) * DAY + DAY : dayStart(to) + DAY
  const start = from === undefined ? end - 30 * DAY : dayStart(from)
  if (start >= end) throw new Error("Choose an end date on or after the start date.")
  return collectWith(where, db => {
    const links = groupBy === "pr" ? pullRequests(where, hasher(db)) : null
    // SQLite skips the session_state join unless the report needs its project.
    const dimension = new Map([
      ["actor", "a.actor"], ["run", "a.run"], ["project", "s.project"], ["session", "e.session"], ["pr", "e.session"],
    ]).get(groupBy)
    const events = db.prepare(`
      SELECT e.source, e.name AS model, a.cost_usd AS costUsd, ${dimension ? dimension + "," : ""}
        e.input, e.cache_read AS cacheRead, e.cache_write AS cacheWrite, e.output
      FROM events e LEFT JOIN model_attribution a ON a.id = e.id LEFT JOIN session_state s ON s.id = e.session
      WHERE e.kind = 'model' AND e.ts >= ? AND e.ts < ?`)
    function* records() {
      for (const row of events.iterate(start, end)) {
        const { input, cacheRead, cacheWrite, output } = row
        row.tokens = { input, cacheRead, cacheWrite, output }
        if (links) row.pr = links.get(row.session)
        yield row
      }
    }
    return aggregateUsage(records(), { groupBy })
  })
}

async function auditCurrentSkills({ store, skillAuditor }, samples) {
  if (!isAbsolute(skillAuditor)) throw new Error("Use an absolute path for EVERYPLACE_SKILL_AUDITOR.")
  // The auditor is outside code, so its own messages could carry skill text or paths: only fixed text leaves this function.
  const failed = () => new Error("The skill auditor in EVERYPLACE_SKILL_AUDITOR failed. Its message is withheld. Fix the auditor or call without sampleSkills.")
  const { audit } = await import(pathToFileURL(skillAuditor).href).catch(() => { throw failed() })
  const results = []
  for (const name of new Set(samples.map(row => row.name))) {
    if (!SKILL_NAME.test(name) || name === "other") continue
    const path = `skills/${name}/SKILL.md`
    const file = join(store, path)
    if (!regularFile(store, path) || statSync(file).size > MAX_BODY) continue
    const text = readFileSync(file, "utf8")
    let audited
    try {
      audited = audit([{ path, text }])
    } catch {
      throw failed()
    }
    const { clauses, diagnostics, review } = audited
    const conflicts = diagnostics.filter(d => d.code === "logic.conflict").length
    results.push({ name, clauses, conflicts, review: review.total })
  }
  return results
}

function assess(row) {
  if (row.error) return "failed"
  if (row.read_error) return "read-failed"
  if (row.previous_kind === "skill" && row.previous === row.name && row.name !== "other") return "repeated"
  if (row.invocation_id) return "inferred"
  return row.end_ts == null ? "unconfirmed" : "completed"
}

export async function localUsage(where, { from, to, page, sampleSkills = false, skipCollect = false } = {}) {
  const start = from === undefined ? 0 : dayStart(from)
  const end = to === undefined ? Math.floor(Date.now() / DAY) * DAY + DAY : dayStart(to) + DAY
  if (start >= end) throw new Error("Choose an end date on or after the start date.")
  if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > 1_000_000))
    throw new Error("Choose a page between 1 and 1000000.")
  if (typeof sampleSkills !== "boolean") throw new Error("Use a boolean for sampleSkills.")
  const size = 50
  const range = { start, end, offset: ((page ?? 1) - 1) * size }
  const runQuery = (db) => {
    if (sampleSkills) return db.prepare(skillSamplesQuery).all(start, end, size + 1, range.offset)
    return {
      days: querySummary(db, { ...range, limit: page ? size + 1 : -1 }),
      events: queryRecent(db, page ? size + 1 : size, range),
    }
  }
  const result = skipCollect
    ? read(where.data, runQuery, sampleSkills ? [] : { days: [], events: [] })
    : await collectWith(where, runQuery)
  if (sampleSkills) {
    const visible = result.slice(0, size)
    return {
      ...(where.skillAuditor && { currentSkills: await auditCurrentSkills(where, visible) }),
      samples: visible.map(r => ({
        at: new Date(r.at).toISOString(), source: r.source, name: r.name, session: r.session,
        assessment: assess(r), error: r.error === 1, durationMs: r.dur, previous: r.previous, next: r.next,
      })),
      nextPage: result.length > size ? (page ?? 1) + 1 : null,
    }
  }
  const { days, events } = result
  if (!page) return { days, recent: events }
  const nextPage = days.length > size || events.length > size ? page + 1 : null
  return { days: days.slice(0, size), recent: events.slice(0, size), nextPage }
}
