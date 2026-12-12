import { statSync } from "node:fs"
import { join } from "node:path"
import { initLogger, log } from "evlog"
import { claudeLine, codexLine, digest, proxyLine } from "./parse.mjs"
import { readNew, walk } from "./read.mjs"
import { DAY, RETAIN_DAYS, hasher, open, prune, recentQuery, summaryQuery, writer } from "./store.mjs"

const SOURCES = [
  { parse: claudeLine, root: (home) => join(home, ".claude", "projects"), match: /\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: proxyLine, root: (_home, data) => join(data, "usage", "inbox"), match: /\.jsonl$/, depth: 0 },
]
const ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const SAFE_REDACTION = { builtins: ["bearer", "apiKeys", "privateKey", "urlPassword", "jwt", "email"] }

export async function collect({ home, data, now = Date.now() }) {
  const oldest = (Math.floor(now / DAY) - RETAIN_DAYS + 1) * DAY
  const db = open(data)
  const hash = hasher(db)
  const write = writer(db)
  const stats = { files: 0, lines: 0, records: 0 }
  let batch = []
  let sanitized
  initLogger({
    env: { service: "loadout-usage", environment: "local" },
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
    for (const record of sanitized) write(record)
    stats.records += sanitized.length
    batch = []
  }

  const sessions = new Map()
  function emit({ key, session, ...record }) {
    const at = record.ts ?? record.endTs
    if (at < oldest || at > now + 300_000) return
    if (record.kind === "session") {
      const sid = hash(record.source, "session", session)
      const current = sessions.get(sid)
      if (current) {
        current.ts = Math.min(current.ts, record.ts)
        current.endTs = Math.max(current.endTs, record.endTs)
        return
      }
      sessions.set(sid, record)
      return
    }
    const sid = session ? hash(record.source, "session", session) : null
    batch.push({ ...record, id: hash(record.source, sid, "call", key), session: sid })
    if (batch.length >= 128) flush()
  }

  try {
    db.exec("BEGIN IMMEDIATE")
    const getCursor = db.prepare("SELECT cursor FROM files WHERE id = ?")
    const putCursor = db.prepare("INSERT OR REPLACE INTO files (id, cursor, mtime) VALUES (?, ?, ?)")
    for (const source of SOURCES) {
      for (const path of walk(source.root(home, data), source.match, source.depth)) {
        const stat = statSync(path, { throwIfNoEntry: false })
        if (!stat || stat.mtimeMs < oldest) continue
        const id = hash("file", path)
        const row = getCursor.get(id)
        const cursor = row && JSON.parse(row.cursor)
        const rollout = source.parse === codexLine && ROLLOUT_ID.exec(path)?.[1]
        const next = readNew(path, stat, cursor, (line, ctx) => {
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
    db.prepare("DELETE FROM files WHERE mtime < ?").run(oldest)
    prune(db, oldest)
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

export function summary(data, { now = Date.now() } = {}) {
  const end = Math.floor(now / DAY) * DAY + DAY
  return read(data, (db) => db.prepare(summaryQuery).all(end - RETAIN_DAYS * DAY, end).map((r) => ({ ...r })))
}

export function recent(data, limit = 50) {
  return read(data, (db) =>
    db.prepare(recentQuery).all(Math.max(1, Math.min(1000, Math.floor(limit) || 50))).map((r) => ({
      at: new Date(r.at).toISOString(), source: r.source, kind: r.kind, name: r.name, server: r.server ?? "",
      session: r.session, durationMs: r.dur ?? null, error: r.error === 1,
    })),
  )
}
