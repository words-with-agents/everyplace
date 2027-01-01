import crypto from "node:crypto"
import { maintain, openLocalStore } from "../local-store.mjs"
import { existsSync, mkdirSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { shareDays, shareWorkflows } from "../share-workflows.mjs"
import { workflowFolder } from "../files.mjs"
import { label } from "./label.mjs"
import { DAY, hasher } from "./store.mjs"
import { analyzeWorkflow, summarizeWorkflows } from "./workflow-library.mjs"
import { workflowCounters, workflowReport, workflowWindow } from "./workflow-report.mjs"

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
// A new version must also retire version 2 resume cursors, whose kept runs came from the old one.
const codexTranscriptVersion = 1
const hasTable = (db, name) => Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
const hasLimitations = db => hasTable(db, "limitation_days")
const hasDaySummaries = db => hasTable(db, "day_summaries")
const hasLimitationDaySummaries = db => hasTable(db, "limitation_day_summaries")
const prunedDay = new Map()
const MAINTAIN_EVERY_MS = 3_600_000
const handles = new WeakMap()

const SCHEMA = `
  PRAGMA secure_delete = ON;
  PRAGMA recursive_triggers = ON;
  CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS days(day TEXT PRIMARY KEY, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS day_summaries(day TEXT PRIMARY KEY, summary TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS limitation_days(day TEXT PRIMARY KEY, updated INTEGER NOT NULL);
  -- 90-day rolling window, one cached grouped summary per day, pruned with limitation_days
  CREATE TABLE IF NOT EXISTS limitation_day_summaries(day TEXT PRIMARY KEY, summary TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS limitations(day TEXT NOT NULL REFERENCES limitation_days(day) ON DELETE CASCADE, report TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS limitation_day ON limitations(day);
  CREATE TABLE IF NOT EXISTS runs(id TEXT NOT NULL, origin TEXT, day TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY (id, origin));
  CREATE INDEX IF NOT EXISTS run_day ON runs(day);
  CREATE INDEX IF NOT EXISTS run_origin ON runs(origin);
  CREATE TRIGGER IF NOT EXISTS removed AFTER DELETE ON runs BEGIN
    UPDATE days SET updated = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE day = old.day;
  END;
  CREATE TRIGGER IF NOT EXISTS run_inserted AFTER INSERT ON runs BEGIN
    DELETE FROM day_summaries WHERE day = new.day;
  END;
  CREATE TRIGGER IF NOT EXISTS run_updated AFTER UPDATE ON runs BEGIN
    DELETE FROM day_summaries WHERE day = old.day OR day = new.day;
  END;
  CREATE TRIGGER IF NOT EXISTS run_deleted AFTER DELETE ON runs BEGIN
    DELETE FROM day_summaries WHERE day = old.day;
  END;
  CREATE TRIGGER IF NOT EXISTS day_deleted AFTER DELETE ON days BEGIN
    DELETE FROM day_summaries WHERE day = old.day;
  END;
  CREATE TRIGGER IF NOT EXISTS limitation_inserted AFTER INSERT ON limitations BEGIN
    DELETE FROM limitation_day_summaries WHERE day = new.day;
  END;
  CREATE TRIGGER IF NOT EXISTS limitation_updated AFTER UPDATE ON limitations BEGIN
    DELETE FROM limitation_day_summaries WHERE day = old.day OR day = new.day;
  END;
  CREATE TRIGGER IF NOT EXISTS limitation_deleted AFTER DELETE ON limitations BEGIN
    DELETE FROM limitation_day_summaries WHERE day = old.day;
  END;
  CREATE TRIGGER IF NOT EXISTS limitation_day_deleted AFTER DELETE ON limitation_days BEGIN
    DELETE FROM limitation_day_summaries WHERE day = old.day;
  END;
`

function openWorkflows(folder) {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return openLocalStore(join(folder, "workflows.db"))
}

function handleState(db) {
  let state = handles.get(db)
  if (!state) {
    state = {
      schemaReady: false, maintainAt: undefined, hash: undefined, versionQuery: undefined, dataVersion: undefined,
      put: undefined, touch: undefined, getSummary: undefined, hasRun: undefined, putSummary: undefined, dayRuns: undefined,
    }
    handles.set(db, state)
  }
  return state
}

function foldWorkflowSummary(rows, delta) {
  if (!delta.length) return rows
  if (!rows.length) return delta
  const byKey = new Map()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    byKey.set(`${row.source}/${row.intent}/${row.actor}/${row.server}/${row.tool}`, row)
  }
  for (let i = 0; i < delta.length; i++) {
    const add = delta[i]
    const key = `${add.source}/${add.intent}/${add.actor}/${add.server}/${add.tool}`
    const row = byKey.get(key)
    if (!row) {
      rows.push(add)
      byKey.set(key, add)
    } else {
      for (let j = 0; j < workflowCounters.length; j++) {
        const field = workflowCounters[j]
        row[field] += add[field]
      }
    }
  }
  return rows
}

