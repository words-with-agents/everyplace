import { createHash } from "node:crypto"
import { mkdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"
import { t3Database, t3Environment, t3Home, threadLink } from "@everyplace/t3-threads"
import { isLocked } from "./read.mjs"
import { scanT3, scanTranscripts, SEARCH_TOOL_LIMIT } from "./sources.mjs"

const hash = input => createHash("sha256").update(JSON.stringify(input)).digest("hex")
const revisionStamp = revision => Array.isArray(revision) && revision.every(value => typeof value === "number")
  ? `n:${revision.join(":")}`
  : hash(revision)

const ID_CACHE_MAX = 65_536
const IDLE_CLOSE_MS = 250

const NATIVE = "CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json, '$.nativeThreadRef.nativeId') END"
const ALL_NATIVE_IDS_SQL = `SELECT ${NATIVE} AS id FROM orchestration_v2_projection_provider_threads p WHERE (${NATIVE}) IS NOT NULL`
const MATCHING_NATIVE_IDS_SQL = `SELECT DISTINCT (${NATIVE}) AS id
  FROM orchestration_v2_projection_provider_threads p
  WHERE (${NATIVE}) IS NOT NULL AND (${NATIVE}) IN (SELECT value FROM json_each(?))`

// Reconcile inputs, turns and prompts against live sources on each scan.
// Keep managed digests indefinitely so deleted T3 threads stay suppressed.
const CACHE_TABLES = `
  CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, stamp TEXT NOT NULL, cursor TEXT);
  CREATE TABLE IF NOT EXISTS turns(
    id INTEGER PRIMARY KEY, origin TEXT NOT NULL REFERENCES inputs(id) ON DELETE CASCADE,
    source TEXT, session TEXT, turn TEXT, event TEXT, at INTEGER, tools TEXT, turn_offset INTEGER
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS prompts USING fts5(prompt, tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER IF NOT EXISTS forget AFTER DELETE ON turns BEGIN
    DELETE FROM prompts WHERE rowid = old.id;
  END;
  CREATE TABLE IF NOT EXISTS managed(digest TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS store_maintenance (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
`

const CACHE_INDEXES_AND_OPTIONS = `
  CREATE INDEX IF NOT EXISTS origins ON turns(origin);
  CREATE INDEX IF NOT EXISTS turns_origin_offset ON turns(origin, turn_offset);
  CREATE INDEX IF NOT EXISTS turns_non_t3_session ON turns(session) WHERE source != 't3';
  -- Setting the same FTS5 option again would journal a write on every search.
  INSERT INTO prompts(prompts, rank) SELECT 'secure-delete', 1
    WHERE NOT EXISTS (SELECT 1 FROM prompts_config WHERE k = 'secure-delete' AND v = 1);
`

const openHandles = new Set()
process.on("beforeExit", () => {
  for (const close of openHandles) close()
})

function fileStamp(path) {
  const st = statSync(path, { bigint: true, throwIfNoEntry: false })
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : null
}

function parseCursor(value) {
  if (!value) return null
  if (typeof value === "object") return value
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function isSchemaReady(db) {
  const tables = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('inputs', 'turns', 'prompts', 'managed', 'store_maintenance')",
  ).get().n
  if (tables !== 5) return false
  const idx = db.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND name IN ('turns_non_t3_session', 'turns_origin_offset')",
  ).get().n
  if (idx !== 2) return false
  if (!db.prepare("SELECT 1 FROM pragma_table_info('inputs') WHERE name = 'cursor'").get()) return false
  if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name = 'turn_offset'").get()) return false
  return Boolean(db.prepare("SELECT 1 FROM prompts_config WHERE k = 'secure-delete' AND v = 1").get())
}

function ensureSchema(db) {
  db.exec(CACHE_TABLES)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('inputs') WHERE name = 'cursor'").get()) {
    db.exec("ALTER TABLE inputs ADD COLUMN cursor TEXT")
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name = 'turn_offset'").get()) {
    db.exec("ALTER TABLE turns ADD COLUMN turn_offset INTEGER")
  }
  db.exec(CACHE_INDEXES_AND_OPTIONS)
  db.prepare("INSERT OR IGNORE INTO store_maintenance VALUES ('main', ?)").run(Date.now())
}

