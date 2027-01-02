import { execFile, spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { latestRunsQuery, NATIVE_IDS, RUN_FAILURES, RUN_STOPS, T3_THREADS } from "./queries.mjs"

export { parseThread, threadLink } from "./links.mjs"

export function t3Environment(dir) {
  const file = join(dir, "userdata", "environment-id")
  return existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined
}

export function t3Home(env, home) {
  return env.T3CODE_HOME || join(home, ".t3")
}

export const t3Database = dir => join(dir, "userdata", "statev2.sqlite")

export function hasT3(dir) {
  return existsSync(t3Database(dir))
}

/** Rows of one query on T3's database, opened without writing. */
export function readT3(dir, sql, ...params) {
  const db = new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

/**
 * The latest run of every thread touched since `since` (ISO time) and of each thread in `tracked`.
 * With nothing in `tracked`, only the threads whose latest run failed, was interrupted or was cancelled.
 * Opened read-only: this never writes to T3.
 */
export function readLatestRuns(dir, since, tracked = []) {
  const db = new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  try {
    const rows = db.prepare(latestRunsQuery(db, tracked)).all(since, ...tracked)
    if (!rows.length) return []
    const pairs = JSON.stringify(rows.map(row => [row.thread, row.run]))
    const failures = new Map()
    for (const row of db.prepare(RUN_FAILURES).all(pairs)) {
      if (row.failure) failures.set(row.thread_id, JSON.parse(row.failure))
    }
    const stops = new Set(db.prepare(RUN_STOPS).all(pairs).map(row => row.thread_id))
    return rows.map((row) => ({
      ...row,
      failure: failures.get(row.thread) ?? null,
      stopped: stops.has(row.thread),
      limitRecovery: row.limitRecovery ? JSON.parse(row.limitRecovery) : null,
    }))
  } finally {
    db.close()
  }
}

const RUNS = `
  SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL) AS found,
    COUNT(*) AS runs, COUNT(CASE WHEN status IN ('queued', 'preparing', 'starting', 'running', 'waiting') THEN 1 END) AS active
  FROM orchestration_v2_projection_runs WHERE thread_id = ?`

const RUNS_IDLE_MS = 250
const RUNS_CACHE_MAX = 8
const runsHandles = new Map()

function closeRunsHandle(file) {
  const entry = runsHandles.get(file)
  if (!entry) return
  runsHandles.delete(file)
  clearTimeout(entry.timer)
  try {
    entry.db.close()
  } catch {}
}

function openRunsHandle(file, st) {
  const cached = runsHandles.get(file)
  if (cached) {
    if (cached.dev === st.dev && cached.ino === st.ino) {
      cached.timer.refresh()
      return cached
    }
    closeRunsHandle(file)
  }
  while (runsHandles.size >= RUNS_CACHE_MAX) {
    closeRunsHandle(runsHandles.keys().next().value)
  }
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
  try {
    const stmt = db.prepare(RUNS)
    const timer = setTimeout(() => closeRunsHandle(file), RUNS_IDLE_MS).unref()
    const entry = { db, stmt, dev: st.dev, ino: st.ino, timer }
    runsHandles.set(file, entry)
    return entry
  } catch (error) {
    try {
      db.close()
    } catch {}
    throw error
  }
}

/**
 * Whether T3 has the thread, how many runs it has had and whether one is queued or running now, read
 * from T3's database in about a millisecond. Null when the database is missing or can't be read.
 */
export function threadRuns(dir, id) {
  const file = t3Database(dir)
  try {
    const st = statSync(file, { bigint: true, throwIfNoEntry: false })
    if (!st) {
      closeRunsHandle(file)
      return null
    }
    const { stmt } = openRunsHandle(file, st)
    const row = stmt.get(id, id)
    return { exists: row.found === 1, runs: row.runs, busy: row.active > 0 }
  } catch {
    closeRunsHandle(file)
    return null
  }
}

const missingThread = (dir, thread) => hasT3(dir)
  && readT3(dir, "SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL", thread).length === 0

/**
 * The live thread as T3 reports it, read with `t3 thread show`. Null when T3 refuses and its database
 * has no such thread or has it as deleted, undefined when the lookup itself failed. The CLI exits 1 for both.
 */
export function showThread({ t3, dir, thread }) {
  const out = spawnSync(t3, ["thread", "show", "--json", "--messages", "1", "--base-dir", dir, thread], { encoding: "utf8", timeout: 30_000 })
  if (out.status !== 0) return out.status && missingThread(dir, thread) ? null : undefined
  try {
    return JSON.parse(out.stdout).thread
  } catch {
    return undefined
  }
}

/** Poll without blocking on the CLI. An unreadable database leaves the thread unconfirmed until the next poll. */
export function showThreadLater({ t3, dir, thread }) {
  return new Promise(done => execFile(t3, ["thread", "show", "--json", "--messages", "1", "--base-dir", dir, thread], { encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
    try {
      if (error) return done(typeof error.code === "number" && missingThread(dir, thread) ? null : undefined)
      done(JSON.parse(stdout).thread)
    } catch {
      done(undefined)
    }
  }))
}

const GIT_ENV_OVERRIDES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]
const BARE_HEAD = /^(?:ref:|[\da-f]{40,64}\r?\n?$)/i

function isBareGitDir(dir) {
  const head = join(dir, "HEAD")
  const config = join(dir, "config")
  if (!statSync(head, { throwIfNoEntry: false })?.isFile() || !statSync(config, { throwIfNoEntry: false })?.isFile())
    return false
  try {
    return BARE_HEAD.test(readFileSync(head, "utf8").trim())
  } catch {
    return false
  }
}

function findGitDirs(root) {
  if (GIT_ENV_OVERRIDES.some(key => process.env[key])) return { kind: "fallback" }
  const rootStat = statSync(root, { throwIfNoEntry: false })
  if (!rootStat?.isDirectory()) return { kind: "none" }
  const resolvedRoot = resolve(root)
  if (isBareGitDir(resolvedRoot)) return { kind: "repo", gitDir: resolvedRoot, commonDir: resolvedRoot }
  for (let dir = resolvedRoot; ;) {
    const dotGit = join(dir, ".git")
    const st = statSync(dotGit, { throwIfNoEntry: false })
    if (st?.isDirectory()) return { kind: "repo", gitDir: dotGit, commonDir: dotGit }
    if (st?.isFile()) {
      let content
      try {
        content = readFileSync(dotGit, "utf8")
      } catch {
        return { kind: "fallback" }
      }
      const match = /^gitdir:[ \t]*(.+?)[ \t]*\r?(?:\n|$)/.exec(content)
      if (!match) return { kind: "fallback" }
      const gitDir = resolve(dir, match[1])
      let commonDir = gitDir
      const commondirFile = join(gitDir, "commondir")
      if (statSync(commondirFile, { throwIfNoEntry: false })?.isFile()) {
        try {
          const rel = readFileSync(commondirFile, "utf8").trim()
          if (!rel) return { kind: "fallback" }
          commonDir = resolve(gitDir, rel)
        } catch {
          return { kind: "fallback" }
        }
      }
      return { kind: "repo", gitDir, commonDir }
    }
    const parent = dirname(dir)
    if (parent === dir) return { kind: "none" }
    dir = parent
  }
}

function parseGitConfigHeader(line) {
  let i = 1
  const len = line.length
  const sectionStart = i
  while (i < len && /[A-Za-z0-9-]/.test(line[i])) i++
  if (i === sectionStart) return { fallback: true }
  const section = line.slice(sectionStart, i).toLowerCase()
  while (i < len && (line[i] === " " || line[i] === "\t")) i++
  let subsection = null
  if (i < len && line[i] === '"') {
    i++
    let sub = ""
    while (i < len && line[i] !== '"') {
      if (line[i] === "\\") {
        i++
        if (i >= len) return { fallback: true }
        sub += line[i]
      } else {
        sub += line[i]
      }
      i++
    }
    if (i >= len || line[i] !== '"') return { fallback: true }
    i++
    subsection = sub
    while (i < len && (line[i] === " " || line[i] === "\t")) i++
  }
  if (i >= len || line[i] !== "]") return { fallback: true }
  i++
  while (i < len && (line[i] === " " || line[i] === "\t")) i++
  if (i < len && line[i] !== "#" && line[i] !== ";") return { fallback: true }
  return { section, subsection }
}

function unescapeGitChar(ch) {
  if (ch === "\\" || ch === '"') return ch
  if (ch === "n") return "\n"
  if (ch === "t") return "\t"
  if (ch === "b") return "\b"
  return null
}

function parseGitConfigValue(raw) {
  let i = 0
  const len = raw.length
  while (i < len && (raw[i] === " " || raw[i] === "\t")) i++
  let out = ""
  let lastNonSpace = 0
  let inQuotes = false
  while (i < len) {
    const ch = raw[i]
    if (!inQuotes) {
      if (ch === "#" || ch === ";") break
      if (ch === '"') {
        inQuotes = true
        i++
        continue
      }
      if (ch === "\\") {
        if (i + 1 >= len) return { fallback: true }
        const unescaped = unescapeGitChar(raw[i + 1])
        if (unescaped === null) return { fallback: true }
        out += unescaped
        lastNonSpace = out.length
        i += 2
        continue
      }
      out += ch
      if (ch !== " " && ch !== "\t") lastNonSpace = out.length
      i++
    } else {
      if (ch === '"') {
        inQuotes = false
        lastNonSpace = out.length
        i++
        continue
      }
      if (ch === "\\") {
        if (i + 1 >= len) return { fallback: true }
        const unescaped = unescapeGitChar(raw[i + 1])
        if (unescaped === null) return { fallback: true }
        out += unescaped
        lastNonSpace = out.length
        i += 2
        continue
      }
      out += ch
      lastNonSpace = out.length
      i++
    }
  }
  if (inQuotes) return { fallback: true }
  return { value: out.slice(0, lastNonSpace) }
}

function parseGitConfigFile(text) {
  let section = null
  let subsection = null
  let originUrl
  let worktreeConfig = false
  let repoFormatVersion = 0
  let hasRemote = false
  const urlRules = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimStart()
    if (!line || line[0] === "#" || line[0] === ";") continue
    if (line[0] === "[") {
      const header = parseGitConfigHeader(line)
      if (header.fallback) return { fallback: true }
      section = header.section
      subsection = header.subsection
      if (section === "include" || section === "includeif") return { fallback: true }
      if (section === "remote") hasRemote = true
      continue
    }
    if (!section) return { fallback: true }
    const eq = line.indexOf("=")
    let key
    let val
    if (eq === -1) {
      const comment = line.search(/[#;]/)
      key = (comment === -1 ? line : line.slice(0, comment)).trim()
      if (key.endsWith("\\")) return { fallback: true }
      val = { value: "true" }
    } else {
      key = line.slice(0, eq).trim()
      val = parseGitConfigValue(line.slice(eq + 1))
      if (val.fallback) return { fallback: true }
    }
    const keyLower = key.toLowerCase()
    if (section === "remote" && subsection === "origin" && keyLower === "url") {
      if (!val.value) return { fallback: true }
      if (originUrl === undefined) originUrl = val.value
    } else if (section === "url" && subsection !== null) {
      if (keyLower === "insteadof") {
        if (eq === -1) return { fallback: true }
        urlRules.push({ base: subsection, prefix: val.value })
      } else if (keyLower === "pushinsteadof") {
        if (eq === -1) return { fallback: true }
      }
    } else if (section === "extensions" && subsection === null && keyLower === "worktreeconfig") {
      worktreeConfig = /^(?:true|yes|on|1)$/i.test(val.value)
    } else if (section === "core" && subsection === null && keyLower === "repositoryformatversion") {
      repoFormatVersion = Number.parseInt(val.value, 10) || 0
    }
  }
  return { originUrl, worktreeConfig, repoFormatVersion, urlRules, hasRemote }
}

function spawnOriginUrl(root) {
  const { status, stdout } = spawnSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" })
  return status === 0 ? stdout?.trim() || undefined : undefined
}

function applyInsteadOf(url, rules) {
  if (!url || !rules.length) return { url }
  let best = null
  let tied = false
  for (const rule of rules) {
    if (!url.startsWith(rule.prefix)) continue
    if (best === null || rule.prefix.length > best.prefix.length) {
      best = rule
      tied = false
    } else if (rule.prefix.length === best.prefix.length && rule.base !== best.base) {
      tied = true
    }
  }
  if (tied) return { fallback: true }
  if (!best) return { url }
  return { url: best.base + url.slice(best.prefix.length) }
}

// Parse global/XDG/system `[url]` `insteadOf` rules in-process; let Git resolve includes,
// global remotes, env overrides, or config parse errors.
function resolveGitUrlConfig() {
  const env = process.env
  if (env.GIT_CONFIG_COUNT || env.GIT_CONFIG_PARAMETERS) return { fallback: true }
  const home = homedir()
  const files = env.GIT_CONFIG_GLOBAL !== undefined
    ? (env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [])
    : [join(home, ".gitconfig"), join(env.XDG_CONFIG_HOME || join(home, ".config"), "git/config")]
  const noSystem = env.GIT_CONFIG_NOSYSTEM && !/^(?:0|false|no|off)$/i.test(env.GIT_CONFIG_NOSYSTEM)
  if (!noSystem) {
    const sysFile = env.GIT_CONFIG_SYSTEM !== undefined ? env.GIT_CONFIG_SYSTEM : "/etc/gitconfig"
    if (sysFile) files.push(sysFile)
  }
  const urlRules = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      if (error.code === "ENOENT") continue
      return { fallback: true }
    }
    const parsed = parseGitConfigFile(text)
    if (parsed.fallback || parsed.hasRemote) return { fallback: true }
    if (parsed.urlRules.length) urlRules.push(...parsed.urlRules)
  }
  return { fallback: false, urlRules }
}