function update(folder, write, read, connection) {
  const db = connection ?? openWorkflows(folder)
  try {
    const state = handleState(db)
    if (!state.schemaReady) {
      db.exec(SCHEMA)
      state.schemaReady = true
    }
    // runs, days, day_summaries (one cached summary per day), limitation_days (and limitations, by cascade) and limitation_day_summaries (one cached summary per day) already age out with the 90-day window below; meta, inputs and grants are state.
    // unrelated follows inputs. An older CLI removes an input without its cursor, so the hourly pass removes those.
    const now = Date.now()
    if (state.maintainAt === undefined || now - state.maintainAt >= MAINTAIN_EVERY_MS) {
      const budgets = hasTable(db, "unrelated") && hasTable(db, "inputs")
        ? [{ table: "unrelated", where: "id NOT IN (SELECT id FROM inputs)" }]
        : []
      maintain(db, { name: "workflows", now, budgets })
      state.maintainAt = now
    }
    db.exec("BEGIN IMMEDIATE")
    let result
    let first
    let shouldPrune = false
    let hash
    let dataVersion
    try {
      // Another connection can clear the salt between pooled writes.
      if (connection) {
        state.versionQuery ??= db.prepare("PRAGMA data_version")
        dataVersion = state.versionQuery.get().data_version
      }
      hash = state.hash && state.dataVersion === dataVersion ? state.hash : hasher(db)
      const put = state.put ??= db.prepare("INSERT OR REPLACE INTO runs VALUES (?, ?, ?, ?)")
      const touch = state.touch ??= db.prepare("INSERT OR REPLACE INTO days VALUES (?, ?)")
      first = firstDay()
      const dirtyDays = new Set()
      write(db, hash, (input, origin = null, onBeforeInsert) => {
        const run = analyzeWorkflow({ ...input, hash })
        if (run.day < first) return
        if (input.at > Date.now() + 300_000) return { future: true }
        onBeforeInsert?.(run)
        put.run(run.key, origin, run.day, JSON.stringify(run))
        dirtyDays.add(run.day)
      })
      if (dirtyDays.size) {
        const updatedAt = Date.now()
        for (const day of dirtyDays) touch.run(day, updatedAt)
      }
      shouldPrune = prunedDay.get(folder) !== first
      if (shouldPrune) {
        db.prepare("DELETE FROM runs WHERE day < ?").run(first)
        db.prepare("DELETE FROM days WHERE day < ?").run(first)
        db.prepare("DELETE FROM day_summaries WHERE day < ?").run(first)
        db.prepare("DELETE FROM limitation_days WHERE day < ?").run(first)
        db.prepare("DELETE FROM limitation_day_summaries WHERE day < ?").run(first)
      }
      result = read?.(db)
      db.exec("COMMIT")
    } catch (error) {
      if (db.isTransaction) try { db.exec("ROLLBACK") } catch {}
      throw error
    }
    if (handles.get(db) === state) {
      state.hash = hash
      state.dataVersion = dataVersion
    }
    if (shouldPrune) {
      if (prunedDay.size > 128) prunedDay.clear()
      prunedDay.set(folder, first)
    }
    return result
  } finally {
    if (!connection) db.close()
  }
}

