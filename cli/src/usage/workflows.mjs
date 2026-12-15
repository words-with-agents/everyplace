import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { shareDays, shareWorkflows } from "../share-workflows.mjs"
import { pairingKey } from "../files.mjs"
import { label } from "./label.mjs"
import { DAY, hasher } from "./store.mjs"
import { analyzeWorkflow, summarizeWorkflows } from "./workflow-library.mjs"
import { fleetLimitations, fleetTool, fleetUnavailable } from "./fleet-limitations.mjs"
import { decisionReport, decisionTool } from "./decisions.mjs"
import { workflowReport, workflowTools, workflowWindow } from "./workflow-report.mjs"

const requireHere = createRequire(import.meta.url)
let limitationsMod
const loadLimitations = () => (limitationsMod ??= requireHere("./limitations.mjs"))
let cachedLimitationSnapshot
function getLimitationSnapshot() {
  if (!cachedLimitationSnapshot) {
    const { distinctLimitationRows, limitationKey, validLimitationRow } = loadLimitations()
    cachedLimitationSnapshot = {
      name: "limitations", key: limitationKey, distinct: distinctLimitationRows,
      pick({ server, tool, feedback_type, reports, completed, blocked }) {
        const row = { server, tool, feedback_type, reports, completed, blocked }
        if (!validLimitationRow(row)) throw new Error("Invalid limitation summary.")
        return row
      },
    }
  }
  return cachedLimitationSnapshot
}

const utcDay = ms => new Date(ms).toISOString().slice(0, 10)
const firstDay = () => utcDay(Date.now() - 89 * DAY)
const codexTranscriptVersion = 1
const workflowFolder = (where, config) => join(where.data, "workflows", config ? pairingKey(config) : "local")
const hasLimitations = db => db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='limitation_days'").get()
const prunedDay = new Map()