function readOriginUrl(root, gitConfig) {
  if (typeof root !== "string" || !root) return undefined
  const found = findGitDirs(root)
  if (found.kind === "none") return undefined
  if (found.kind === "fallback" || gitConfig.fallback) return spawnOriginUrl(root)
  const configFile = join(found.commonDir, "config")
  let configText
  try {
    configText = readFileSync(configFile, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    return spawnOriginUrl(root)
  }
  const parsed = parseGitConfigFile(configText)
  if (parsed.fallback) return spawnOriginUrl(root)
  let url = parsed.originUrl
  let urlRules = parsed.urlRules.length ? [...gitConfig.urlRules, ...parsed.urlRules] : gitConfig.urlRules
  if (parsed.worktreeConfig && parsed.repoFormatVersion >= 1) {
    const wtConfigFile = join(found.gitDir, "config.worktree")
    if (statSync(wtConfigFile, { throwIfNoEntry: false })?.isFile()) {
      let wtText
      try {
        wtText = readFileSync(wtConfigFile, "utf8")
      } catch {
        return spawnOriginUrl(root)
      }
      const wt = parseGitConfigFile(wtText)
      if (wt.fallback) return spawnOriginUrl(root)
      if (url === undefined && wt.originUrl !== undefined) url = wt.originUrl
      if (wt.urlRules.length) urlRules = [...urlRules, ...wt.urlRules]
    }
  }
  if (url === undefined) return undefined
  const rewritten = applyInsteadOf(url, urlRules)
  if (rewritten.fallback) return spawnOriginUrl(root)
  return rewritten.url
}

/** `owner/repo` of a folder's `origin` remote. */
function originRepo(root, gitConfig) {
  const url = readOriginUrl(root, gitConfig)
  return /^(?:\w+:\/\/[^/]+\/|[^/]*:)(.+?)(?:\.git)?\/?$/.exec(url ?? "")?.[1]
}

/**
 * Ids of the T3 projects a name stands for, exact matches only: the id, title or
 * the `owner/repo` of the project's git remote. `t3 thread start` takes an id, not a name.
 */
export function t3Projects(dir, name) {
  if (!hasT3(dir)) return []
  const projects = readT3(dir, "SELECT project_id AS id, title, workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL AND archived_at IS NULL")
  const gitConfig = name.includes("/") ? resolveGitUrlConfig() : null
  const found = projects.filter(project => project.id === name || project.title === name
    || (gitConfig !== null && originRepo(project.root, gitConfig) === name))
  return found.map(project => project.id)
}

/**
 * Titles of T3's open projects that each name one project only, so `t3Projects` finds them again. The
 * project with the newest thread comes first.
 */
export function t3ProjectNames(dir) {
  if (!hasT3(dir)) return []
  return uniqueTitles(readT3(dir, PROJECT_NAMES))
}

const PROJECT_NAMES = `
    SELECT p.title FROM projection_projects p
    LEFT JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id AND t.deleted_at IS NULL
    WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
    GROUP BY p.project_id ORDER BY max(t.created_at) IS NULL, max(t.created_at) DESC, p.title`

function uniqueTitles(rows) {
  const titles = rows.map(row => row.title)
  const counts = new Map()
  for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1)
  return titles.filter(title => counts.get(title) === 1)
}