function readDays(db, { from = firstDay(), to = utcDay(Date.now()) } = {}, server, { writeCache = false } = {}) {
  if (!db) return []
  const cached = hasDaySummaries(db)
  const days = db.prepare(cached
    ? "SELECT d.day, d.updated, s.summary FROM days d LEFT JOIN day_summaries s ON s.day = d.day WHERE d.day BETWEEN ? AND ? ORDER BY d.day"
    : "SELECT day, updated, NULL AS summary FROM days WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)
  if (!days.length) return []
  let runs
  let putSummary
  const name = server && JSON.stringify(server)
  return days.map(({ day, updated, summary }) => {
    if (summary !== null) {
      // JSON.stringify wrote the summary, so a server it lists appears in exactly this encoding.
      const parsed = name && !summary.includes(name) ? [] : JSON.parse(summary)
      return { day, complete: true, updatedAt: updated, rows: server ? parsed.filter(row => row.server === server) : parsed }
    }
    // Use the day index so only one day of raw evidence stays in memory.
    // Match whole runs before decoding, keeping every copy in insertion order
    // so summarizeWorkflows picks the same last copy as the unfiltered report.
    runs ??= db.prepare(server
      ? "SELECT evidence FROM runs WHERE day = ? AND id IN (SELECT id FROM runs WHERE day = ? AND instr(evidence, ?)) ORDER BY rowid"
      : "SELECT evidence FROM runs WHERE day = ? ORDER BY rowid")
    const rows = summarizeWorkflows((name ? runs.all(day, day, name) : runs.all(day)).map(row => JSON.parse(row.evidence)))
    if (writeCache && cached && !server) {
      putSummary ??= db.prepare("INSERT OR REPLACE INTO day_summaries VALUES (?, ?)")
      putSummary.run(day, JSON.stringify(rows))
    }
    return { day, complete: true, updatedAt: updated, rows: server ? rows.filter(row => row.server === server) : rows }
  })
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

export function workflowDays(folder, range, server) {
  return readSnapshot(folder, db => readDays(db, range, server))
}

export function forgetLimitations(where, config, disconnect) {
  const file = join(workflowFolder(where, config), "workflows.db")
  if (!existsSync(file)) return disconnect()
  const db = new DatabaseSync(file)
  try {
    // Commit the deletion before dropping the pairing key. Keep writers out until they can see the disconnect.
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")
    if (hasLimitations(db)) {
      db.exec("DELETE FROM limitation_days; DELETE FROM meta WHERE key = 'limitationSync'")
      if (hasLimitationDaySummaries(db)) db.exec("DELETE FROM limitation_day_summaries")
    }
    db.exec("COMMIT")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    disconnect()
  } finally {
    db.close()
  }
}

const LIMITATION_DAY_SUMMARY_SQL = `
  SELECT
    CASE WHEN json_type(report, '$.tool_name') = 'text' AND json_extract(report, '$.tool_name') != ''
      THEN json_extract(report, '$.tool_name') ELSE NULL END AS tool_name,
    json_extract(report, '$.feedback_type') AS feedback_type,
    count(*) AS reports,
    sum(CASE WHEN json_type(report, '$.task_completed') = 'true' THEN 1 ELSE 0 END) AS completed,
    sum(CASE WHEN json_type(report, '$.task_completed') = 'false' THEN 1 ELSE 0 END) AS blocked
  FROM limitations
  WHERE day = ?`

const prepareLimitationDaySummary = (db, filterServer) => db.prepare(
  LIMITATION_DAY_SUMMARY_SQL
  + (filterServer ? " AND instr(json_extract(report, '$.tool_name'), ?) = 1" : "")
  + " GROUP BY 1, 2 ORDER BY min(rowid)",
)

function summarizeCachedLimitations(entries, allowed, server, resolved) {
  const { limitationKey, summarizeLimitations } = loadLimitations()
  const prefix = server ? server + "." : null
  const groups = new Map()
  for (let i = 0; i < entries.length; i++) {
    const [toolName, feedbackType, reports, completed, blocked] = entries[i]
    if (prefix && (typeof toolName !== "string" || !toolName.startsWith(prefix))) continue
    const dimKey = `${toolName === null ? "\x01" : toolName}\0${feedbackType === null ? "\x01" : feedbackType}`
    let dim = resolved.get(dimKey)
    if (!dim) {
      const [base] = summarizeLimitations([{ tool_name: toolName, feedback_type: feedbackType }], allowed)
      dim = { server: base.server, tool: base.tool, feedback_type: base.feedback_type, key: limitationKey(base) }
      resolved.set(dimKey, dim)
    }
    let row = groups.get(dim.key)
    if (!row) {
      row = { server: dim.server, tool: dim.tool, feedback_type: dim.feedback_type, reports, completed, blocked }
      groups.set(dim.key, row)
    } else {
      row.reports += reports
      row.completed += completed
      row.blocked += blocked
    }
  }
  return [...groups.values()]
}

function saveLimitation(db, report) {
  const at = Date.now()
  const day = utcDay(at)
  const cached = hasLimitationDaySummaries(db)
  const existing = cached
    ? db.prepare("SELECT summary FROM limitation_day_summaries WHERE day = ?").get(day)?.summary
    : undefined
  db.prepare("INSERT INTO limitation_days VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET updated = excluded.updated").run(day, at)
  db.prepare("INSERT INTO limitations VALUES (?, ?)").run(day, JSON.stringify({ ...report, at }))
  if (cached) {
    let entries
    if (existing !== undefined) {
      entries = JSON.parse(existing)
      const toolName = typeof report.tool_name === "string" && report.tool_name ? report.tool_name : null
      const feedbackType = report.feedback_type ?? null
      const completed = report.task_completed === true ? 1 : 0
      const blocked = report.task_completed === false ? 1 : 0
      const hit = entries.find(entry => entry[0] === toolName && entry[1] === feedbackType)
      if (hit) {
        hit[2] += 1
        hit[3] += completed
        hit[4] += blocked
      } else {
        entries.push([toolName, feedbackType, 1, completed, blocked])
      }
    } else {
      entries = prepareLimitationDaySummary(db, false).all(day)
        .map(row => [row.tool_name, row.feedback_type, row.reports, row.completed, row.blocked])
    }
    db.prepare("INSERT OR REPLACE INTO limitation_day_summaries VALUES (?, ?)").run(day, JSON.stringify(entries))
  }
}

function readLimitations(db, { allowed, includeDetails, server, from = firstDay(), to = utcDay(Date.now()), writeCache = false } = {}) {
  if (!hasLimitations(db)) return []
  if (includeDetails) {
    const days = db.prepare("SELECT day, updated FROM limitation_days WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)
    if (!days.length) return []
    const { summarizeLimitations } = loadLimitations()
    const query = db.prepare("SELECT report FROM limitations WHERE day = ?"
      + (server ? " AND instr(json_extract(report, '$.tool_name'), ?) = 1" : ""))
    const filter = server ? [server + "."] : []
    return days.map(({ day, updated }) => {
      const reports = query.all(day, ...filter).map(row => JSON.parse(row.report))
      return { day, complete: true, updatedAt: updated, rows: summarizeLimitations(reports, allowed), reports }
    })
  }
  const cached = hasLimitationDaySummaries(db)
  const days = db.prepare(cached
    ? "SELECT d.day, d.updated, s.summary FROM limitation_days d LEFT JOIN limitation_day_summaries s ON s.day = d.day WHERE d.day BETWEEN ? AND ? ORDER BY d.day"
    : "SELECT day, updated, NULL AS summary FROM limitation_days WHERE day BETWEEN ? AND ? ORDER BY day").all(from, to)
  if (!days.length) return []
  let summarizeDay
  let putSummary
  const resolved = new Map()
  const sqlFilter = Boolean(server) && !(writeCache && cached)
  const filterPrefix = server ? server + "." : null
  return days.map(({ day, updated, summary }) => {
    let entries
    if (summary !== null) {
      entries = JSON.parse(summary)
    } else {
      summarizeDay ??= prepareLimitationDaySummary(db, sqlFilter)
      entries = (sqlFilter ? summarizeDay.all(day, filterPrefix) : summarizeDay.all(day))
        .map(row => [row.tool_name, row.feedback_type, row.reports, row.completed, row.blocked])
      if (writeCache && cached) {
        putSummary ??= db.prepare("INSERT OR REPLACE INTO limitation_day_summaries VALUES (?, ?)")
        putSummary.run(day, JSON.stringify(entries))
      }
    }
    return { day, complete: true, updatedAt: updated, rows: summarizeCachedLimitations(entries, allowed, server, resolved) }
  })
}

export function localLimitations(where, config, query) {
  const { limitationReport } = loadLimitations()
  const range = workflowWindow(query?.days)
  return readSnapshot(workflowFolder(where, config), db =>
    limitationReport(readLimitations(db, { includeDetails: query?.includeDetails, server: query?.server, ...range }), readDays(db, range, query?.server), query))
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
    // Recheck the grant after each response before sending another day.
    await shareDays({ ...getLimitationSnapshot(), withdraw, concurrency: 1 }, folder, config.machineId, () => {
      return update(folder, db => {
        requireCurrent(db)
        if (!withdraw) {
          const now = Date.now()
          db.prepare("INSERT OR IGNORE INTO limitation_days VALUES (?, ?)").run(utcDay(now), now)
        }
      }, db => withdraw ? [] : readLimitations(db, { allowed: new Set(names), writeCache: true }))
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
          const setting = { revision: crypto.randomUUID(), withdraw: !!values.withdraw, names: [...allowed] }
          db.prepare("INSERT OR REPLACE INTO meta VALUES ('limitationSync', ?)").run(JSON.stringify(setting))
        }
      }, syncSetting)
      if (!values.pause) {
        try {
          await syncLimitations()
        } catch {
          checkPairing()
          if (readSnapshot(folder, syncSetting) !== saved)
            throw new Error("Could not sync limitation counts. Sharing changed. Check everyplace limitations sharing status.")
          if (values.withdraw)
            throw new Error("Automatic sharing is off. Withdrawal is pending. Run everyplace sync to retry.")
          throw new Error("Could not sync limitation counts. Automatic sharing is enabled and will retry. Run everyplace limitations sharing pause to stop.")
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
        db.exec("DELETE FROM limitations; DELETE FROM limitation_day_summaries")
        db.prepare("UPDATE limitation_days SET updated = ?").run(Date.now())
      }
    }, db => readLimitations(db, { allowed, writeCache: true }))
  }
  function refreshDays(sourcesMod) {
    const readCachedDays = db => readDays(db, undefined, undefined, { writeCache: true })
    if (values["clear-workflows"]) {
      close()
      return update(folder, db => {
        db.exec("DELETE FROM runs; DELETE FROM day_summaries; DELETE FROM meta WHERE key != 'limitationSync'; DROP TABLE IF EXISTS inputs; DROP TABLE IF EXISTS grants; DROP TABLE IF EXISTS unrelated")
        handles.delete(db)
      }, readCachedDays)
    }
    if (!sources.size && !share) return workflowDays(folder, workflowWindow()) // the report covers these days, sharing needs all of them
    try {
      return update(folder, (db, hash, save) => collect(db, hash, save, where.home, sources, projects, tools, share, sourcesMod), readCachedDays)
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("Could not parse a workflow source. No snapshots were shared.")
      throw error
    }
  }
  // Closing the last connection checkpoints the WAL. Share a handle for a burst of
  // replies, with a fixed deadline so unpair can still take its exclusive lock.
  let recorder, release
  function close() {
    clearTimeout(release)
    recorder?.close()
    recorder = undefined
  }
  return {
    configureLimitations, syncLimitations, close,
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
    report(name, query) {
      checkPairing()
      return workflowReport(name, workflowDays(folder, workflowWindow(query?.days), query?.server), query)
    },
    async saveReport(report) {
      const sharing = update(folder, db => {
        checkPairing()
        saveLimitation(db, report)
      }, syncSetting)
      if (sharing) setImmediate(() => syncLimitations().catch(() => {
        process.stderr.write("Limitation counts will retry on the next sync.\n")
      }))
    },
    record: values["collect-workflows"] && ((at, steps) => {
      try {
        checkPairing()
        if (!recorder) {
          recorder = openWorkflows(folder)
          release = setTimeout(close, 250).unref()
        }
        // The gateway identifies this operation, never the caller's thread or retry.
        let recordedRun
        let existingSummary
        let existed = false
        update(folder, (db, _hash, save) => {
          const state = handleState(db)
          const getSummary = state.getSummary ??= db.prepare("SELECT summary FROM day_summaries WHERE day = ?")
          const hasRun = state.hasRun ??= db.prepare("SELECT 1 FROM runs WHERE id = ? LIMIT 1")
          save({ source: "gateway", at, steps, eventId: crypto.randomUUID(), trusted: safe }, null, run => {
            recordedRun = run
            existingSummary = getSummary.get(run.day)?.summary
            existed = Boolean(hasRun.get(run.key))
          })
        }, db => {
          if (!recordedRun) return
          const state = handleState(db)
          const putSummary = state.putSummary ??= db.prepare("INSERT OR REPLACE INTO day_summaries VALUES (?, ?)")
          let rows
          if (existingSummary !== undefined && !existed) {
            rows = foldWorkflowSummary(JSON.parse(existingSummary), summarizeWorkflows([recordedRun]))
          } else {
            const dayRuns = state.dayRuns ??= db.prepare("SELECT evidence FROM runs WHERE day = ? ORDER BY rowid")
            rows = summarizeWorkflows(dayRuns.all(recordedRun.day).map(row => JSON.parse(row.evidence)))
          }
          putSummary.run(recordedRun.day, JSON.stringify(rows))
        }, recorder)
      } catch {
        close()
        process.stderr.write("Could not save local workflow counts. Check the pairing and data directory.\n")
      }
    }),
  }
}