function prepareCacheStatements(db) {
  return {
    dataVersion: db.prepare("PRAGMA data_version"),
    selectInputs: db.prepare("SELECT id, stamp, cursor FROM inputs"),
    selectManaged: db.prepare("SELECT digest FROM managed"),
    selectNonT3Sessions: db.prepare("SELECT DISTINCT session FROM turns WHERE source != 't3'"),
    removeInput: db.prepare("DELETE FROM inputs WHERE id = ?"),
    replaceInput: db.prepare("INSERT OR REPLACE INTO inputs(id, stamp, cursor) VALUES (?, ?, ?)"),
    updateInput: db.prepare("UPDATE inputs SET stamp = ?, cursor = ? WHERE id = ?"),
    updateCursor: db.prepare("UPDATE inputs SET cursor = ? WHERE id = ?"),
    deleteTurnsFromOffset: db.prepare("DELETE FROM turns WHERE origin = ? AND turn_offset >= ?"),
    insertTurn: db.prepare("INSERT INTO turns(origin, source, session, turn, event, at, tools, turn_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
    insertPrompt: db.prepare("INSERT INTO prompts(rowid, prompt) VALUES (?, ?)"),
    rememberManaged: db.prepare("INSERT OR IGNORE INTO managed VALUES (?)"),
    deleteClaimedTurns: db.prepare("DELETE FROM turns WHERE source != 't3' AND session IN (SELECT value FROM json_each(?))"),
    snippet: db.prepare("SELECT snippet(prompts, 0, '', '', '…', 32) AS excerpt FROM prompts WHERE rowid = ? AND prompts MATCH ?"),
    search: db.prepare(`
      SELECT turns.id, source, session, turn, event, at, tools
      FROM prompts JOIN turns ON turns.id = prompts.rowid
      WHERE prompts MATCH ?
      ORDER BY rank, at DESC, turns.id DESC
    `),
  }
}

/** The transcript cannot be opened or parsed, so only its own prompts leave the index. */
function isDamaged(error) {
  return error instanceof SyntaxError || error?.code === "ERR_TRANSCRIPT_LINE_TOO_LARGE" || isLocked(error)
}

/** Bind the allowed folder once. Tool calls can only supply a literal query and result count. */
export function sessionSearch({ project, home = homedir(), env = process.env, cache = join(home, ".cache", "ai-session-index") }) {
  if (!project || !statSync(project).isDirectory()) throw new Error("Choose a project directory.")
  const root = resolve(project)
  const file = join(cache, hash(root) + ".sqlite")
  const idCache = new Map()

  let cacheConn = null
  let t3Conn = null
  let lastT3 = null

  function closeCacheConn() {
    if (!cacheConn) return
    const conn = cacheConn
    cacheConn = null
    if (conn.timer) clearTimeout(conn.timer)
    openHandles.delete(conn.close)
    try {
      conn.db.close()
    } catch {
      // Already closed.
    }
  }

  function closeT3Conn() {
    if (!t3Conn) return
    const conn = t3Conn
    t3Conn = null
    lastT3 = null
    if (conn.timer) clearTimeout(conn.timer)
    openHandles.delete(conn.close)
    try {
      conn.db.close()
    } catch {
      // Already closed.
    }
  }

  function acquireCacheConn() {
    if (cacheConn) {
      if (cacheConn.timer) {
        clearTimeout(cacheConn.timer)
        cacheConn.timer = null
      }
      const st = statSync(file, { bigint: true, throwIfNoEntry: false })
      if (st && st.dev === cacheConn.dev && st.ino === cacheConn.ino) {
        const version = cacheConn.dataVersionStmt.get().data_version
        const intact = cacheConn.schemaReady && cacheConn.dataVersion === version && cacheConn.t3Stamps !== null
        if (!intact) {
          cacheConn.schemaReady = false
          cacheConn.t3Stamps = null
          cacheConn.transcriptStamps = null
          cacheConn.managed = null
          cacheConn.stmts = null
          lastT3 = null
        }
        return { conn: cacheConn, intact }
      }
      closeCacheConn()
      lastT3 = null
    }
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    const db = openLocalStore(file, { wal: false })
    try {
      const st = statSync(file, { bigint: true })
      db.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON")
      const schemaReady = isSchemaReady(db)
      if (schemaReady) maintain(db, { budgets: [] })
      const dataVersionStmt = db.prepare("PRAGMA data_version")
      const conn = {
        db,
        dev: st.dev,
        ino: st.ino,
        timer: null,
        close: () => { if (cacheConn === conn) closeCacheConn() },
        dataVersionStmt,
        schemaReady,
        dataVersion: null,
        t3Stamps: null,
        transcriptStamps: null,
        managed: null,
        stmts: schemaReady ? prepareCacheStatements(db) : null,
      }
      openHandles.add(conn.close)
      cacheConn = conn
      return { conn, intact: false }
    } catch (error) {
      try {
        db.close()
      } catch {
        // Ignore cleanup errors.
      }
      throw error
    }
  }

  function releaseCacheConn(conn) {
    if (cacheConn !== conn) return
    if (conn.timer) clearTimeout(conn.timer)
    conn.timer = setTimeout(conn.close, IDLE_CLOSE_MS)
    conn.timer.unref()
  }

  function acquireT3State(dir, cacheIntact) {
    const resolvedDir = resolve(dir)
    const dbPath = t3Database(dir)
    const dbStat = statSync(dbPath, { bigint: true, throwIfNoEntry: false })
    if (!dbStat) {
      closeT3Conn()
      return { exists: false, unchanged: false, db: null, resolvedDir, environmentId: t3Environment(dir) }
    }
    const walStat = statSync(dbPath + "-wal", { bigint: true, throwIfNoEntry: false })
    const walStamp = walStat && walStat.size > 0n ? `${walStat.dev}:${walStat.ino}:${walStat.size}:${walStat.mtimeNs}` : ""
    const dbStamp = `${dbStat.dev}:${dbStat.ino}:${dbStat.size}:${dbStat.mtimeNs}|${walStamp}`
    const envStamp = fileStamp(join(dir, "userdata", "environment-id"))

    let reused = false
    if (t3Conn) {
      if (t3Conn.timer) {
        clearTimeout(t3Conn.timer)
        t3Conn.timer = null
      }
      if (t3Conn.path === dbPath && t3Conn.dev === dbStat.dev && t3Conn.ino === dbStat.ino) {
        reused = true
      } else {
        closeT3Conn()
      }
    }
    if (!reused) {
      const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 })
      let dataVersionStmt
      try {
        dataVersionStmt = db.prepare("PRAGMA data_version")
      } catch (error) {
        db.close()
        throw error
      }
      const conn = {
        db,
        path: dbPath,
        dev: dbStat.dev,
        ino: dbStat.ino,
        timer: null,
        close: () => { if (t3Conn === conn) closeT3Conn() },
        dataVersionStmt,
      }
      openHandles.add(conn.close)
      t3Conn = conn
    }
    const dataVersion = t3Conn.dataVersionStmt.get().data_version
    const unchanged = reused
      && cacheIntact
      && lastT3 !== null
      && lastT3.dir === resolvedDir
      && lastT3.dbPath === dbPath
      && lastT3.dbStamp === dbStamp
      && lastT3.envStamp === envStamp
      && lastT3.dataVersion === dataVersion

    const environmentId = unchanged ? lastT3.environmentId : t3Environment(dir)
    return {
      exists: true,
      unchanged,
      db: t3Conn.db,
      resolvedDir,
      dbPath,
      dbStamp,
      envStamp,
      dataVersion,
      environmentId,
    }
  }

  function releaseT3Conn(conn) {
    if (!conn || t3Conn !== conn) return
    if (conn.timer) clearTimeout(conn.timer)
    conn.timer = setTimeout(conn.close, IDLE_CLOSE_MS)
    conn.timer.unref()
  }

  return ({ query, limit = 10 }) => {
    if (typeof query !== "string" || !query.trim() || query.length > 256 || query.includes("\0"))
      throw new Error("Enter a search phrase of 1 to 256 characters.")
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Use a limit from 1 to 50.")

    const { conn, intact } = acquireCacheConn()
    const db = conn.db
    let inWriteTx = false
    let failed = false

    const ensureWrite = () => {
      if (inWriteTx) return
      db.exec("BEGIN IMMEDIATE")
      inWriteTx = true
      if (!conn.schemaReady) {
        ensureSchema(db)
        conn.schemaReady = true
        conn.stmts ??= prepareCacheStatements(db)
      }
    }

    try {
      const dir = t3Home(env, home)
      const t3 = acquireT3State(dir, intact)
      if (!conn.schemaReady) {
        if (isSchemaReady(db)) {
          conn.schemaReady = true
          conn.stmts ??= prepareCacheStatements(db)
        } else {
          ensureWrite()
        }
      }
      const stmts = conn.stmts
      const projects = new Set([root])
      const resolvedDir = t3.resolvedDir
      const environmentId = t3.environmentId

      const inputId = (source, path) => {
        const key = source === "t3" ? `t3\0${resolvedDir}\0${environmentId}\0${path}` : `${source}\0${path}`
        let id = idCache.get(key)
        if (id !== undefined) return id
        id = hash(source === "t3" ? [source, resolvedDir, environmentId, path] : [source, path])
        if (idCache.size >= ID_CACHE_MAX) idCache.clear()
        idCache.set(key, id)
        return id
      }

      const known = intact && conn.managed
        ? conn.managed
        : new Set(stmts.selectManaged.all().map(row => row.digest))

      let loadedProviders = t3.unchanged ? lastT3.providers : null
      function managed(session) {
        const digest = hash(session)
        if (known.has(digest)) return true
        if (!t3.exists) return false
        if (loadedProviders === null) {
          loadedProviders = new Set()
          for (const row of t3.db.prepare(ALL_NATIVE_IDS_SQL).iterate()) loadedProviders.add(row.id)
          if (t3.unchanged && lastT3) lastT3.providers = loadedProviders
        }
        if (!loadedProviders.has(session)) return false
        ensureWrite()
        stmts.rememberManaged.run(digest)
        known.add(digest)
        return true
      }

      let skipped = 0

      function runTranscript(source, id, next, prevCursor, read) {
        let mode = null
        const recordTurn = ({ session, runId, eventId, at, actor, prompt, steps, turnOffset }) => {
          if (actor || !Number.isFinite(at) || typeof prompt !== "string" || !prompt.trim()) return
          if (managed(session)) return
          const tools = steps.slice(0, SEARCH_TOOL_LIMIT).map(({ server, tool, status }) => ({ server, tool, status }))
          const turn = runId ? JSON.parse(runId)[1] : eventId
          const row = stmts.insertTurn.run(id, source, session, turn, eventId, at, JSON.stringify(tools), turnOffset ?? null)
          stmts.insertPrompt.run(row.lastInsertRowid, prompt)
        }
        const result = read(recordTurn, {
          cursor: prevCursor,
          onResume(offset) {
            mode = "resume"
            stmts.deleteTurnsFromOffset.run(id, offset)
          },
          onFull() {
            mode = "full"
            stmts.replaceInput.run(id, next, null)
          },
          onSkip() {
            mode = "skip"
          },
        })
        if (result === false) {
          stmts.removeInput.run(id)
          return { removed: true, cursor: null }
        }
        const nextCursor = result?.cursor ?? null
        const cursorJson = nextCursor ? JSON.stringify(nextCursor) : null
        if (mode === "resume" || mode === "skip") {
          stmts.updateInput.run(next, cursorJson, id)
        } else if (mode === "full") {
          if (cursorJson !== null) stmts.updateCursor.run(cursorJson, id)
        } else {
          stmts.replaceInput.run(id, next, cursorJson)
        }
        return { removed: false, cursor: nextCursor }
      }

      if (intact && t3.unchanged) {
        const existingTranscripts = conn.transcriptStamps
        const seenTranscripts = new Set()
        const visitTranscript = source => (path, revision, read) => {
          const id = inputId(source, path)
          const next = revisionStamp(revision)
          const prev = existingTranscripts.get(id)
          if (prev?.stamp === next) {
            seenTranscripts.add(id)
            return
          }
          ensureWrite()
          try {
            const { removed, cursor } = runTranscript(source, id, next, parseCursor(prev?.cursor), read)
            if (removed) {
              existingTranscripts.delete(id)
            } else {
              existingTranscripts.set(id, { stamp: next, cursor })
              seenTranscripts.add(id)
            }
          } catch (error) {
            if (!isDamaged(error)) throw error
            stmts.removeInput.run(id)
            existingTranscripts.delete(id)
            skipped++
          }
        }
        for (const source of ["claude", "codex"]) scanTranscripts(home, source, projects, visitTranscript(source), false, { search: true, env, onLocked: () => skipped++ })
        if (seenTranscripts.size !== existingTranscripts.size) {
          for (const id of existingTranscripts.keys()) {
            if (!seenTranscripts.has(id)) {
              ensureWrite()
              stmts.removeInput.run(id)
              existingTranscripts.delete(id)
            }
          }
        }
      } else {
        const existing = new Map()
        for (const row of stmts.selectInputs.iterate()) existing.set(row.id, { stamp: row.stamp, cursor: row.cursor })
        const nextT3Stamps = new Map()
        const nextTranscriptStamps = new Map()
        const visit = source => (path, revision, read) => {
          const id = inputId(source, path)
          const next = revisionStamp(revision)
          const prev = existing.get(id)
          if (prev?.stamp === next) {
            existing.delete(id)
            if (source === "t3") nextT3Stamps.set(id, next)
            else nextTranscriptStamps.set(id, prev)
            return
          }
          existing.delete(id)
          ensureWrite()
          if (source === "t3") {
            stmts.replaceInput.run(id, next, null)
            const found = read(({ session, runId, eventId, at, actor, prompt, steps }) => {
              if (actor || !Number.isFinite(at) || typeof prompt !== "string" || !prompt.trim()) return
              const tools = steps.slice(0, SEARCH_TOOL_LIMIT).map(({ server, tool, status }) => ({ server, tool, status }))
              const turn = runId ? JSON.parse(runId)[1] : eventId
              const row = stmts.insertTurn.run(id, source, session, turn, eventId, at, JSON.stringify(tools), null)
              stmts.insertPrompt.run(row.lastInsertRowid, prompt)
            })
            if (found === false) stmts.removeInput.run(id)
            else nextT3Stamps.set(id, next)
            return
          }
          try {
            const { removed, cursor } = runTranscript(source, id, next, parseCursor(prev?.cursor), read)
            // A file moved between stat and open must not leave a stamp or its old prompts.
            if (!removed) nextTranscriptStamps.set(id, { stamp: next, cursor })
          } catch (error) {
            // A damaged JSONL file must neither expose its previous contents nor
            // block searches of unrelated sessions. Retry it on the next scan.
            if (!isDamaged(error)) throw error
            stmts.removeInput.run(id)
            skipped++
          }
        }
        if (t3.exists) {
          // T3 may claim a session without touching its transcript.
          const nonT3Sessions = stmts.selectNonT3Sessions.all()
          if (nonT3Sessions.length) {
            const claimed = []
            const unchecked = []
            for (const { session } of nonT3Sessions) {
              if (known.has(hash(session))) claimed.push(session)
              else unchecked.push(session)
            }
            if (unchecked.length) {
              for (const { id } of t3.db.prepare(MATCHING_NATIVE_IDS_SQL).all(JSON.stringify(unchecked))) {
                const digest = hash(id)
                ensureWrite()
                stmts.rememberManaged.run(digest)
                known.add(digest)
                claimed.push(id)
              }
            }
            if (claimed.length) {
              ensureWrite()
              stmts.deleteClaimedTurns.run(JSON.stringify(claimed))
            }
          }
          scanT3(home, projects, visit("t3"), { search: true, dir, db: t3.db })
          lastT3 = {
            dir: resolvedDir,
            dbPath: t3.dbPath,
            environmentId,
            envStamp: t3.envStamp,
            dbStamp: t3.dbStamp,
            dataVersion: t3.dataVersion,
            providers: loadedProviders,
          }
        } else {
          lastT3 = null
        }
        for (const source of ["claude", "codex"]) scanTranscripts(home, source, projects, visit(source), false, { search: true, env, onLocked: () => skipped++ })
        for (const id of existing.keys()) {
          ensureWrite()
          stmts.removeInput.run(id)
        }
        conn.t3Stamps = nextT3Stamps
        conn.transcriptStamps = nextTranscriptStamps
        conn.managed = known
      }

      const phrase = '"' + query.replaceAll('"', '""') + '"'
      // FTS5 reads the prompt to make a snippet. Only do that for hits we return.
      const rows = stmts.search.iterate(phrase)
      const matches = []
      const seen = new Set()
      for (const { id, source, session, turn, event, at, tools } of rows) {
        const key = JSON.stringify([source, session, turn, source === "t3" ? event : null])
        if (seen.has(key)) continue
        seen.add(key)
        // Node binds numbers as REAL, but FTS5 needs an integer rowid alongside MATCH.
        const { excerpt } = stmts.snippet.get(BigInt(id), phrase)
        const link = source === "t3" ? threadLink({ environmentId, threadId: session }) : source + ":" + session
        // A snippet with a very long word can be huge, and V8 keeps all of it alive while a slice
        // is in use. A UTF-16 buffer forces a copy and preserves lone surrogates.
        const short = excerpt.slice(0, 640)
        const text = excerpt.length > 4096 ? Buffer.from(short, "utf16le").toString("utf16le") : short
        matches.push({ source, link, turn, event, at, excerpt: text, tools: JSON.parse(tools) })
        if (matches.length === limit) break
      }
      if (inWriteTx) {
        db.exec("COMMIT")
        inWriteTx = false
      }
      conn.dataVersion = conn.dataVersionStmt.get().data_version
      return { matches, skipped }
    } catch (error) {
      failed = true
      if (inWriteTx) {
        try {
          db.exec("ROLLBACK")
        } catch {
          // Ignore rollback cleanup errors.
        }
      }
      conn.t3Stamps = null
      conn.transcriptStamps = null
      conn.managed = null
      conn.dataVersion = null
      lastT3 = null
      if (error?.code?.startsWith?.("ERR_SQLITE")) closeCacheConn()
      throw error
    } finally {
      if (!failed) releaseCacheConn(conn)
      else if (cacheConn === conn) releaseCacheConn(conn)
      releaseT3Conn(t3Conn)
    }
  }
}