/**
 * Track the latest live timestamp per project without joining every thread to its project.
 * Removing a thread can change the order even when the newest thread overall stays put.
 */
function projectNamesKey(db) {
  const row = db.prepare(`
    SELECT (SELECT json_group_array(json_array(project_id, latest)) FROM (
      SELECT project_id, max(created_at) AS latest FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL GROUP BY project_id
    )) AS newest,
      (SELECT json_group_array(json_array(project_id, title)) FROM projection_projects
        WHERE deleted_at IS NULL AND archived_at IS NULL) AS projects`).get()
  return `${row.newest}:${row.projects}`
}

/** Read the signature and any refreshed names from the same SQLite snapshot. */
export function t3ProjectNamesSnapshot(dir, previous) {
  const db = new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  try {
    db.exec("BEGIN")
    const key = projectNamesKey(db)
    const names = previous?.key === key ? previous.names : uniqueTitles(db.prepare(PROJECT_NAMES).all())
    return { key, names }
  } finally {
    db.close()
  }
}

/** Every native session id a T3 provider thread runs. */
export function t3NativeIds(dir) {
  return readT3(dir, NATIVE_IDS).map(row => row.id)
}

/**
 * T3 Code threads by the native session id their provider runs. A thread that moved provider has several
 * sessions; `current` marks the one its latest run uses.
 */
export function t3Threads(dir, ids) {
  const found = new Map()
  // Only an absent database permits native routing. Denied access leaves ownership unknown.
  if (!ids.length || !statSync(t3Database(dir), { throwIfNoEntry: false })) return found
  const environmentId = t3Environment(dir)
  for (const row of readT3(dir, T3_THREADS, JSON.stringify(ids)))
    if (!found.has(row.native)) found.set(row.native, { environmentId, threadId: row.threadId, title: row.title, current: row.current === 1 })
  return found
}