function collect(db, hash, save, home, sources, projects, tools, sharing, sourcesMod) {
  const { RELATED_CURSOR_VERSION, scanT3, scanTranscripts } = sourcesMod
  db.exec(`
    CREATE TABLE IF NOT EXISTS inputs(id TEXT PRIMARY KEY, source TEXT NOT NULL, stamp TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS grants(source TEXT PRIMARY KEY, scope TEXT NOT NULL);
    -- Where to resume a transcript of 1 MiB or more. A version 1 cursor marks one that never entered a selected project.
    -- Version 2 marks one that did: it resumes at the start of the open turn and names the run that turn recorded.
    -- At most one row per input, overwritten as the file grows and removed with its input, when a full read cannot be
    -- resumed (a repeated run key, a run dated in the future or a turn open since the first line), or by --clear-workflows.
    CREATE TABLE IF NOT EXISTS unrelated(id TEXT PRIMARY KEY, scope TEXT NOT NULL, cursor TEXT NOT NULL);
    CREATE TEMP TABLE seen(id TEXT PRIMARY KEY);
  `)
  const scope = [...projects, ...tools].map(name => hash(name)).sort()
  const scopeSet = new Set(scope)
  const scopeHash = hash(JSON.stringify(scope))
  for (const { source, scope: previous } of db.prepare("SELECT * FROM grants").all()) {
    if (!sources.has(source) && !sharing) continue
    if (!sources.has(source) || JSON.parse(previous).some(key => !scopeSet.has(key)))
      throw new Error("Include all previously selected workflow projects and tools for each source. Sharing requires all sources.")
  }
  const stamp = db.prepare("SELECT stamp FROM inputs WHERE id = ?")
  const grant = db.prepare(`INSERT INTO grants (source, scope) VALUES (?, ?)
    ON CONFLICT(source) DO UPDATE SET scope = excluded.scope WHERE grants.scope IS NOT excluded.scope`)
  const remember = db.prepare("INSERT OR REPLACE INTO inputs VALUES (?, ?, ?)")
  const seen = db.prepare("INSERT INTO seen VALUES (?)")
  const remove = db.prepare("DELETE FROM runs WHERE origin = ?")
  const removeRun = db.prepare("DELETE FROM runs WHERE id = ? AND origin = ?")
  const hasRun = db.prepare("SELECT 1 FROM runs WHERE id = ? AND origin = ?")
  const renew = db.prepare("INSERT OR REPLACE INTO runs SELECT * FROM runs WHERE origin = ? ORDER BY rowid")
  const dropInputs = db.prepare("DELETE FROM inputs WHERE source = ? AND id NOT IN (SELECT id FROM seen) RETURNING id")
  const unrelated = db.prepare("SELECT cursor FROM unrelated WHERE id = ? AND scope = ?")
  const keepUnrelated = db.prepare("INSERT OR REPLACE INTO unrelated VALUES (?, ?, ?)")
  const forgetUnrelated = db.prepare("DELETE FROM unrelated WHERE id = ?")
  const dropped = []
  const trusted = (server, tool) => tools.has(server + "." + tool) && safe(server, tool)
  for (const source of sources) {
    const visit = (path, revision, read) => {
      const id = hash(source, path)
      seen.run(id)
      const inputs = source === "codex" ? [scope, revision, codexTranscriptVersion] : [scope, revision]
      const next = hash(JSON.stringify(inputs))
      const previous = stamp.get(id)?.stamp
      if (previous === next) return
      const saved = unrelated.get(id, scopeHash)?.cursor
      let cursor = saved && JSON.parse(saved)
      // A CLI older than these cursors can replace or drop the runs and leave the cursor behind.
      if (cursor?.v === RELATED_CURSOR_VERSION && cursor.stamp !== previous) cursor = undefined
      if (cursor?.v !== RELATED_CURSOR_VERSION) remove.run(id)
      let resumable = true
      let last
      const result = read(input => {
        const steps = input.steps.filter(step => trusted(step.server, step.tool))
        if (!steps.length && (!input.prompt || input.steps.length)) return
        const skipped = save({ ...input, eventId: hash(id, input.eventId), steps, trusted }, id, run => {
          if (hasRun.get(run.key, id)) resumable = false
          last = { key: run.key, offset: input.turnOffset }
        })
        if (skipped?.future) resumable = false
      }, {
        cursor,
        onResume() {
          if (cursor.open) removeRun.run(cursor.open, id)
          // Reports keep the last copy of a run, so this transcript's copies become the newest, as after a full read.
          // The delete trigger touches their days.
          renew.run(id)
        },
        onFull: () => remove.run(id),
      })
      if (result?.cursor && resumable) {
        const open = last?.offset >= result.cursor.offset ? last.key : null
        keepUnrelated.run(id, scopeHash, JSON.stringify(result.cursor.v === RELATED_CURSOR_VERSION ? { ...result.cursor, open, stamp: next } : result.cursor))
      } else forgetUnrelated.run(id)
      remember.run(id, source, next)
    }
    if (source === "t3") scanT3(home, projects, visit)
    else {
      const archived = db.prepare("SELECT 1 FROM meta WHERE key = 'archive'").get()
      if (scanTranscripts(home, source, projects, visit, archived))
        db.exec("INSERT OR IGNORE INTO meta VALUES ('archive', '1')")
    }
    grant.run(source, JSON.stringify(scope))
    for (const row of dropInputs.all(source)) dropped.push(row.id)
  }
  // An unreadable source aborts the transaction before any day can be retracted.
  if (dropped.length) {
    const ids = JSON.stringify(dropped)
    db.prepare("DELETE FROM runs WHERE origin IN (SELECT value FROM json_each(?))").run(ids)
    db.prepare("DELETE FROM unrelated WHERE id IN (SELECT value FROM json_each(?))").run(ids)
  }
}