function update(folder, write, read) {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, "workflows.db")
  const db = new DatabaseSync(file)
  try {
    chmodSync(file, 0o600)
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS days(day TEXT PRIMARY KEY, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS limitation_days(day TEXT PRIMARY KEY, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS limitations(day TEXT NOT NULL REFERENCES limitation_days(day) ON DELETE CASCADE, report TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS limitation_day ON limitations(day);
      CREATE TABLE IF NOT EXISTS runs(id TEXT NOT NULL, origin TEXT, day TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY (id, origin));
      CREATE INDEX IF NOT EXISTS run_day ON runs(day);
      CREATE INDEX IF NOT EXISTS run_origin ON runs(origin);
      CREATE TRIGGER IF NOT EXISTS removed AFTER DELETE ON runs BEGIN
        UPDATE days SET updated = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE day = old.day;
      END;
      BEGIN IMMEDIATE;
    `)
    const hash = hasher(db)
    const put = db.prepare("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?)")
    const touch = db.prepare("INSERT OR REPLACE INTO days VALUES (?, ?)")
    const first = firstDay()
    const dirtyDays = new Set()
    write(db, hash, (input, origin = null) => {
      const run = analyzeWorkflow({ ...input, hash })
      if (run.day < first || input.at > Date.now() + 300_000) return
      put.run(run.key, origin, run.day, JSON.stringify(run))
      dirtyDays.add(run.day)
    })
    if (dirtyDays.size) {
      const updatedAt = Date.now()
      for (const day of dirtyDays) touch.run(day, updatedAt)
    }
    const shouldPrune = prunedDay.get(folder) !== first
    if (shouldPrune) {
      db.prepare("DELETE FROM runs WHERE day < ?").run(first)
      db.prepare("DELETE FROM days WHERE day < ?").run(first)
      db.prepare("DELETE FROM limitation_days WHERE day < ?").run(first)
    }
    const result = read?.(db)
    db.exec("COMMIT")
    if (shouldPrune) {
      if (prunedDay.size > 128) prunedDay.clear()
      prunedDay.set(folder, first)
    }
    return result
  } finally {
    db.close()
  }
}

function readDays(db, { from = firstDay(), to = utcDay(Date.now()) } = {}) {
  if (!db) return []
  const days = db.prepare("SELECT day, updated FROM days WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)
  if (!days.length) return []
  const byDay = new Map()
  for (const row of db.prepare("SELECT day, evidence FROM runs WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)) {
    let list = byDay.get(row.day)
    if (!list) {
      list = []
      byDay.set(row.day, list)
    }
    list.push(JSON.parse(row.evidence))
  }
  return days.map(({ day, updated }) => ({
    day, complete: true, updatedAt: updated, rows: summarizeWorkflows(byDay.get(day) ?? []),
  }))
}

// Keep the day even when its last run disappears. Missing days have never been observed.
function readSnapshot(folder, read) {
  const file = join(folder, "workflows.db")
  if (!existsSync(file)) return read()
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN")
    return read(db)
  } finally {
    db.close()
  }
}

export function workflowDays(folder, range) {
  return readSnapshot(folder, db => readDays(db, range))
}

export function forgetLimitations(where, config, disconnect) {
  const file = join(workflowFolder(where, config), "workflows.db")
  if (!existsSync(file)) return disconnect()
  const db = new DatabaseSync(file)
  try {
    // Commit the deletion before dropping the pairing key. Keep writers out until they can see the disconnect.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")
    if (hasLimitations(db)) db.exec("DELETE FROM limitation_days; DELETE FROM meta WHERE key = 'limitationSync'")
    db.exec("COMMIT")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    disconnect()
  } finally {
    db.close()
  }
}

function saveLimitation(db, report) {
  const at = Date.now()
  const day = utcDay(at)
  db.prepare("INSERT INTO limitation_days VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET updated = excluded.updated").run(day, at)
  db.prepare("INSERT INTO limitations VALUES (?, ?)").run(day, JSON.stringify({ ...report, at }))
}

function readLimitations(db, { allowed, includeDetails, from = firstDay(), to = utcDay(Date.now()) } = {}) {
  if (!hasLimitations(db)) return []
  const days = db.prepare("SELECT day, updated FROM limitation_days WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)
  if (!days.length) return []
  const { summarizeLimitations } = loadLimitations()
  const sql = includeDetails
    ? "SELECT day, report FROM limitations WHERE day BETWEEN ? AND ? ORDER BY day"
    : "SELECT day, json_remove(report, '$.summary', '$.details') AS report FROM limitations WHERE day BETWEEN ? AND ? ORDER BY day"
  const byDay = new Map()
  for (const row of db.prepare(sql).all(from, to)) {
    let list = byDay.get(row.day)
    if (!list) {
      list = []
      byDay.set(row.day, list)
    }
    list.push(JSON.parse(row.report))
  }
  return days.map(({ day, updated }) => {
    const reports = byDay.get(day) ?? []
    return { day, complete: true, updatedAt: updated, rows: summarizeLimitations(reports, allowed), ...(includeDetails && { reports }) }
  })
}

export function localLimitations(where, config, query) {
  const { limitationReport } = loadLimitations()
  const range = workflowWindow(query?.days)
  return readSnapshot(workflowFolder(where, config), db =>
    limitationReport(readLimitations(db, { includeDetails: query?.includeDetails, ...range }), readDays(db, range), query))
}

const syncSetting = db => db?.prepare("SELECT value FROM meta WHERE key = 'limitationSync'").get()?.value

const safe = (server, tool) => label(server) === server && label(tool) === tool
const safePath = path => /^[\w-]+\.[\w-]+$/.test(path) && safe(...path.split("."))

export function workflowClient(where, config, values, checkPairing, send) {
  const sources = new Set(values["workflow-source"])
  const projects = new Set(values["workflow-project"]?.map(path => path && resolve(path)))
  const tools = new Set(values["workflow-tool"])
  if (sources.size || projects.size || tools.size) {
    if (!sources.size || !projects.size || projects.has("") || !tools.size || [...sources].some(source => !["claude", "codex", "t3"].includes(source))
        || [...tools].some(path => !safePath(path)))
      throw new Error("Select --workflow-source claude, codex or t3, --workflow-project <directory> and --workflow-tool <server.tool>.")
  }
  const page = values.page === undefined ? 1 : Number(values.page)
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000) throw new Error("Check the workflow page.")
  const share = values["share-workflows"]
  if (share && !config) throw new Error("Pair this computer before sharing workflows.")
  const writeReports = values["report-limitations"]
  const shareReports = values["share-limitations"]
  const allowed = new Set(values["limitation-tool"])
  if (shareReports && !config) throw new Error("Pair this computer before sharing limitation counts.")
  if ([...allowed].some(path => !safePath(path))) throw new Error("Use --limitation-tool <server.tool> for each name to share.")
  const folder = workflowFolder(where, config)
  const upload = body => send(config, body)
  async function syncLimitations() {
    if (!config) return
    const setting = readSnapshot(folder, syncSetting)
    if (!setting) return
    const { withdraw, names } = JSON.parse(setting)
    const requireCurrent = db => {
      checkPairing(true)
      if (syncSetting(db) !== setting) throw new Error("Limitation sharing changed.")
    }
    await shareDays({ ...getLimitationSnapshot(), withdraw }, folder, config.machineId, () => {
      return update(folder, db => {
        requireCurrent(db)
        if (!withdraw) {
          const now = Date.now()
          db.prepare("INSERT OR IGNORE INTO limitation_days VALUES (?, ?)").run(utcDay(now), now)
        }
      }, db => withdraw ? [] : readLimitations(db, { allowed: new Set(names) }))
    }, body => {
      // A watch process can outlive a pause or a change to the exact name grants.
      readSnapshot(folder, requireCurrent)
      return upload(body)
    })
    if (withdraw) update(folder, db => db.prepare("DELETE FROM meta WHERE key = 'limitationSync' AND value = ?").run(setting))
  }
  async function configureLimitations() {
    if (!config) throw new Error("Pair this computer before managing limitation sharing.")
    checkPairing(values.sync)
    if (!values.status) {
      const saved = update(folder, db => {
        checkPairing(values.sync)
        if (values.pause) {
          db.exec("DELETE FROM meta WHERE key = 'limitationSync' AND json_extract(value, '$.withdraw') = 0")
        } else {
          const setting = { revision: randomUUID(), withdraw: !!values.withdraw, names: [...allowed] }
          db.prepare("INSERT OR REPLACE INTO meta VALUES ('limitationSync', ?)").run(JSON.stringify(setting))
        }
      }, syncSetting)
      if (!values.pause) {
        try {
          await syncLimitations()
        } catch {
          checkPairing()
          if (readSnapshot(folder, syncSetting) !== saved)
            throw new Error("Could not sync limitation counts. Sharing changed. Check everyplace limitations --status.")
          if (values.withdraw)
            throw new Error("Automatic sharing is off. Withdrawal is pending. Run everyplace sync to retry.")
          throw new Error("Could not sync limitation counts. Automatic sharing is enabled and will retry. Run everyplace limitations --pause to stop.")
        }
      }
    }
    const setting = readSnapshot(folder, syncSetting)
    const { names = [], withdraw = false } = setting ? JSON.parse(setting) : {}
    return { sync: !!setting && !withdraw, tools: names, withdrawalPending: withdraw }
  }
  function refreshLimitations() {
    return update(folder, db => {
      if (values["clear-limitations"]) {
        db.exec("DELETE FROM limitations")
        db.prepare("UPDATE limitation_days SET updated = ?").run(Date.now())
      }
    }, db => readLimitations(db, { allowed }))
  }
  function refreshDays(sourcesMod) {
    if (values["clear-workflows"])
      return update(folder, db => db.exec("DELETE FROM runs; DELETE FROM meta WHERE key != 'limitationSync'; DROP TABLE IF EXISTS inputs; DROP TABLE IF EXISTS grants"), readDays)
    if (!sources.size && !share) return workflowDays(folder)
    try {
      return update(folder, (db, hash, save) => collect(db, hash, save, where.home, sources, projects, tools, share, sourcesMod), readDays)
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("Could not parse a workflow source. No snapshots were shared.")
      throw error
    }
  }
  const offered = values.workflows ? [...workflowTools] : []
  if (values.decisions) offered.push(decisionTool)
  const limTools = writeReports ? loadLimitations() : null
  if (limTools) offered.push(limTools.reportTool)
  if (values["fleet-limitations"]) offered.push(fleetTool)
  return {
    configureLimitations, syncLimitations,
    async refresh() {
      checkPairing()
      const sourcesMod = (sources.size || share) && !values["clear-workflows"]
        ? await import("./workflow-sources.mjs")
        : null
      const days = share
        ? await shareWorkflows(folder, config.machineId, () => refreshDays(sourcesMod), upload)
        : refreshDays(sourcesMod)
      const report = workflowReport("get_workflows", days, { page })
      if (shareReports || values["clear-limitations"]) {
        checkPairing()
        const { limitationReport } = loadLimitations()
        const snapshots = shareReports ? await shareDays(getLimitationSnapshot(), folder, config.machineId, refreshLimitations, upload) : refreshLimitations()
        report.limitations = limitationReport(snapshots, days, { page })
      }
      return report
    },
    tools: offered,
    instructions: limTools ? limTools.reportingInstructions + " Report text stays on this computer. Only opted-in counts and approved tool names sync." : undefined,
    async call(name, args) {
      try {
        if (name === "report_limitation") {
          const { parseFeedback } = loadLimitations()
          const report = await parseFeedback(args)
          const sharing = update(folder, db => {
            checkPairing()
            saveLimitation(db, report)
          }, syncSetting)
          if (sharing) setImmediate(() => syncLimitations().catch(() => {
            process.stderr.write("Limitation counts will retry on the next sync.\n")
          }))
          return { result: { content: [{ type: "text", text: "Report saved locally." }] } }
        }
        checkPairing()
        const report = name === fleetTool.name
          ? await fleetLimitations(config, checkPairing, args)
          : name === decisionTool.name ? decisionReport(where.data, config?.workspaceId)
          : workflowReport(name, workflowDays(folder, workflowWindow(args?.days)), args)
        return { result: { content: [{ type: "text", text: JSON.stringify(report) }] } }
      } catch {
        const text = name === "report_limitation"
          ? "Could not save report. Check the pairing and fields. Omit sensitive data."
          : name === fleetTool.name ? fleetUnavailable : "Check the pairing, workflow files and query."
        return { result: { isError: true, content: [{ type: "text", text }] } }
      }
    },
    record: values["collect-workflows"] && ((at, steps) => {
      try {
        checkPairing()
        // The gateway identifies this operation, never the caller's thread or retry.
        update(folder, (_db, _hash, save) => save({ source: "gateway", at, steps, eventId: randomUUID(), trusted: safe }))
      } catch {
        process.stderr.write("Could not save local workflow counts. Check the pairing and data directory.\n")
      }
    }),
  }
}

function collect(db, hash, save, home, sources, projects, tools, sharing, sourcesMod) {
  const { scanT3, scanTranscripts } = sourcesMod
  db.exec(`
    CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, source TEXT NOT NULL, stamp TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS grants(source TEXT PRIMARY KEY, scope TEXT NOT NULL);
    CREATE TEMP TABLE seen(id TEXT PRIMARY KEY);
  `)
  const scope = [...projects, ...tools].map(name => hash(name)).sort()
  const scopeSet = new Set(scope)
  for (const { source, scope: previous } of db.prepare("SELECT * FROM grants").all()) {
    if (!sources.has(source) && !sharing) continue
    if (!sources.has(source) || JSON.parse(previous).some(key => !scopeSet.has(key)))
      throw new Error("Include all previously selected workflow projects and tools for each source. Sharing requires all sources.")
  }
  const stamp = db.prepare("SELECT stamp FROM inputs WHERE id = ?")
  const remember = db.prepare("INSERT OR REPLACE INTO inputs VALUES (?, ?, ?)")
  const seen = db.prepare("INSERT INTO seen VALUES (?)")
  const remove = db.prepare("DELETE FROM runs WHERE origin = ?")
  const trusted = (server, tool) => tools.has(server + "." + tool) && safe(server, tool)
  for (const source of sources) {
    const visit = (path, revision, read) => {
      const id = hash(source, path)
      seen.run(id)
      const inputs = source === "codex" ? [scope, revision, codexTranscriptVersion] : [scope, revision]
      const next = hash(JSON.stringify(inputs))
      if (stamp.get(id)?.stamp === next) return
      remove.run(id)
      read(input => {
        const steps = input.steps.filter(step => trusted(step.server, step.tool))
        if (!steps.length && (!input.prompt || input.steps.length)) return
        save({ ...input, eventId: hash(id, input.eventId), steps, trusted }, id)
      })
      remember.run(id, source, next)
    }
    if (source === "t3") scanT3(home, projects, visit)
    else {
      const archived = db.prepare("SELECT 1 FROM meta WHERE key = 'archive'").get()
      if (scanTranscripts(home, source, projects, visit, archived))
        db.exec("INSERT OR IGNORE INTO meta VALUES ('archive', '1')")
    }
    db.prepare("INSERT OR REPLACE INTO grants VALUES (?, ?)").run(source, JSON.stringify(scope))
    db.prepare("DELETE FROM inputs WHERE source = ? AND id NOT IN (SELECT id FROM seen)").run(source)
  }
  // An unreadable source aborts the transaction before any day can be retracted.
  db.exec("DELETE FROM runs WHERE origin IS NOT NULL AND origin NOT IN (SELECT id FROM inputs)")
}
