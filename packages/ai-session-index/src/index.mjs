import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { hasT3, readT3, t3Environment, t3Home, threadLink } from "@everyplace/t3-threads"
import { scanT3, scanTranscripts, SEARCH_TOOL_LIMIT } from "./sources.mjs"

const hash = input => createHash("sha256").update(JSON.stringify(input)).digest("hex")
const revisionStamp = revision => Array.isArray(revision) && revision.every(value => typeof value === "number")
  ? `n:${revision.join(":")}`
  : hash(revision)

const ID_CACHE_MAX = 16_384

// Each project owns a separate database. A source change replaces all its turns
// in one transaction, including corrections and tool results that arrived later.
function refresh(db, project, home, env, idCache) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, stamp TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turns(
      id INTEGER PRIMARY KEY, origin TEXT NOT NULL REFERENCES inputs(id) ON DELETE CASCADE,
      source TEXT, session TEXT, turn TEXT, event TEXT, at INTEGER, tools TEXT
    );
    CREATE INDEX IF NOT EXISTS origins ON turns(origin);
    CREATE VIRTUAL TABLE IF NOT EXISTS prompts USING fts5(prompt, tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS forget AFTER DELETE ON turns BEGIN
      DELETE FROM prompts WHERE rowid = old.id;
    END;
    CREATE TABLE IF NOT EXISTS managed(digest TEXT PRIMARY KEY);
    -- Setting the same FTS5 option again would journal a write on every search.
    INSERT INTO prompts(prompts, rank) SELECT 'secure-delete', 1
      WHERE NOT EXISTS (SELECT 1 FROM prompts_config WHERE k = 'secure-delete' AND v = 1);
  `)
  const existing = new Map()
  for (const row of db.prepare("SELECT id, stamp FROM inputs").iterate()) existing.set(row.id, row.stamp)
  const removeInput = db.prepare("DELETE FROM inputs WHERE id = ?")
  const replace = db.prepare("INSERT OR REPLACE INTO inputs VALUES (?, ?)")
  const insert = db.prepare("INSERT INTO turns(origin, source, session, turn, event, at, tools) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const index = db.prepare("INSERT INTO prompts(rowid, prompt) VALUES (?, ?)")
  const projects = new Set([project])
  const dir = t3Home(env, home)
  const resolvedDir = resolve(dir)
  const environmentId = t3Environment(dir)
  // Retain a fingerprint for provider sessions seen in this project. A deleted
  // thread must not reappear via its native rollout when T3 goes offline.
  const providers = new Set()
  const known = new Set(db.prepare("SELECT digest FROM managed").all().map(row => row.digest))
  const remember = db.prepare("INSERT INTO managed VALUES (?)")
  function managed(session) {
    const digest = hash(session)
    if (known.has(digest)) return true
    if (!providers.has(session)) return false
    remember.run(digest)
    known.add(digest)
    return true
  }
  const inputId = (source, path) => {
    const key = source === "t3" ? `t3\0${resolvedDir}\0${environmentId}\0${path}` : `${source}\0${path}`
    let id = idCache.get(key)
    if (id !== undefined) return id
    id = hash(source === "t3" ? [source, resolvedDir, environmentId, path] : [source, path])
    if (idCache.size >= ID_CACHE_MAX) idCache.clear()
    idCache.set(key, id)
    return id
  }
  let skipped = 0
  const visit = source => (path, revision, read) => {
    const id = inputId(source, path)
    const next = revisionStamp(revision)
    if (existing.get(id) === next) {
      existing.delete(id)
      return
    }
    existing.delete(id)
    replace.run(id, next)
    try {
      const found = read(({ session, runId, eventId, at, actor, prompt, steps }) => {
        if (actor || !Number.isFinite(at) || typeof prompt !== "string" || !prompt.trim()) return
        if (source !== "t3" && managed(session)) return
        const tools = steps.slice(0, SEARCH_TOOL_LIMIT).map(({ server, tool, status }) => ({ server, tool, status }))
        const turn = runId ? JSON.parse(runId)[1] : eventId
        const row = insert.run(id, source, session, turn, eventId, at, JSON.stringify(tools))
        index.run(row.lastInsertRowid, prompt)
      })
      // A file moved between stat and open must not leave a stamp or its old prompts.
      if (found === false) removeInput.run(id)
    } catch (error) {
      // A damaged JSONL file must neither expose its previous contents nor
      // block searches of unrelated sessions. Retry it on the next scan.
      if (source === "t3" || (!(error instanceof SyntaxError) && error?.code !== "ERR_TRANSCRIPT_LINE_TOO_LARGE")) throw error
      removeInput.run(id)
      skipped++
    }
  }
  if (hasT3(dir)) {
    for (const { id } of readT3(dir, `SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
      FROM orchestration_v2_projection_provider_threads WHERE id IS NOT NULL`)) providers.add(id)
    // T3 may claim a session without touching its transcript.
    const claimed = []
    for (const { session } of db.prepare("SELECT DISTINCT session FROM turns WHERE source != 't3'").all())
      if (managed(session)) claimed.push(session)
    if (claimed.length)
      db.prepare("DELETE FROM turns WHERE source != 't3' AND session IN (SELECT value FROM json_each(?))").run(JSON.stringify(claimed))
    scanT3(home, projects, visit("t3"), { search: true, dir })
  }
  for (const source of ["claude", "codex"]) scanTranscripts(home, source, projects, visit(source), false, { search: true, env })
  for (const id of existing.keys()) removeInput.run(id)
  return { environmentId, skipped }
}

/** Bind the allowed folder once. Tool calls can only supply a literal query and result count. */
export function sessionSearch({ project, home = homedir(), env = process.env, cache = join(home, ".cache", "ai-session-index") }) {
  if (!project || !statSync(project).isDirectory()) throw new Error("Choose a project directory.")
  const root = resolve(project)
  const file = join(cache, hash(root) + ".sqlite")
  const idCache = new Map()
  return ({ query, limit = 10 }) => {
    if (typeof query !== "string" || !query.trim() || query.length > 256 || query.includes("\0"))
      throw new Error("Enter a search phrase of 1 to 256 characters.")
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("Use a limit from 1 to 50.")
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(file, { timeout: 5000 })
    try {
      if ((statSync(file).mode & 0o7777) !== 0o600) chmodSync(file, 0o600)
      db.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; BEGIN IMMEDIATE")
      const { environmentId, skipped } = refresh(db, root, home, env, idCache)
      const phrase = '"' + query.replaceAll('"', '""') + '"'
      // FTS5 reads the prompt to make a snippet. Only do that for hits we return.
      const snippet = db.prepare("SELECT snippet(prompts, 0, '', '', '…', 32) AS excerpt FROM prompts WHERE rowid = ? AND prompts MATCH ?")
      const rows = db.prepare(`
        SELECT turns.id, source, session, turn, event, at, tools
        FROM prompts JOIN turns ON turns.id = prompts.rowid
        WHERE prompts MATCH ?
        ORDER BY rank, at DESC, turns.id DESC
      `).iterate(phrase)
      const matches = []
      const seen = new Set()
      for (const { id, source, session, turn, event, at, tools } of rows) {
        const key = JSON.stringify([source, session, turn, source === "t3" ? event : null])
        if (seen.has(key)) continue
        seen.add(key)
        // Node binds numbers as REAL, but FTS5 needs an integer rowid alongside MATCH.
        const { excerpt } = snippet.get(BigInt(id), phrase)
        const link = source === "t3" ? threadLink({ environmentId, threadId: session }) : source + ":" + session
        matches.push({ source, link, turn, event, at, excerpt: excerpt.slice(0, 640), tools: JSON.parse(tools) })
        if (matches.length === limit) break
      }
      db.exec("COMMIT")
      return { matches, skipped }
    } finally {
      db.close()
    }
  }
}
