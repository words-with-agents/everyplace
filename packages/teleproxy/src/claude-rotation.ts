import fs, { lstatSync, readFileSync, statSync } from "node:fs"
import fsp from "node:fs/promises"
import { join } from "node:path"
import { maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { claudeModels, fallbackRules, type ClaudeFallbackRule, type ClaudeModel } from "./claude-fallback.ts"
import { hash } from "./claude-launch.mjs"
import { claudeProfiles, hasClaudeRegistration, type ClaudeProfile } from "./claude.ts"
import { actorCaller, backAt, modelFamily, remaining, type Caller, type Candidate, type Router } from "./routing.ts"
import { isFreshMs, isFreshStat, wallClockNs } from "./subscriptions.ts"

export interface ClaudeSelection {
  client?: "sdk" | "cli"
  key?: string
  /** Optional raw session UUID over local control.sock for direct transcript probing; never persisted or logged. */
  sessionId?: string
  model?: string
  directory?: string
  interactiveDirectory?: string
  resume?: boolean
  canHandoff?: boolean
  handoff?: boolean
  probe?: boolean
  registration?: string
  reset?: number
  rateLimitType?: "five_hour" | "seven_day"
  event?: "started" | "limited"
  caller?: Caller
  /** The launcher's `WHOACTED_ACTOR`, as is. The service reads it. */
  actor?: string
  hints?: { ci: boolean, terminal: boolean, stream: boolean }
}

export interface ClaudeSelectionResult {
  fallbackModel?: string
  subagentModel?: string
  name?: string
  registration?: string
  transcript?: string
  limited?: boolean
  error?: string
  message?: string
}

const STORE_IDLE_MS = 60_000
const MAINTAIN_INTERVAL_MS = 60 * 60_000
// selections is state (one row per profile) and needs no limit. A cooldown that ended a week ago blocks nothing.
// owners, continuations and handoffs carry no timestamp, so they keep the newest rows: a live session is always among them.
const COOLDOWN_KEEP_MS = 7 * 86_400_000
const SESSION_ROWS = 10_000
const rotationBudgets = (now: number) => [
  { table: "cooldowns", column: "cooldown", before: now - COOLDOWN_KEEP_MS },
  { table: "model_cooldowns", column: "cooldown", before: now - COOLDOWN_KEEP_MS },
  { table: "owners", keep: SESSION_ROWS },
  { table: "continuations", keep: SESSION_ROWS },
  { table: "handoffs", keep: SESSION_ROWS },
]
const SESSION_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const UUID_JSONL = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i
const FOLDER_SCAN_CONCURRENCY = 16

function directSessionId(sessionId: unknown, key: string | undefined): string | undefined {
  if (typeof sessionId !== "string" || !key || !SESSION_UUID.test(sessionId)) return undefined
  return hash("session", sessionId) === key ? sessionId : undefined
}

interface FolderIndex {
  path: string
  ino: number
  mtimeMs: number
  ctimeMs: number
  scannedAt: number
  files?: Map<string, string>
}

interface HomeTranscriptIndex {
  ino: number
  mtimeMs: number
  ctimeMs: number
  scannedAt: number
  homes: Set<string>
  folders: Map<string, FolderIndex>
  byKey: Map<string, string | Set<string>>
}

interface RotationStore {
  dir: string
  path: string
  ino: number
  db: DatabaseSync
  closed: boolean
  idleTimer?: NodeJS.Timeout
  bind: StatementSync
  limit: StatementSync
  limitModel: StatementSync
  clearKnownCooldown: StatementSync
  clearKnownModelCooldown: StatementSync
  remember: StatementSync
  continuation: StatementSync
  owner: StatementSync
  handoff: StatementSync
  states: StatementSync
  recordHandoff: StatementSync
  recordSelection: StatementSync
  idleStmt: StatementSync
  activeCooldowns: StatementSync
  activeModelCooldowns: StatementSync
  dataVersionStmt: StatementSync
  maintainedAt: number
  dataVersion: number
}

type CachedFile<T> = {
  ino: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  scannedAtNs: bigint
  value: T
}

interface RootScanState {
  running: Promise<void>
  next?: {
    homes: Set<string>
    promise: Promise<HomeTranscriptIndex | undefined>
  }
}

const transcriptIndex = new Map<string, HomeTranscriptIndex>()
const homeToRealRoot = new Map<string, string>()
const activeScans = new Map<string, RootScanState>()
const stores = new Map<string, RotationStore>()
const settingsCache = new Map<string, CachedFile<string | undefined>>()
const fallbackCache = new Map<string, CachedFile<ClaudeFallbackRule[]>>()

function addKeyEntry(byKey: Map<string, string | Set<string>>, key: string, rel: string) {
  const existing = byKey.get(key)
  if (existing === undefined) {
    byKey.set(key, rel)
  } else if (typeof existing === "string") {
    if (existing !== rel) byKey.set(key, new Set([existing, rel]))
  } else {
    existing.add(rel)
  }
}

function removeKeyEntry(byKey: Map<string, string | Set<string>>, key: string, rel: string) {
  const existing = byKey.get(key)
  if (existing === undefined) return
  if (typeof existing === "string") {
    if (existing === rel) byKey.delete(key)
  } else {
    existing.delete(rel)
    if (existing.size === 0) byKey.delete(key)
    else if (existing.size === 1) byKey.set(key, existing.values().next().value!)
  }
}

function removeFolderEntries(byKey: Map<string, string | Set<string>>, name: string, folder: FolderIndex) {
  if (!folder.files) return
  for (const [file, key] of folder.files) removeKeyEntry(byKey, key, join(name, file))
}

function removeFolderIndex(index: HomeTranscriptIndex, name: string, prev: FolderIndex) {
  removeFolderEntries(index.byKey, name, prev)
  index.folders.delete(name)
}

function updateFolderIndex(
  index: HomeTranscriptIndex,
  name: string,
  prev: FolderIndex,
  stat: { ino: number, mtimeMs: number, ctimeMs: number },
  scannedAt: number,
  fileNames: string[],
) {
  const prevFiles = prev.files
  let nextFiles: Map<string, string> | undefined
  let retained = 0
  for (const file of fileNames) {
    const existingKey = prevFiles?.get(file)
    if (existingKey !== undefined) {
      if (nextFiles?.has(file)) continue
      nextFiles ??= new Map()
      nextFiles.set(file, existingKey)
      retained++
      continue
    }
    if (!UUID_JSONL.test(file)) continue
    if (nextFiles?.has(file)) continue
    const key = hash("session", file.slice(0, -6))
    nextFiles ??= new Map()
    nextFiles.set(file, key)
    addKeyEntry(index.byKey, key, join(name, file))
  }
  if (prevFiles && retained < prevFiles.size) {
    for (const [file, key] of prevFiles) {
      if (!nextFiles?.has(file)) removeKeyEntry(index.byKey, key, join(name, file))
    }
  }
  index.folders.set(name, {
    path: prev.path,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    scannedAt,
    files: nextFiles,
  })
}

function deleteRootIndex(realRoot: string) {
  const entry = transcriptIndex.get(realRoot)
  if (!entry) return
  for (const home of entry.homes) {
    if (homeToRealRoot.get(home) === realRoot) homeToRealRoot.delete(home)
  }
  transcriptIndex.delete(realRoot)
}

function detachHome(home: string, keepRealRoot?: string) {
  const prev = homeToRealRoot.get(home)
  if (prev === undefined || prev === keepRealRoot) return
  homeToRealRoot.delete(home)
  const entry = transcriptIndex.get(prev)
  if (entry) {
    entry.homes.delete(home)
    if (entry.homes.size === 0) transcriptIndex.delete(prev)
  }
}

function attachHome(home: string, realRoot: string, index: HomeTranscriptIndex) {
  detachHome(home, realRoot)
  homeToRealRoot.set(home, realRoot)
  index.homes.add(home)
}

function syncRootIndex(
  realRoot: string,
  rootStat: { ino: number, mtimeMs: number, ctimeMs: number },
  projectNames: string[],
  scannedAt: number,
): HomeTranscriptIndex {
  const existing = transcriptIndex.get(realRoot)
  const nextNames = new Set(projectNames)
  if (existing) {
    if (existing.ino !== rootStat.ino) {
      existing.folders.clear()
      existing.byKey.clear()
    } else {
      for (const [name, folder] of existing.folders) {
        if (!nextNames.has(name)) removeFolderIndex(existing, name, folder)
      }
    }
    for (const name of nextNames) {
      if (!existing.folders.has(name)) {
        existing.folders.set(name, { path: join(realRoot, name), ino: -1, mtimeMs: -1, ctimeMs: -1, scannedAt: 0 })
      }
    }
    existing.ino = rootStat.ino
    existing.mtimeMs = rootStat.mtimeMs
    existing.ctimeMs = rootStat.ctimeMs
    existing.scannedAt = scannedAt
    return existing
  }
  if (transcriptIndex.size > 64) {
    transcriptIndex.clear()
    homeToRealRoot.clear()
  }
  const folders = new Map<string, FolderIndex>()
  for (const name of nextNames) {
    folders.set(name, { path: join(realRoot, name), ino: -1, mtimeMs: -1, ctimeMs: -1, scannedAt: 0 })
  }
  const created: HomeTranscriptIndex = {
    ino: rootStat.ino,
    mtimeMs: rootStat.mtimeMs,
    ctimeMs: rootStat.ctimeMs,
    scannedAt,
    homes: new Set(),
    folders,
    byKey: new Map(),
  }
  transcriptIndex.set(realRoot, created)
  return created
}

function validTranscriptStat(stat: { isFile(): boolean, size: number, nlink: number, uid: number } | undefined) {
  return Boolean(stat && stat.isFile() && stat.size && stat.nlink === 1 && stat.uid === process.getuid?.())
}

function isMissingError(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  return code === "ENOENT" || code === "ENOTDIR"
}

async function lstatOnlySafe(path: string) {
  try { return await fsp.lstat(path) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

async function statSafe(path: string) {
  try { return await fsp.stat(path) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

async function readdirSafe(path: string) {
  try { return await fsp.readdir(path) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

async function readdirWithTypesSafe(path: string) {
  try { return await fsp.readdir(path, { withFileTypes: true }) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

function readdirSyncSafe(path: string) {
  try { return fs.readdirSync(path) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

function readdirSyncWithTypesSafe(path: string) {
  try { return fs.readdirSync(path, { withFileTypes: true }) } catch (error) {
    if (isMissingError(error)) return undefined
    throw error
  }
}

async function resolveProjectsRootAsync(home: string) {
  const root = join(home, "projects")
  try {
    return await fsp.realpath(root)
  } catch (error) {
    if (isMissingError(error)) {
      detachHome(home)
      deleteRootIndex(root)
      return undefined
    }
    return root
  }
}

function resolveProjectsRootSync(home: string) {
  const root = join(home, "projects")
  try {
    return fs.realpathSync(root)
  } catch (error) {
    if (isMissingError(error)) {
      detachHome(home)
      deleteRootIndex(root)
      return undefined
    }
    return root
  }
}

async function scanTranscriptRootAsync(realRoot: string, homes: string[]): Promise<HomeTranscriptIndex | undefined> {
  const rootStat = await statSafe(realRoot)
  if (!rootStat?.isDirectory()) {
    for (const home of homes) detachHome(home)
    deleteRootIndex(realRoot)
    return undefined
  }
  let index = transcriptIndex.get(realRoot)
  if (!index || !isFreshMs(rootStat, index)) {
    const scannedAt = Date.now()
    const dirents = await readdirWithTypesSafe(realRoot)
    if (!dirents) {
      for (const home of homes) detachHome(home)
      deleteRootIndex(realRoot)
      return undefined
    }
    index = syncRootIndex(realRoot, rootStat, dirents.filter(d => d.isDirectory()).map(d => d.name), scannedAt)
  }
  for (const home of homes) attachHome(home, realRoot, index)

  const items = Array.from(index.folders.entries())
  if (!items.length) return index

  const workerCount = Math.min(FOLDER_SCAN_CONCURRENCY, items.length)
  let cursor = 0
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const [name, folder] = items[cursor++]
      const stat = await lstatOnlySafe(folder.path)
      if (!stat?.isDirectory()) {
        removeFolderIndex(index, name, folder)
        continue
      }
      if (!isFreshMs(stat, folder)) {
        const scannedAt = Date.now()
        const files = await readdirSafe(folder.path)
        if (!files) {
          removeFolderIndex(index, name, folder)
          continue
        }
        updateFolderIndex(index, name, folder, stat, scannedAt, files)
      }
    }
  })
  try {
    await Promise.all(workers)
  } catch (error) {
    // Stop assigning folders and drain in-flight writes before releasing the root lock.
    cursor = items.length
    await Promise.allSettled(workers)
    throw error
  }
  return index
}

function finishRootScan(realRoot: string, entry: RootScanState, token: Promise<void>) {
  if (entry.running === token && !entry.next && activeScans.get(realRoot) === entry) {
    activeScans.delete(realRoot)
  }
}

function refreshTranscriptIndexAsync(realRoot: string, homes: string[]): Promise<HomeTranscriptIndex | undefined> {
  const state = activeScans.get(realRoot)
  if (!state) {
    const scan = scanTranscriptRootAsync(realRoot, homes)
    const token = scan.then(() => {}, () => {})
    const entry: RootScanState = { running: token }
    activeScans.set(realRoot, entry)
    void token.then(() => finishRootScan(realRoot, entry, token))
    return scan
  }
  if (state.next) {
    for (const home of homes) state.next.homes.add(home)
    return state.next.promise
  }
  const nextHomes = new Set(homes)
  const prevRunning = state.running
  const nextPromise = prevRunning.then(() => {
    state.next = undefined
    return scanTranscriptRootAsync(realRoot, Array.from(nextHomes))
  })
  const token = nextPromise.then(() => {}, () => {})
  state.running = token
  state.next = { homes: nextHomes, promise: nextPromise }
  void token.then(() => finishRootScan(realRoot, state, token))
  return nextPromise
}

function scanTranscriptRootSync(realRoot: string, homes: string[]): HomeTranscriptIndex | undefined {
  const rootStat = fs.statSync(realRoot, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory()) {
    for (const home of homes) detachHome(home)
    deleteRootIndex(realRoot)
    return undefined
  }
  let index = transcriptIndex.get(realRoot)
  if (!index || !isFreshMs(rootStat, index)) {
    const scannedAt = Date.now()
    const dirents = readdirSyncWithTypesSafe(realRoot)
    if (!dirents) {
      for (const home of homes) detachHome(home)
      deleteRootIndex(realRoot)
      return undefined
    }
    index = syncRootIndex(realRoot, rootStat, dirents.filter(d => d.isDirectory()).map(d => d.name), scannedAt)
  }
  for (const home of homes) attachHome(home, realRoot, index)

  for (const [name, folder] of Array.from(index.folders.entries())) {
    const stat = fs.lstatSync(folder.path, { throwIfNoEntry: false })
    if (!stat?.isDirectory()) {
      removeFolderIndex(index, name, folder)
      continue
    }
    if (!isFreshMs(stat, folder)) {
      const scannedAt = Date.now()
      const files = readdirSyncSafe(folder.path)
      if (!files) {
        removeFolderIndex(index, name, folder)
        continue
      }
      updateFolderIndex(index, name, folder, stat, scannedAt, files)
    }
  }
  return index
}

function uniqueRelMatch(index: HomeTranscriptIndex | undefined, key: string) {
  const hit = index?.byKey.get(key)
  return typeof hit === "string" ? hit : undefined
}

function groupProfilesByRealRoot(profiles: ClaudeProfile[], roots: Array<string | undefined>) {
  const byRealRoot = new Map<string, { homes: string[], indices: number[] }>()
  for (let i = 0; i < profiles.length; i++) {
    const realRoot = roots[i]
    if (!realRoot) continue
    const group = byRealRoot.get(realRoot)
    if (group) {
      group.homes.push(profiles[i].home)
      group.indices.push(i)
    } else {
      byRealRoot.set(realRoot, { homes: [profiles[i].home], indices: [i] })
    }
  }
  return byRealRoot
}

async function probeTranscriptRootAsync(realRoot: string, sessionId: string): Promise<string | undefined> {
  const rootStat = await statSafe(realRoot)
  if (!rootStat?.isDirectory()) return undefined
  const dirents = await readdirWithTypesSafe(realRoot)
  if (!dirents) return undefined
  const folders = dirents.filter(d => d.isDirectory()).map(d => d.name)
  if (!folders.length) return undefined
  const filename = `${sessionId}.jsonl`
  let match: { rel: string, stat: fs.Stats } | undefined
  let duplicate = false
  const workerCount = Math.min(FOLDER_SCAN_CONCURRENCY, folders.length)
  let cursor = 0
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < folders.length) {
      const name = folders[cursor++]
      const rel = join(name, filename)
      const stat = await lstatOnlySafe(join(realRoot, rel))
      if (!stat) continue
      if (match) {
        duplicate = true
        cursor = folders.length
        return
      }
      match = { rel, stat }
    }
  })
  try {
    await Promise.all(workers)
  } catch (error) {
    cursor = folders.length
    await Promise.allSettled(workers)
    throw error
  }
  return !duplicate && match && validTranscriptStat(match.stat) ? match.rel : undefined
}

function probeTranscriptRootSync(realRoot: string, sessionId: string): string | undefined {
  const rootStat = fs.statSync(realRoot, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory()) return undefined
  const dirents = readdirSyncWithTypesSafe(realRoot)
  if (!dirents) return undefined
  const filename = `${sessionId}.jsonl`
  let match: { rel: string, stat: fs.Stats } | undefined
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const rel = join(dirent.name, filename)
    const stat = fs.lstatSync(join(realRoot, rel), { throwIfNoEntry: false })
    if (!stat) continue
    if (match) return undefined
    match = { rel, stat }
  }
  return match && validTranscriptStat(match.stat) ? match.rel : undefined
}

async function transcriptPathAsync(home: string, key: string, sessionId?: string) {
  // Accounts that share transcripts reach them through a link.
  const root = join(home, "projects")
  const realRoot = await resolveProjectsRootAsync(home)
  if (!realRoot) return undefined
  const direct = directSessionId(sessionId, key)
  if (direct) {
    const rel = await probeTranscriptRootAsync(realRoot, direct)
    return rel ? join(root, rel) : undefined
  }
  const rel = uniqueRelMatch(await refreshTranscriptIndexAsync(realRoot, [home]), key)
  if (!rel) return undefined
  const full = join(root, rel)
  return validTranscriptStat(await lstatOnlySafe(full)) ? full : undefined
}

function transcriptPathSync(home: string, key: string, sessionId?: string) {
  const root = join(home, "projects")
  const realRoot = resolveProjectsRootSync(home)
  if (!realRoot) return undefined
  const direct = directSessionId(sessionId, key)
  if (direct) {
    const rel = probeTranscriptRootSync(realRoot, direct)
    return rel ? join(root, rel) : undefined
  }
  const rel = uniqueRelMatch(scanTranscriptRootSync(realRoot, [home]), key)
  if (!rel) return undefined
  const full = join(root, rel)
  return validTranscriptStat(fs.lstatSync(full, { throwIfNoEntry: false })) ? full : undefined
}

async function findTranscriptHoldersAsync(profiles: ClaudeProfile[], key: string, sessionId?: string) {
  const direct = directSessionId(sessionId, key)
  const roots = await Promise.all(profiles.map(p => resolveProjectsRootAsync(p.home)))
  const byRealRoot = groupProfilesByRealRoot(profiles, roots)
  const matched = Array.from({ length: profiles.length }, () => false)
  await Promise.all(Array.from(byRealRoot.entries(), async ([realRoot, group]) => {
    if (direct) {
      const rel = await probeTranscriptRootAsync(realRoot, direct)
      if (!rel) return
      for (const idx of group.indices) matched[idx] = true
      return
    }
    const rel = uniqueRelMatch(await refreshTranscriptIndexAsync(realRoot, group.homes), key)
    if (!rel) return
    if (!validTranscriptStat(await lstatOnlySafe(join(realRoot, rel)))) return
    for (const idx of group.indices) matched[idx] = true
  }))
  return profiles.filter((_, i) => matched[i])
}

function findTranscriptHoldersSync(profiles: ClaudeProfile[], key: string, sessionId?: string) {
  const direct = directSessionId(sessionId, key)
  const roots = profiles.map(p => resolveProjectsRootSync(p.home))
  const byRealRoot = groupProfilesByRealRoot(profiles, roots)
  const matched = Array.from({ length: profiles.length }, () => false)
  for (const [realRoot, group] of byRealRoot) {
    if (direct) {
      const rel = probeTranscriptRootSync(realRoot, direct)
      if (!rel) continue
      for (const idx of group.indices) matched[idx] = true
      continue
    }
    const rel = uniqueRelMatch(scanTranscriptRootSync(realRoot, group.homes), key)
    if (!rel) continue
    if (!validTranscriptStat(fs.lstatSync(join(realRoot, rel), { throwIfNoEntry: false }))) continue
    for (const idx of group.indices) matched[idx] = true
  }
  return profiles.filter((_, i) => matched[i])
}

function closeStoreInstance(store: RotationStore) {
  if (store.closed) return
  store.closed = true
  if (store.idleTimer) clearTimeout(store.idleTimer)
  if (stores.get(store.dir) === store) stores.delete(store.dir)
  store.db.close()
}

function createStore(dir: string): RotationStore {
  const path = join(dir, "claude-rotation.db")
  const db = openLocalStore(path)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS selections (profile TEXT PRIMARY KEY, turn INTEGER);
      CREATE TABLE IF NOT EXISTS cooldowns (profile TEXT PRIMARY KEY, cooldown INTEGER, known INTEGER);
      CREATE TABLE IF NOT EXISTS model_cooldowns (profile TEXT, model TEXT, cooldown INTEGER, known INTEGER, PRIMARY KEY (profile, model));
      CREATE TABLE IF NOT EXISTS owners (key TEXT PRIMARY KEY, profile TEXT);
      CREATE TABLE IF NOT EXISTS continuations (directory TEXT PRIMARY KEY, session TEXT);
      CREATE TABLE IF NOT EXISTS handoffs (session TEXT PRIMARY KEY, profile TEXT);`)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('cooldowns') WHERE name = 'rate_limit_type'").get()) {
      runInTransaction(db, () => {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('cooldowns') WHERE name = 'rate_limit_type'").get())
          db.exec("ALTER TABLE cooldowns ADD COLUMN rate_limit_type TEXT")
      })
    }
    const now = Date.now()
    maintain(db, { name: "rotation", budgets: rotationBudgets(now) })
    const ino = lstatSync(path).ino
    const bind = db.prepare("INSERT OR IGNORE INTO owners VALUES (?, ?)")
    // Give each rejection a new identity even when the provider repeats the same reset.
    const limit = db.prepare(`INSERT INTO cooldowns (rowid, profile, cooldown, known, rate_limit_type) VALUES (random(), ?, ?, ?, ?)
      ON CONFLICT(profile) DO UPDATE SET rowid = excluded.rowid,
        cooldown = CASE WHEN NOT excluded.known AND cooldowns.known AND cooldowns.cooldown > ? THEN cooldowns.cooldown ELSE excluded.cooldown END,
        known = CASE WHEN NOT excluded.known AND cooldowns.known AND cooldowns.cooldown > ? THEN cooldowns.known ELSE excluded.known END,
        rate_limit_type = CASE WHEN NOT excluded.known AND cooldowns.known AND cooldowns.cooldown > ? THEN cooldowns.rate_limit_type ELSE excluded.rate_limit_type END`)
    const limitModel = db.prepare(`INSERT INTO model_cooldowns (rowid, profile, model, cooldown, known) VALUES (random(), ?, ?, ?, ?)
      ON CONFLICT(profile, model) DO UPDATE SET rowid = excluded.rowid,
        cooldown = CASE WHEN NOT excluded.known AND model_cooldowns.known AND model_cooldowns.cooldown > ? THEN model_cooldowns.cooldown ELSE excluded.cooldown END,
        known = CASE WHEN NOT excluded.known AND model_cooldowns.known AND model_cooldowns.cooldown > ? THEN model_cooldowns.known ELSE excluded.known END`)
    const clearKnownCooldown = db.prepare(`DELETE FROM cooldowns WHERE profile = ? AND rowid = ? AND known = 1
      AND (rate_limit_type IS NULL OR rate_limit_type IN (?, ?))`)
    const clearKnownModelCooldown = db.prepare("DELETE FROM model_cooldowns WHERE profile = ? AND model = ? AND rowid = ? AND known = 1")
    const remember = db.prepare("INSERT OR REPLACE INTO continuations VALUES (?, ?)")
    const continuation = db.prepare("SELECT session FROM continuations WHERE directory = ?")
    const owner = db.prepare("SELECT profile FROM owners WHERE key = ?")
    const handoff = db.prepare("SELECT profile FROM handoffs WHERE session = ?")
    const states = db.prepare(`SELECT value AS profile, turn, cooldown FROM json_each(?)
      LEFT JOIN selections ON selections.profile = value LEFT JOIN cooldowns ON cooldowns.profile = value`)
    const recordHandoff = db.prepare("INSERT OR REPLACE INTO handoffs VALUES (?, ?)")
    const recordSelection = db.prepare("INSERT OR REPLACE INTO selections (profile, turn) SELECT ?, MAX(?, COALESCE(MAX(turn), 0) + 1) FROM selections")
    const idleStmt = db.prepare(`SELECT 1 FROM selections WHERE profile = ? AND turn >= ?
      UNION ALL SELECT 1 FROM cooldowns WHERE profile = ? AND cooldown > ?`)
    const activeCooldowns = db.prepare("SELECT profile, cooldown FROM cooldowns WHERE cooldown > ?")
    const activeModelCooldowns = db.prepare("SELECT profile, model, cooldown FROM model_cooldowns WHERE cooldown > ?")
    const dataVersionStmt = db.prepare("PRAGMA data_version")
    const dataVersion = (dataVersionStmt.get() as { data_version: number }).data_version
    const store: RotationStore = {
      dir,
      path,
      ino,
      db,
      closed: false,
      bind,
      limit,
      limitModel,
      clearKnownCooldown,
      clearKnownModelCooldown,
      remember,
      continuation,
      owner,
      handoff,
      states,
      recordHandoff,
      recordSelection,
      idleStmt,
      activeCooldowns,
      activeModelCooldowns,
      dataVersionStmt,
      maintainedAt: now,
      dataVersion,
    }
    store.idleTimer = setTimeout(() => closeStoreInstance(store), STORE_IDLE_MS)
    store.idleTimer.unref()
    return store
  } catch (error) {
    db.close()
    throw error
  }
}

function maybeMaintain(store: RotationStore, now = Date.now()) {
  const version = (store.dataVersionStmt.get() as { data_version: number }).data_version
  if (now - store.maintainedAt < MAINTAIN_INTERVAL_MS && version === store.dataVersion) return
  maintain(store.db, { name: "rotation", budgets: rotationBudgets(now) })
  store.maintainedAt = now
  store.dataVersion = (store.dataVersionStmt.get() as { data_version: number }).data_version
}

function openStore(dir: string): RotationStore {
  const existing = stores.get(dir)
  if (existing && !existing.closed) {
    const stat = lstatSync(existing.path, { throwIfNoEntry: false })
    if (stat?.ino === existing.ino) {
      existing.idleTimer?.refresh()
      return existing
    }
    closeStoreInstance(existing)
  }
  if (stores.size >= 32) {
    const oldest = stores.values().next().value
    if (oldest) closeStoreInstance(oldest)
  }
  const store = createStore(dir)
  stores.set(dir, store)
  return store
}

export function closeClaudeRotation(dir: string) {
  const store = stores.get(dir)
  if (store) closeStoreInstance(store)
  fallbackCache.delete(join(dir, "claude-fallback.json"))
  const prefix = join(dir, "claude") + "/"
  for (const home of Array.from(homeToRealRoot.keys())) {
    if (home.startsWith(prefix)) detachHome(home)
  }
  for (const rootKey of Array.from(transcriptIndex.keys())) {
    if (rootKey.startsWith(prefix)) deleteRootIndex(rootKey)
  }
  for (const path of settingsCache.keys()) {
    if (path.startsWith(prefix)) settingsCache.delete(path)
  }
}

function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {}
    throw error
  }
}

export function claudeIdle(dir: string, registration: string, since: number) {
  const path = join(dir, "claude-rotation.db")
  if (!lstatSync(path, { throwIfNoEntry: false })) return true
  const store = openStore(dir)
  return !store.idleStmt.get(registration, since, registration, Date.now())
}

type ClaudeCooldowns = { retriesAt?: number, modelCooldowns?: Record<string, number> }

// Active account and model cooldowns by registration, for status reports. Never creates the store.
export function claudeCooldowns(dir: string, now = Date.now()) {
  const active = new Map<string, ClaudeCooldowns>()
  if (!lstatSync(join(dir, "claude-rotation.db"), { throwIfNoEntry: false })) return active
  const store = openStore(dir)
  const entry = (profile: string) => active.get(profile) ?? active.set(profile, {}).get(profile)!
  const accounts = store.activeCooldowns.all(now)
  for (const { profile, cooldown } of accounts as Array<{ profile: string, cooldown: number }>)
    entry(profile).retriesAt = cooldown
  const models = store.activeModelCooldowns.all(now)
  for (const { profile, model, cooldown } of models as Array<{ profile: string, model: string, cooldown: number }>)
    (entry(profile).modelCooldowns ??= {})[model] = cooldown
  return active
}

function cooldownModel(model?: string) {
  const family = modelFamily(model)
  return family && /^[a-z0-9]{1,32}$/.test(family) ? family : undefined
}

export function pollCooldowns(dir: string, registration: string, now = Date.now()) {
  if (!lstatSync(join(dir, "claude-rotation.db"), { throwIfNoEntry: false })) return
  const { db } = openStore(dir)
  const rows = db.prepare(`SELECT '' AS model, CAST(rowid AS TEXT) AS id FROM cooldowns
    WHERE profile = ? AND known = 1 AND cooldown > ?
    UNION ALL SELECT model, CAST(rowid AS TEXT) FROM model_cooldowns
    WHERE profile = ? AND known = 1 AND cooldown > ?`).all(registration, now, registration, now)
  return new Map(rows.map(row => [String(row.model), String(row.id)]))
}

// Clears known usage-window cooldowns once a fresh plan-usage poll shows quota is available again.
// `before` holds the ones recorded when the poll started: a limit reached since then is newer than its reading.
export function reconcileClaudeCooldowns(
  dir: string,
  registration: string,
  before: ReadonlyMap<string, string>,
  available: { session: boolean, week: boolean, models: Iterable<string> },
) {
  const path = join(dir, "claude-rotation.db")
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const store = openStore(dir)
  maybeMaintain(store)
  runInTransaction(store.db, () => {
    const account = before.get("")
    if (account && (available.session || available.week))
      store.clearKnownCooldown.run(registration, account, available.session ? "five_hour" : null, available.week ? "seven_day" : null)
    for (const model of available.models) {
      const family = cooldownModel(model)
      const cooldown = family && before.get(family)
      if (cooldown) store.clearKnownModelCooldown.run(registration, family, cooldown)
    }
  })
}

type SelectionPlan =
  | { done: ClaudeSelectionResult }
  | {
    fallbackModel?: string
    subagentModel?: string
    needsTranscript: boolean
    sourceHome?: string
    session?: string
    selected: Candidate & { name: string, registration: string }
    model: string
    fresh: boolean
    limited: boolean
    probe: boolean
  }

function validateInput(input: ClaudeSelection) {
  for (const id of [input.key, input.registration, input.directory, input.interactiveDirectory]) {
    if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) throw new Error("Invalid routing key")
  }
  const { caller } = input
  if (caller !== undefined && (!caller || (caller.kind !== "interactive" && caller.kind !== "automated")
    || (caller.source !== undefined && (typeof caller.source !== "string" || !/^[a-z0-9-]{1,32}$/.test(caller.source))))) {
    throw new Error("Invalid caller")
  }
  if (input.actor !== undefined && (typeof input.actor !== "string" || input.actor.length > 256)) throw new Error("Invalid actor")
  const { hints } = input
  if (hints !== undefined && (!hints || ["ci", "terminal", "stream"].some(name => typeof hints[name as keyof typeof hints] !== "boolean"))) {
    throw new Error("Invalid hints")
  }
}

// No signal means interactive, so an older launcher never drains an account to zero by accident.
function callerOf(input: ClaudeSelection): Caller {
  return input.caller ?? actorCaller(input.actor) ?? (input.hints?.ci ? { kind: "automated", source: "ci" } : { kind: "interactive" })
}

const alternativeOrder: ClaudeModel[] = ["opus", "sonnet", "haiku", "fable"]
const modelLabels: Record<ClaudeModel, string> = {
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
}

function alternativeHint(alternatives: string[]) {
  if (!alternatives.length) return ""
  const list = alternatives.length === 1
    ? alternatives[0]
    : alternatives.length === 2
      ? `${alternatives[0]} and ${alternatives[1]}`
      : `${alternatives.slice(0, -1).join(", ")}, and ${alternatives.at(-1)}`
  return ` ${list} still ${alternatives.length === 1 ? "has" : "have"} quota — switch models to continue.`
}

// The launcher prints this as is, so it says why no Claude account can take the launch and when the first one is back.
function noCapacity(
  candidates: Array<{ blockedUntil: number } & Parameters<typeof remaining>[0]>,
  model: string,
  now: number,
  alternatives: string[] = [],
) {
  if (!candidates.length) return "No Claude account is registered. Run `everyplace teleproxy login claude <name>` to add one."
  const back = Math.min(...candidates.map(c => Math.max(c.blockedUntil, remaining(c, now, model).refill)))
  const only = candidates.length === 1
  const wait = `${only ? "The only Claude account is" : `All ${candidates.length} Claude accounts are`} out of quota${model ? ` for ${model}` : ""} or cooling down.`
  const when = back > now && Number.isFinite(back) ? ` ${only ? "It is" : "The first one is"} back ${backAt(back, now)}.` : ""
  return wait + when + alternativeHint(alternatives)
}

function sessionLimitedMessage(
  candidates: Array<{ blockedUntil: number } & Parameters<typeof remaining>[0]>,
  model: string,
  now: number,
  alternatives: string[] = [],
) {
  const back = Math.min(...candidates.map(c => Math.max(c.blockedUntil, remaining(c, now, model).refill)))
  const wait = model
    ? `This session's Claude account is out of quota for ${model} or cooling down.`
    : "This session's Claude account has no available quota."
  const when = back > now && Number.isFinite(back) ? ` It is back ${backAt(back, now)}.` : " Resume after the reset."
  return wait + when + alternativeHint(alternatives)
}

// A session that another program wrote into an account's transcripts, such as a fork made by an Agent SDK client, has no owner yet.
function unowned(store: RotationStore, { key, resume }: ClaudeSelection) {
  return key && resume && !store.owner.get(key) && !store.continuation.get(key) ? key : undefined
}

function subagentSetting(home: string) {
  const path = join(home, "settings.json")
  let info
  try {
    info = statSync(path, { bigint: true, throwIfNoEntry: false })
  } catch {
    settingsCache.delete(path)
    return
  }
  if (!info?.isFile()) {
    settingsCache.delete(path)
    return
  }
  let cached = settingsCache.get(path)
  if (!cached || !isFreshStat(info, cached)) {
    const scannedAtNs = wallClockNs()
    let model: string | undefined
    try {
      const value = JSON.parse(readFileSync(path, "utf8"))?.env?.CLAUDE_CODE_SUBAGENT_MODEL
      if (typeof value === "string") model = value
    } catch {
      return
    }
    if (settingsCache.size > 256) settingsCache.clear()
    cached = { ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size, scannedAtNs, value: model }
    settingsCache.set(path, cached)
  }
  return cached.value
}

function loadFallbackRules(dir: string, client: ClaudeSelection["client"], now: number): ClaudeFallbackRule[] {
  // Older launchers cannot apply a model change. Stop using rules when the primary stops syncing.
  if (client !== "sdk" && client !== "cli") return []
  const path = join(dir, "claude-fallback.json")
  let info
  try {
    info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  } catch {
    fallbackCache.delete(path)
    return []
  }
  if (!info?.isFile()) {
    fallbackCache.delete(path)
    return []
  }
  if (now - Number(info.mtimeNs) / 1e6 >= 20 * 60_000) return []
  let cached = fallbackCache.get(path)
  if (!cached || !isFreshStat(info, cached)) {
    const scannedAtNs = wallClockNs()
    let rules: ClaudeFallbackRule[] = []
    try {
      rules = fallbackRules(JSON.parse(readFileSync(path, "utf8")))
    } catch {
      return []
    }
    if (fallbackCache.size > 256) fallbackCache.clear()
    cached = { ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size, scannedAtNs, value: rules }
    fallbackCache.set(path, cached)
  }
  return cached.value
}

function handleEvent(dir: string, input: ClaudeSelection): ClaudeSelectionResult {
  const { registration, key, directory, interactiveDirectory, event } = input
  if (!registration || !hasClaudeRegistration(dir, registration)) throw new Error("Unknown Claude account")
  const now = Date.now()
  const store = openStore(dir)
  if (event === "limited") {
    maybeMaintain(store, now)
    const reset = typeof input.reset === "number" ? input.reset * 1000 : 0
    const known = Number.isSafeInteger(reset) && reset > now
    const until = known ? reset : now + 15 * 60_000
    const family = cooldownModel(input.model)
    if (family) store.limitModel.run(registration, family, until, Number(known), now, now)
    else {
      const type = input.rateLimitType
      store.limit.run(registration, until, Number(known), type === "five_hour" || type === "seven_day" ? type : null, now, now, now)
    }
  } else if (event === "started" && key && directory) {
    maybeMaintain(store, now)
    runInTransaction(store.db, () => {
      store.bind.run(key, registration)
      store.remember.run(directory, key)
      if (interactiveDirectory) store.remember.run(interactiveDirectory, key)
    })
  } else throw new Error("Invalid Claude event")
  return {}
}

function planSelection(
  store: RotationStore,
  router: Router,
  profiles: ClaudeProfile[],
  input: ClaudeSelection,
  now: number,
): SelectionPlan {
  const { key, resume, probe } = input
  const session = key && String(store.continuation.get(key)?.session ?? key)
  const owner = session && store.owner.get(session)?.profile
  const source = profiles.find(p => p.registration === owner)
  const active = session && store.handoff.get(session)?.profile
  if ((owner || resume) && !source) return { done: { error: "unknown_session" } }
  if (active && !resume) return { done: { error: "unknown_session" } }
  if (active && !input.handoff) return { done: { error: "session_limited" } }
  const stateByProfile = new Map<string, { turn: number, cooldown: number }>()
  for (const row of store.states.all(JSON.stringify(profiles.map(p => p.registration)))) {
    if (typeof row.profile !== "string") continue
    stateByProfile.set(row.profile, { turn: Number(row.turn ?? 0), cooldown: Number(row.cooldown ?? 0) })
  }
  const modelCooldownsByFamily = new Map<string, Map<string, number>>()
  for (const row of store.activeModelCooldowns.all(now)) {
    if (typeof row.profile !== "string" || typeof row.model !== "string") continue
    let byProfile = modelCooldownsByFamily.get(row.model)
    if (!byProfile) {
      byProfile = new Map<string, number>()
      modelCooldownsByFamily.set(row.model, byProfile)
    }
    byProfile.set(row.profile, Number(row.cooldown))
  }
  let cachedFallbackRules: ClaudeFallbackRule[] | undefined
  function getMatchingRules(model: string) {
    const family = modelFamily(model)
    if (!family || (input.client !== "sdk" && input.client !== "cli")) return []
    cachedFallbackRules ??= loadFallbackRules(store.dir, input.client, now)
    if (!cachedFallbackRules.length) return []
    return cachedFallbackRules.filter(rule => rule.from === family && (rule.appliesTo === "all" || rule.appliesTo === input.client))
  }
  // The launcher can probe for a handoff after its initial owner-only attempt.
  const eligible = source && !(resume && (input.handoff || input.canHandoff)) ? [source] : profiles
  function candidatesFor(model: string) {
    const family = cooldownModel(model)
    const modelBlocked = family ? modelCooldownsByFamily.get(family) : undefined
    return eligible.map(p => {
      const state = stateByProfile.get(p.registration)
      return {
        ...p, provider: "claude" as const, id: p.name, busy: 0,
        blockedUntil: Math.max(state?.cooldown ?? 0, modelBlocked?.get(p.registration) ?? 0), lastUsed: state?.turn ?? 0,
      }
    })
  }
  const requested = input.model?.toLowerCase() ?? ""
  let candidates = candidatesFor(requested)
  const available = (p: typeof candidates[number], id: string) => p.blockedUntil <= now && remaining(p, now, id).left > 0
  let fallbackModel
  for (const rule of getMatchingRules(requested)) {
    // Shared weekly limits affect availability, but the threshold only applies to the source model.
    const above = candidates.filter(p => available(p, requested) && remaining({ models: p.models }, now, requested).left > rule.remainingPercent)
    if (above.length) {
      candidates = above
      continue
    }
    const target = claudeModels[rule.to]
    const alternatives = candidatesFor(target)
    if (!alternatives.some(p => available(p, target))) continue
    candidates = alternatives
    fallbackModel = target
    break
  }
  const model = fallbackModel ?? requested
  // Claude Code starts subagents on the model in the account's settings, which the launch flag does not change.
  function subagentFallback(selected: typeof candidates[number]) {
    const configured = subagentSetting(selected.home)
    if (!configured || !cooldownModel(configured) || (input.client !== "sdk" && input.client !== "cli")) return
    const accountCooldown = stateByProfile.get(selected.registration)?.cooldown ?? 0
    const usable = (id: string) => {
      const family = cooldownModel(id)
      const modelCooldown = family ? (modelCooldownsByFamily.get(family)?.get(selected.registration) ?? 0) : 0
      return Math.max(accountCooldown, modelCooldown) <= now && remaining(selected, now, id).left > 0
    }
    const configuredUsable = usable(configured)
    const left = remaining({ models: selected.models }, now, configured).left
    for (const rule of getMatchingRules(configured)) {
      if (configuredUsable && left > rule.remainingPercent) continue
      if (usable(claudeModels[rule.to])) return claudeModels[rule.to]
    }
    if (configuredUsable) return
    return [model, ...alternativeOrder.map(alt => claudeModels[alt])].find(id => cooldownModel(id) && usable(id))
  }
  const caller = callerOf(input)
  const choose = (list: typeof candidates, fresh = false) => router.choose(list, "claude", model, undefined, now, { caller, fresh })
  // An interactive resume of a session whose account is down to its reserve moves to an account with room. Live streams and probes stay.
  const ownerCandidates = candidates.filter(p => p.registration === (active ?? owner))
  // The first call only reports the session as limited, so the launcher checks that Claude Code can resume on another account.
  const leaving = Boolean(owner && !active && resume && (input.canHandoff || input.handoff) && !(probe && !input.handoff)
    && !input.hints?.stream && caller.kind === "interactive" && !router.roomy(ownerCandidates, model, now).length)
  const moved = leaving ? choose(router.roomy(candidates, model, now), true) : undefined
  if (moved && !input.handoff) return { done: { error: "session_limited" } }
  const fresh = !owner && !probe || Boolean(moved)
  const preferred = moved ? undefined : choose(owner ? ownerCandidates : candidates, !owner && !probe)
  const selected = moved ?? preferred ?? (resume && input.handoff ? choose(candidates) : undefined)
  if (!selected) {
    const scope = owner && !input.handoff ? ownerCandidates : candidates
    const family = cooldownModel(model)
    const scopeRegs = new Set(scope.map(p => p.registration))
    const alternatives = family
      ? alternativeOrder
          .filter(alt => alt !== family && candidatesFor(claudeModels[alt]).some(p => scopeRegs.has(p.registration) && available(p, claudeModels[alt])))
          .map(alt => modelLabels[alt])
      : []
    if (!owner) return { done: { error: "no_capacity", message: noCapacity(candidates, model, now, alternatives) } }
    const message = input.handoff
      ? noCapacity(candidates, model, now, alternatives)
      : sessionLimitedMessage(ownerCandidates, model, now, alternatives)
    return { done: { error: "session_limited", message } }
  }
  const needsTranscript = Boolean(session && source && (!preferred || active || (fallbackModel && input.handoff)))
  const subagentModel = subagentFallback(selected)
  return { fallbackModel, subagentModel, needsTranscript, sourceHome: source?.home, session: session || undefined, selected, model, fresh, limited: !preferred, probe: Boolean(probe) }
}

function writeSelection(
  store: RotationStore,
  router: Router,
  plan: Exclude<SelectionPlan, { done: ClaudeSelectionResult }>,
  now: number,
  transcript: string | undefined,
): ClaudeSelectionResult {
  if (plan.needsTranscript && !transcript) return { error: "session_limited" }
  const result = {
    registration: plan.selected.registration, transcript,
    ...(plan.fallbackModel && { fallbackModel: plan.fallbackModel }),
    ...(plan.subagentModel && { subagentModel: plan.subagentModel }),
  }
  if (plan.probe) return { ...result, limited: plan.limited }
  if (plan.needsTranscript && plan.limited) store.recordHandoff.run(plan.session!, plan.selected.registration)
  store.recordSelection.run(plan.selected.registration, now)
  if (plan.fresh) router.place(plan.selected, now, plan.model)
  if (plan.session) store.bind.run(plan.session, plan.selected.registration)
  return { ...result, name: plan.selected.name }
}

function commitSelection(
  store: RotationStore,
  router: Router,
  plan: Exclude<SelectionPlan, { done: ClaudeSelectionResult }>,
  now: number,
  transcript: string | undefined,
): ClaudeSelectionResult {
  if ((plan.needsTranscript && !transcript) || plan.probe) return writeSelection(store, router, plan, now, transcript)
  maybeMaintain(store, now)
  if (plan.needsTranscript || plan.session) {
    return runInTransaction(store.db, () => writeSelection(store, router, plan, now, transcript))
  }
  return writeSelection(store, router, plan, now, transcript)
}

export function selectClaude(dir: string, router: Router, input: ClaudeSelection): ClaudeSelectionResult {
  validateInput(input)
  if (input.event && !(input.probe && !input.resume)) return handleEvent(dir, input)
  const profiles = claudeProfiles(dir)
  if (input.probe && !input.resume) return { name: profiles[0]?.name }
  const now = Date.now()
  const store = openStore(dir)
  const unknown = unowned(store, input)
  const holders = unknown ? findTranscriptHoldersSync(profiles, unknown, input.sessionId) : []
  const plan = holders.length
    ? planSelection(store, router, holders, { ...input, resume: false }, now)
    : planSelection(store, router, profiles, input, now)
  if ("done" in plan) return plan.done
  const transcript = plan.needsTranscript ? transcriptPathSync(plan.sourceHome!, plan.session!, input.sessionId) : undefined
  return commitSelection(store, router, plan, now, transcript)
}

export async function selectClaudeAsync(dir: string, router: Router, input: ClaudeSelection): Promise<ClaudeSelectionResult> {
  validateInput(input)
  if (input.event && !(input.probe && !input.resume)) return handleEvent(dir, input)
  let profiles = claudeProfiles(dir)
  if (input.probe && !input.resume) return { name: profiles[0]?.name }
  let store = openStore(dir)
  const unknown = unowned(store, input)
  if (unknown) {
    const holders = await findTranscriptHoldersAsync(profiles, unknown, input.sessionId)
    if (holders.length) {
      profiles = holders
      input = { ...input, resume: false }
    }
    if (store.closed) store = openStore(dir)
  }
  const now = Date.now()
  const initial = planSelection(store, router, profiles, input, now)
  if ("done" in initial) return initial.done
  if (!initial.needsTranscript) return commitSelection(store, router, initial, now, undefined)
  const transcript = await transcriptPathAsync(initial.sourceHome!, initial.session!, input.sessionId)
  if (!transcript) return { error: "session_limited" }
  const ephemeral = store.closed ? createStore(dir) : undefined
  const target = ephemeral ?? store
  try {
    const freshProfiles = claudeProfiles(dir)
    const freshNow = Date.now()
    const commitFresh = (): ClaudeSelectionResult => {
      const rechecked = planSelection(target, router, freshProfiles, input, freshNow)
      if ("done" in rechecked) return rechecked.done
      if (!rechecked.needsTranscript) return writeSelection(target, router, rechecked, freshNow, undefined)
      if (rechecked.session !== initial.session || rechecked.sourceHome !== initial.sourceHome) {
        return { error: "session_limited" }
      }
      return writeSelection(target, router, rechecked, freshNow, transcript)
    }
    if (input.probe) return commitFresh()
    maybeMaintain(target, freshNow)
    return runInTransaction(target.db, commitFresh)
  } finally {
    if (ephemeral) closeStoreInstance(ephemeral)
  }
}

// The next launch moves the session itself. This only asks whether its profile
// is out of quota and another account or model can take the saved transcript.
export async function recoverClaude(
  { sessionId, model }: { sessionId?: unknown, model?: unknown },
  select: (input: ClaudeSelection) => Promise<ClaudeSelectionResult>,
) {
  if (typeof sessionId !== "string" || !sessionId || typeof model !== "string" || !model) return false
  const selection: ClaudeSelection = {
    key: hash("session", sessionId),
    ...(SESSION_UUID.test(sessionId) ? { sessionId } : {}),
    model,
    resume: true,
    probe: true,
  }
  if ((await select(selection)).error !== "session_limited") return false
  const next = await select({ ...selection, handoff: true, client: "sdk" })
  // A session that already moved always needs a handoff to resume, even while its current profile has quota.
  // A pool service from before this field leaves it out.
  return Boolean(next.transcript) && (next.limited !== false || Boolean(next.fallbackModel))
}
