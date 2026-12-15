import { readFileSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { MAX_BODY, regularFile, SKILL_NAME } from "../files.mjs"
import { initLogger, log } from "evlog"
import { claudeLine, codexLine, digest, label, proxyLine } from "./parse.mjs"
import { readNew, walk } from "./read.mjs"
import { DAY, hasher, open, recentQuery, skillSamplesQuery, summaryQuery, tokensQuery, writer } from "./store.mjs"

const SOURCES = [
  { parse: claudeLine, root: (home) => join(home, ".claude", "projects"), match: /\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "archived_sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: proxyLine, root: (_home, data) => join(data, "usage", "inbox"), match: /\.jsonl$/, depth: 0 },
]
const ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const CODEX_CURSOR_VERSION = 2
const SAFE_REDACTION = { builtins: ["bearer", "apiKeys", "privateKey", "urlPassword", "jwt", "email"] }

export async function collect({ home, data, now = Date.now() }) {
  const db = open(data)
  const hash = hasher(db)
  const write = writer(db)
  const stats = { files: 0, lines: 0, records: 0 }
  let batch = []
  let sanitized
  initLogger({
    env: { service: "everyplace-usage", environment: "local" },
    silent: true,
    pretty: false,
    redact: SAFE_REDACTION,
    drain: ({ event }) => { sanitized = event.usage },
  })

  function flush() {
    if (!batch.length) return
    sanitized = undefined
    log.info({ usage: batch })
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

  const sessions = new Map()
  function emit({ key, invocationKey, session, ...record }) {
    const at = record.ts ?? record.endTs
    if (at < 0 || at > now + 300_000) return
    if (record.kind === "session") {
      const sid = hash(record.source, "session", session)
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
    const sid = session ? hash(record.source, "session", session) : null
    batch.push({
      ...record, id: hash(record.source, sid, "call", key), session: sid,
      invocationId: invocationKey ? hash(record.source, sid, "call", invocationKey) : null,
    })
    if (batch.length >= 128) flush()
  }

  try {
    db.exec("BEGIN IMMEDIATE")
    const getCursor = db.prepare("SELECT cursor FROM files WHERE id = ?")
    const putCursor = db.prepare("INSERT OR REPLACE INTO files (id, cursor, mtime) VALUES (?, ?, ?)")
    for (const source of SOURCES) {
      for (const path of walk(source.root(home, data), source.match, source.depth)) {
        const stat = statSync(path, { throwIfNoEntry: false })
        if (!stat) continue
        const id = hash("file", path)
        const row = getCursor.get(id)
        const cursor = row && JSON.parse(row.cursor)
        const codex = source.parse === codexLine
        const rollout = codex && ROLLOUT_ID.exec(path)?.[1]
        const resume = !codex || cursor?.parserVersion === CODEX_CURSOR_VERSION ? cursor : undefined
        const next = readNew(path, stat, resume, (line, ctx) => {
          stats.lines++
          if (!ctx.session && rollout) ctx.session = digest(rollout)
          let o
          try {
            o = JSON.parse(line)
          } catch {
            return
          }
          if (o && typeof o === "object") source.parse(o, ctx, emit)
        })
        if (!next) continue
        for (const [sid, record] of sessions) {
          batch.push({ ...record, id: sid, session: sid })
          if (batch.length >= 128) flush()
        }
        sessions.clear()
        if (codex) next.parserVersion = CODEX_CURSOR_VERSION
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
    return stats
  } finally {
    db.close()
  }
}

const read = (data, fn) => {
  const db = open(data, { create: false })
  if (!db) return []
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

export function summary(data, { now = Date.now(), start = 0, end = Math.floor(now / DAY) * DAY + DAY, limit = -1, offset = 0 } = {}) {
  return read(data, (db) => db.prepare(summaryQuery).all(start, end, limit, offset).map((r) => ({ ...r })))
}

export function tokenSummary(data, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY } = {}) {
  return read(data, (db) => db.prepare(tokensQuery).all(start, end).map((r) => ({ ...r })))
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
  const models = tokenSummary(data, range).map(({ calls, input, cacheRead, cacheWrite, output, ...row }) => ({
    ...row, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
  }))
  return [...summary(data, range), ...models]
}

export function recent(data, limit = 50, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY, offset = 0 } = {}) {
  return read(data, (db) =>
    db.prepare(recentQuery).all(start, end, Math.max(1, Math.min(1000, Math.floor(limit) || 50)), offset).map((r) => ({
      at: new Date(r.at).toISOString(), source: r.source, kind: r.kind, name: r.name, server: r.server ?? "",
      session: r.session, durationMs: r.dur ?? null, error: r.error === 1,
    })),
  )
}

function dayStart(value) {
  const ms = Date.parse(value)
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value)
    throw new Error("Use a UTC date in YYYY-MM-DD format.")
  return ms
}

async function auditCurrentSkills({ store, skillAuditor }, samples) {
  if (!isAbsolute(skillAuditor)) throw new Error("Use an absolute path for EVERYPLACE_SKILL_AUDITOR.")
  const { audit } = await import(pathToFileURL(skillAuditor).href)
  const results = []
  for (const name of new Set(samples.map(row => row.name))) {
    if (!SKILL_NAME.test(name) || name === "other") continue
    const path = `skills/${name}/SKILL.md`
    const file = join(store, path)
    if (!regularFile(store, path) || statSync(file).size > MAX_BODY) continue
    const { clauses, diagnostics, review } = audit([{ path, text: readFileSync(file, "utf8") }])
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

export async function localUsage(where, { from, to, page, sampleSkills = false } = {}) {
  const start = from === undefined ? 0 : dayStart(from)
  const end = to === undefined ? Math.floor(Date.now() / DAY) * DAY + DAY : dayStart(to) + DAY
  if (start >= end) throw new Error("Choose an end date on or after the start date.")
  if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > 1_000_000))
    throw new Error("Choose a page between 1 and 1000000.")
  if (typeof sampleSkills !== "boolean") throw new Error("Use a boolean for sampleSkills.")
  await collect(where)
  const size = 50
  const range = { start, end, offset: ((page ?? 1) - 1) * size }
  if (sampleSkills) {
    const samples = read(where.data, db => db.prepare(skillSamplesQuery).all(start, end, size + 1, range.offset))
    const visible = samples.slice(0, size)
    return {
      ...(where.skillAuditor && { currentSkills: await auditCurrentSkills(where, visible) }),
      samples: visible.map(r => ({
        at: new Date(r.at).toISOString(), source: r.source, name: r.name, session: r.session,
        assessment: assess(r), error: r.error === 1, durationMs: r.dur, previous: r.previous, next: r.next,
      })),
      nextPage: samples.length > size ? (page ?? 1) + 1 : null,
    }
  }
  const days = summary(where.data, { ...range, limit: page ? size + 1 : -1 })
  const events = recent(where.data, page ? size + 1 : size, range)
  if (!page) return { days, recent: events }
  const nextPage = days.length > size || events.length > size ? page + 1 : null
  return { days: days.slice(0, size), recent: events.slice(0, size), nextPage }
}
