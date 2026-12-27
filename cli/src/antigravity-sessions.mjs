import { existsSync, statSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { crc32 } from "node:zlib"
import { mapConcurrent } from "./map-concurrent.mjs"

// Antigravity CLI conversations as an @agntn/sessions source with the `files`, `locate`, `read`,
// `resume`, `tail` and `summaries` that `link-sessions.mjs` uses. Ported from the Antigravity
// source in agntn/sessions (MIT, commit cf6b16f), which no release has yet: swap this for
// `createSource("antigravity", { path })` once one does. Each conversation is a SQLite file whose
// `steps` rows hold one protobuf message each.

const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const SYSTEM_MESSAGE = 101
const GENERIC = 132
const DONE = 3
const ERROR = 7
/** Statuses of a step the CLI is still writing, so a read stops before it. */
const UNFINISHED = new Set([1, 2, 8, 9, 11])
const UNFINISHED_SQL = "1, 2, 8, 9, 11"
const MESSAGE_TYPES = new Set([USER_INPUT, PLANNER_RESPONSE, SYSTEM_MESSAGE, GENERIC])
const MESSAGE_TYPES_SQL = `${USER_INPUT}, ${PLANNER_RESPONSE}, ${SYSTEM_MESSAGE}, ${GENERIC}`
const TAIL_CACHE_MAX = 64
const RACY_MS = 2000
const FULL_SWEEP_MS = 5 * 60_000
const FS_CONCURRENCY = 16
const TAIL_BATCH_MAX = 256
const UTF8 = new TextDecoder()
const absent = error => (error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : Promise.reject(error))
const safeId = id => typeof id === "string" && id.length > 0 && !id.includes("/") && !id.includes("\\") && !id.includes("..")

/** The fields of one protobuf message in wire order: a number for a varint, bytes when length-delimited. None when it doesn't parse. */
function wireFields(bytes) {
  let at = 0
  const varint = () => {
    let value = 0
    for (let scale = 1, read = 0; read < 10; read++, scale *= 0x80) {
      const byte = bytes[at++]
      if (byte === undefined) return undefined
      value += (byte & 0x7f) * scale
      if (byte < 0x80) return value
    }
    return undefined
  }
  const fields = []
  while (at < bytes.length) {
    const key = varint()
    if (key === undefined || key < 8) return []
    const type = key % 8
    const width = type === 0 ? 0 : type === 2 ? varint() : { 1: 8, 5: 4 }[type]
    const value = type === 0 ? varint() : bytes.subarray(at, at + width)
    if (value === undefined || width === undefined || at + width > bytes.length) return []
    fields.push({ number: Math.floor(key / 8), value })
    at += width
  }
  return fields
}

const all = (fields, number) => fields.filter(field => field.number === number).map(field => field.value)
const children = (fields, number) => all(fields, number).filter(value => value instanceof Uint8Array).map(wireFields)
/** A nested message. Several copies merge, as protobuf merges them. */
const child = (fields, number) => children(fields, number).flat()
const text = (fields, number) => {
  const value = all(fields, number).at(-1)
  return value instanceof Uint8Array ? UTF8.decode(value) || undefined : undefined
}
const hasText = (fields, number) => {
  const value = all(fields, number).at(-1)
  if (!(value instanceof Uint8Array) || value.length === 0) return false
  // TextDecoder strips a leading 3-byte UTF-8 BOM, so any longer byte slice decodes non-empty.
  return value.length > 3 || UTF8.decode(value).length > 0
}
const number = (fields, at) => {
  const value = all(fields, at).at(-1)
  return typeof value === "number" ? value : undefined
}

/** The role and blocks of a step, or undefined for a step that isn't part of the transcript. */
function turn({ type, status, fields }) {
  const said = value => value ? [{ type: "text", text: value }] : []
  if (type === USER_INPUT) return ["user", said(text(child(fields, 19), 2))]
  if (type === SYSTEM_MESSAGE) return ["user", said(text(child(fields, 114), 1))]
  if (type === PLANNER_RESPONSE) {
    const response = child(fields, 20)
    const calls = children(response, 7).map(call => ({ type: "tool_call", toolCallId: text(call, 1) ?? "", toolName: text(call, 2) ?? "", toolInput: text(call, 3) ?? "" }))
    return ["assistant", [...said(text(response, 1) ?? text(response, 8)), ...calls]]
  }
  if (type === GENERIC) {
    const toolCallId = text(child(child(fields, 5), 4), 1)
    const error = child(fields, 31)
    const result = text(child(child(fields, 140), 2), 1) ?? text(error, 1) ?? text(error, 2) ?? text(error, 3) ?? ""
    return ["tool", toolCallId ? [{ type: "tool_result", toolCallId, text: result, ...(status === DONE || status === ERROR) && { isError: status === ERROR } }] : []]
  }
  return undefined
}

/** The folder a summary row names, or undefined for a row with no usable `file:` URI. */
function folderOf(uris) {
  try {
    const [first] = JSON.parse(uris || "[]")
    return typeof first === "string" && first.startsWith("file:") ? fileURLToPath(first) : undefined
  } catch {
    return undefined
  }
}

function summaryRow(row) {
  if (!row) return {}
  const cwd = folderOf(row.uris)
  return { ...(typeof row.title === "string" && row.title && { title: row.title }), ...(cwd && { cwd }) }
}

/** Read only this conversation's title and folder, even when resuming a single step. */
function summary(dataDir, id) {
  const path = join(dataDir, "conversation_summaries.db")
  if (!existsSync(path)) return {}
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return summaryRow(db.prepare("SELECT title, workspace_uris AS uris FROM conversation_summaries WHERE conversation_id = ?").get(id))
  } catch {
    // Without its summaries a conversation still lists, untitled.
    return {}
  } finally {
    db?.close()
  }
}

/** Batch-read titles and folders for many conversations from `conversation_summaries.db` in one open. */
export function antigravitySummaries(dataDir, ids) {
  const out = new Map()
  if (!ids.length) return out
  const path = join(dataDir, "conversation_summaries.db")
  if (!existsSync(path)) return out
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const rows = db.prepare(
      "SELECT conversation_id AS id, title, workspace_uris AS uris FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(ids))
    for (const row of rows) {
      const meta = summaryRow(row)
      if (Object.keys(meta).length > 0) out.set(row.id, meta)
    }
  } catch {
    // Without its summaries conversations still list, untitled.
  } finally {
    db?.close()
  }
  return out
}

function decodeMessage(id, context, row, payload) {
  const fields = wireFields(payload)
  const [role, blocks] = turn({ type: row.type, status: row.status, fields }) ?? []
  if (!blocks?.length) return undefined
  const time = child(child(fields, 5), 1)
  const seconds = number(time, 1)
  if (seconds === undefined) return undefined
  const timestamp = seconds * 1000 + Math.floor((number(time, 2) ?? 0) / 1e6)
  return { source: "antigravity", sessionId: id, role, timestamp, timestampSource: "message", date: new Date(timestamp).toISOString().slice(0, 10), blocks, ...(Object.keys(context).length && { context }) }
}

/** Whether a step row decodes to a transcript message, without allocating decoded strings for skipped prefix rows. */
function hasMessage(row, payload) {
  if (!MESSAGE_TYPES.has(row.type) || payload.length === 0) return false
  const fields = wireFields(payload)
  if (fields.length === 0) return false
  if (number(child(child(fields, 5), 1), 1) === undefined) return false
  if (row.type === USER_INPUT) return hasText(child(fields, 19), 2)
  if (row.type === SYSTEM_MESSAGE) return hasText(child(fields, 114), 1)
  if (row.type === PLANNER_RESPONSE) {
    const response = child(fields, 20)
    return hasText(response, 1) || hasText(response, 8) || all(response, 7).some(value => value instanceof Uint8Array)
  }
  if (row.type === GENERIC) return hasText(child(child(fields, 5), 4), 1)
  return false
}

/** Read up to `limit` finished messages from one conversation using pre-fetched `context`. */
export function readAntigravityHead(path, { context = {}, limit = 20 } = {}) {
  const id = basename(path, ".db")
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const messages = []
    for (const row of db.prepare("SELECT step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx").iterate()) {
      if (UNFINISHED.has(row.status)) break
      const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
      if (message) {
        messages.push(message)
        if (messages.length === limit) break
      }
    }
    return messages
  } catch {
    return []
  } finally {
    db?.close()
  }
}

const EMPTY_CURSOR = { lastIdx: null, cnt: 0, bytes: 0, sumStatus: 0, sumType: 0, sumIdx: 0, crc: 0 }

function encodeCursor(state) {
  return `v3:${state.lastIdx ?? ""}:${state.cnt}:${state.bytes}:${state.sumStatus}:${state.sumType}:${state.sumIdx}:${(state.crc >>> 0).toString(16).padStart(8, "0")}`
}

function parseCursor(value) {
  if (typeof value !== "string" || !value.startsWith("v3:")) return undefined
  const parts = value.split(":")
  if (parts.length !== 8) return undefined
  const [, rawLastIdx, rawCnt, rawBytes, rawStatus, rawType, rawSumIdx, rawCrc] = parts
  if (!/^[0-9a-f]{8}$/.test(rawCrc)) return undefined
  const lastIdx = rawLastIdx === "" ? null : Number(rawLastIdx)
  const cnt = Number(rawCnt)
  const bytes = Number(rawBytes)
  const sumStatus = Number(rawStatus)
  const sumType = Number(rawType)
  const sumIdx = Number(rawSumIdx)
  const crc = Number.parseInt(rawCrc, 16)
  if ((lastIdx !== null && !Number.isSafeInteger(lastIdx)) || ![cnt, bytes, sumStatus, sumType, sumIdx].every(Number.isSafeInteger)) return undefined
  if (cnt < 0 || bytes < 0 || (cnt === 0) !== (lastIdx === null) || (cnt === 0 && crc !== 0)) return undefined
  return { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc }
}

/** Frame each finished step into a streaming CRC-32 so even a 1-bit equal-length edit anywhere invalidates the cursor. */
function updateCrc(crc, row, payload) {
  const next = crc32(`${row.idx}:${row.type ?? 0}:${row.status ?? 0}:${payload.length}:`, crc)
  return payload.length > 0 ? crc32(payload, next) : next
}

function computePrefixCrc(db, lastIdx) {
  if (lastIdx === null) return 0
  let crc = 0
  for (const row of db.prepare(
    "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx <= ? ORDER BY idx",
  ).iterate(lastIdx)) {
    crc = updateCrc(crc, row, row.payload ?? new Uint8Array())
  }
  return crc
}

function statFile(path, ignoreEmpty = false) {
  const info = statSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info || (ignoreEmpty && info.size === 0n)) return null
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs }
}

function statDb(path) {
  const main = statFile(path)
  if (!main) return null
  const wal = statFile(`${path}-wal`, true)
  const journal = statFile(`${path}-journal`, true)
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const racyNs = BigInt(RACY_MS) * 1_000_000n
  let maxNs = main.mtimeNs > main.ctimeNs ? main.mtimeNs : main.ctimeNs
  for (const file of [wal, journal]) {
    if (!file) continue
    if (file.mtimeNs > maxNs) maxNs = file.mtimeNs
    if (file.ctimeNs > maxNs) maxNs = file.ctimeNs
  }
  return { main, wal, journal, settled: nowNs - maxNs >= racyNs }
}

const sameFile = (a, b) => (a === null && b === null) || (
  a !== null && b !== null
  && a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
)

const sameDbStat = (a, b) => a !== null && b !== null
  && sameFile(a.main, b.main) && sameFile(a.wal, b.wal) && sameFile(a.journal, b.journal)

const sameSummaryStat = (a, b) => (a === null && b === null) || sameDbStat(a, b)

const cloneMessage = message => ({
  ...message,
  blocks: message.blocks.map(block => ({ ...block })),
  ...(message.context && { context: { ...message.context } }),
})

function findStopIdx(db) {
  const row = db.prepare(`SELECT MIN(idx) AS stopIdx FROM steps WHERE status IN (${UNFINISHED_SQL})`).get()
  return row?.stopIdx ?? null
}

function prefixAggregates(db, lastIdx) {
  return db.prepare(
    "SELECT COUNT(*) AS cnt, COALESCE(SUM(length(step_payload)), 0) AS bytes, COALESCE(SUM(status), 0) AS sumStatus, COALESCE(SUM(step_type), 0) AS sumType, COALESCE(SUM(idx), 0) AS sumIdx FROM steps WHERE idx <= ?",
  ).get(lastIdx)
}

const sameAggregates = (a, b) => Boolean(a && b)
  && a.cnt === b.cnt
  && a.bytes === b.bytes
  && a.sumStatus === b.sumStatus
  && a.sumType === b.sumType
  && a.sumIdx === b.sumIdx

function finishedSummary(db, stopIdx) {
  const sql = `SELECT MAX(idx) AS lastIdx, COUNT(*) AS cnt, COALESCE(SUM(length(step_payload)), 0) AS bytes,
    COALESCE(SUM(status), 0) AS sumStatus, COALESCE(SUM(step_type), 0) AS sumType, COALESCE(SUM(idx), 0) AS sumIdx
    FROM steps${stopIdx !== null ? " WHERE idx < ?" : ""}`
  const row = stopIdx !== null ? db.prepare(sql).get(stopIdx) : db.prepare(sql).get()
  if (!row || row.cnt === 0) return { ...EMPTY_CURSOR }
  return {
    lastIdx: row.lastIdx,
    cnt: row.cnt,
    bytes: row.bytes,
    sumStatus: row.sumStatus,
    sumType: row.sumType,
    sumIdx: row.sumIdx,
  }
}

function readTailMessages(db, id, context, lastIdx, cap) {
  const collected = []
  let beforeIdx = lastIdx + 1
  let batchSize = Math.min(Math.max(cap * 2, 32), TAIL_BATCH_MAX)
  const stmt = db.prepare(
    `SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx < ? AND step_type IN (${MESSAGE_TYPES_SQL}) AND length(step_payload) > 0 ORDER BY idx DESC LIMIT ?`,
  )
  while (collected.length < cap) {
    const rows = stmt.all(beforeIdx, batchSize)
    if (rows.length === 0) break
    for (const row of rows) {
      const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
      if (message) {
        collected.push(message)
        if (collected.length === cap) break
      }
    }
    if (collected.length === cap || rows.length < batchSize) break
    beforeIdx = rows.at(-1).idx
    batchSize = Math.min(batchSize * 2, TAIL_BATCH_MAX)
  }
  collected.reverse()
  return collected
}

/** A source over the Antigravity CLI's data folder, which holds `conversations/<id>.db`. */
export function antigravitySource(dataDir, { fullSweepMs = FULL_SWEEP_MS } = {}) {
  const directory = join(dataDir, "conversations")
  const summaryPath = join(dataDir, "conversation_summaries.db")
  let dirCache = null
  let lastFullSweep = 0
  const tailCache = new Map()
  const setTailCache = (path, entry) => {
    tailCache.delete(path)
    tailCache.set(path, entry)
    if (tailCache.size > TAIL_CACHE_MAX) tailCache.delete(tailCache.keys().next().value)
  }
  const settledSig = (before, path) => {
    if (!before?.settled) return null
    const after = statDb(path)
    return sameDbStat(before, after) ? before : null
  }
  const settledSummarySig = (before) => {
    if (before === null) return statDb(summaryPath) === null ? null : undefined
    if (!before.settled) return undefined
    const after = statDb(summaryPath)
    return sameDbStat(before, after) ? before : undefined
  }

  /** Listings stop after the first few messages. */
  function* conversation(path) {
    const id = basename(path, ".db")
    const context = summary(dataDir, id)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      for (const row of db.prepare("SELECT step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx").iterate()) {
        if (UNFINISHED.has(row.status)) break
        const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
        if (message) yield message
      }
    } finally {
      db.close()
    }
  }

  return {
    name: "antigravity",
    available: () => existsSync(directory),
    summaries: ids => antigravitySummaries(dataDir, ids),

    async files({ since } = {}) {
      const now = Date.now()
      const fullSweep = since === undefined || now - lastFullSweep >= fullSweepMs
      const ds = await stat(directory).catch(absent)
      if (!ds?.isDirectory()) {
        dirCache = null
        return []
      }
      const fresh = dirCache
        && dirCache.settled
        && dirCache.dev === ds.dev
        && dirCache.ino === ds.ino
        && dirCache.mtimeMs === ds.mtimeMs
        && dirCache.ctimeMs === ds.ctimeMs
      if (!fresh) {
        const names = await readdir(directory).catch(absent)
        if (!names) {
          dirCache = null
          return []
        }
        const nameSet = new Set(names)
        const files = new Map()
        for (const name of names) {
          if (!name.endsWith(".db")) continue
          const prev = dirCache?.files.get(name)
          const hasWal = nameSet.has(`${name}-wal`)
          if (prev) files.set(name, { ...prev, hasWal, dirty: hasWal && !prev.hasWal })
          else files.set(name, { hasWal, dirty: true })
        }
        dirCache = { dev: ds.dev, ino: ds.ino, mtimeMs: ds.mtimeMs, ctimeMs: ds.ctimeMs, settled: now - ds.mtimeMs >= RACY_MS, files }
      }

      const toStat = []
      for (const [name, info] of dirCache.files) {
        if (fullSweep || !info || info.dirty || info.mtime === undefined || info.mtime >= since) {
          toStat.push([name, info])
        }
      }
      const stats = await mapConcurrent(toStat, FS_CONCURRENCY, async ([name, info]) => {
        const path = join(directory, name)
        const dbStat = await stat(path).catch(absent)
        if (!dbStat?.isFile()) return undefined
        const wal = info?.hasWal ? await stat(`${path}-wal`).catch(absent) : undefined
        const mtime = Math.max(dbStat.mtimeMs, wal?.size ? wal.mtimeMs : 0)
        return { size: dbStat.size, mtime, hasWal: Boolean(wal), dirty: false }
      })
      for (let i = 0; i < toStat.length; i++) {
        const [name] = toStat[i]
        const next = stats[i]
        if (!next) dirCache.files.delete(name)
        else dirCache.files.set(name, next)
      }
      if (fullSweep) lastFullSweep = now

      const out = []
      for (const [name, info] of dirCache.files) {
        if (info?.mtime !== undefined && (since === undefined || info.mtime >= since)) {
          out.push({ path: join(directory, name), sessionId: name.slice(0, -3), size: info.size, mtime: info.mtime })
        }
      }
      return out.sort((a, b) => a.mtime - b.mtime)
    },

    async locate(sessionId) {
      if (!safeId(sessionId)) return undefined
      const path = join(directory, `${sessionId}.db`)
      const dbStat = await stat(path).catch(absent)
      if (!dbStat?.isFile()) return undefined
      const wal = await stat(`${path}-wal`).catch(absent)
      const mtime = Math.max(dbStat.mtimeMs, wal?.size ? wal.mtimeMs : 0)
      return { path, sessionId, size: dbStat.size, mtime }
    },

    async *read({ sessionId } = {}) {
      const paths = sessionId === undefined ? (await this.files()).map(file => file.path) : [join(directory, `${sessionId}.db`)].filter(existsSync)
      for (const path of paths) {
        try {
          yield* conversation(path)
        } catch {
          continue // one conversation that is half created or unreadable must not hide the others
        }
      }
    },

    /** Tail of finished steps with an exact decoded total count and a consistent full-prefix resume cursor. */
    async tail(path, limit = 50) {
      const id = basename(path, ".db")
      const cap = Math.max(1, Math.floor(limit) || 1)
      const sigBefore = statDb(path)
      const summarySigBefore = statDb(summaryPath)
      const cached = tailCache.get(path)

      if (cached?.sig && sameDbStat(cached.sig, sigBefore)) {
        if (cached.total === 0) {
          setTailCache(path, cached)
          return { messages: [], total: 0, position: encodeCursor(cached) }
        }
        if (
          cached.summarySig !== undefined
          && sameSummaryStat(cached.summarySig, summarySigBefore)
          && cached.messages
          && (cached.limit >= cap || cached.messages.length >= cached.total)
        ) {
          setTailCache(path, cached)
          return {
            messages: cached.messages.slice(-cap).map(cloneMessage),
            total: cached.total,
            position: encodeCursor(cached),
          }
        }
        let messages
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          db.exec("BEGIN")
          messages = readTailMessages(db, id, summary(dataDir, id), cached.lastIdx, cap)
        } finally {
          db.close()
        }
        if (sameDbStat(cached.sig, statDb(path))) {
          const summarySig = settledSummarySig(summarySigBefore)
          setTailCache(path, summarySig !== undefined
            ? { ...cached, summarySig, messages: messages.map(cloneMessage), limit: cap }
            : { ...cached, summarySig: undefined, messages: undefined, limit: undefined })
          return { messages, total: cached.total, position: encodeCursor(cached) }
        }
      }

      const db = new DatabaseSync(path, { readOnly: true })
      let nextCache
      let result
      try {
        db.exec("BEGIN")
        const stopIdx = findStopIdx(db)
        const meta = finishedSummary(db, stopIdx)
        if (meta.lastIdx === null) {
          nextCache = { ...EMPTY_CURSOR, total: 0 }
          result = { messages: [], total: 0, position: encodeCursor(EMPTY_CURSOR) }
        } else {
          let validatedPrefix = false
          if (cached && cached.lastIdx !== null && cached.lastIdx <= meta.lastIdx) {
            const agg = cached.lastIdx === meta.lastIdx ? meta : prefixAggregates(db, cached.lastIdx)
            if (sameAggregates(agg, cached) && computePrefixCrc(db, cached.lastIdx) === cached.crc) {
              validatedPrefix = true
            }
          }

          if (validatedPrefix) {
            let crc = cached.crc
            let total = cached.total
            if (meta.lastIdx > cached.lastIdx) {
              for (const row of db.prepare(
                "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? AND idx <= ? ORDER BY idx",
              ).iterate(cached.lastIdx, meta.lastIdx)) {
                const payload = row.payload ?? new Uint8Array()
                crc = updateCrc(crc, row, payload)
                if (hasMessage(row, payload)) total += 1
              }
            }
            const messages = total === 0 ? [] : readTailMessages(db, id, summary(dataDir, id), meta.lastIdx, cap)
            nextCache = { ...meta, crc, total }
            result = { messages, total, position: encodeCursor(nextCache) }
          } else {
            let crc = 0
            let total = 0
            const ring = []
            let ringAt = 0
            for (const row of db.prepare(
              "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx <= ? ORDER BY idx",
            ).iterate(meta.lastIdx)) {
              const payload = row.payload ?? new Uint8Array()
              crc = updateCrc(crc, row, payload)
              if (hasMessage(row, payload)) {
                total += 1
                const item = { type: row.type, status: row.status, payload }
                if (ring.length < cap) ring.push(item)
                else ring[ringAt] = item
                ringAt = (ringAt + 1) % cap
              }
            }
            const ordered = total <= cap ? ring : [...ring.slice(ringAt), ...ring.slice(0, ringAt)]
            const context = ordered.length > 0 ? summary(dataDir, id) : {}
            const messages = []
            for (const item of ordered) {
              const message = decodeMessage(id, context, item, item.payload)
              if (message) messages.push(message)
            }
            nextCache = { ...meta, crc, total }
            result = { messages, total, position: encodeCursor(nextCache) }
          }
        }
      } finally {
        db.close()
      }
      const sig = settledSig(sigBefore, path)
      const summarySig = sig ? settledSummarySig(summarySigBefore) : undefined
      setTailCache(path, {
        ...nextCache,
        sig,
        ...(summarySig !== undefined && { summarySig, messages: result.messages.map(cloneMessage), limit: cap }),
      })
      return result
    },

    /** Messages past `position`, or seek to end with `{ from: "end" }`. A conversation whose earlier steps changed is read again from the top. */
    async resume(path, { position, from } = {}) {
      const id = basename(path, ".db")
      const sigBefore = statDb(path)
      const cached = tailCache.get(path)

      if (cached?.sig && sameDbStat(cached.sig, sigBefore)) {
        const cachedPos = encodeCursor(cached)
        if ((position === undefined && from === "end") || position === cachedPos) {
          return { messages: [], position: cachedPos, restarted: false }
        }
      }

      const db = new DatabaseSync(path, { readOnly: true })
      let nextCache
      let result
      try {
        // Keep validation and any replay on the same snapshot, including pending steps.
        db.exec("BEGIN")
        const stopIdx = findStopIdx(db)

        if (position === undefined && from === "end") {
          const meta = finishedSummary(db, stopIdx)
          const crc = computePrefixCrc(db, meta.lastIdx)
          result = { messages: [], position: encodeCursor({ ...meta, crc }), restarted: false }
        } else {
          let context
          const fullReplay = (restarted) => {
            const stmt = stopIdx !== null
              ? db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx < ? ORDER BY idx")
              : db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx")
            const iter = stopIdx !== null ? stmt.iterate(stopIdx) : stmt.iterate()
            const messages = []
            let lastIdx = null
            let cnt = 0
            let bytes = 0
            let sumStatus = 0
            let sumType = 0
            let sumIdx = 0
            let crc = 0
            for (const row of iter) {
              const payload = row.payload ?? new Uint8Array()
              lastIdx = row.idx
              cnt += 1
              bytes += payload.length
              sumStatus += row.status ?? 0
              sumType += row.type ?? 0
              sumIdx += row.idx
              crc = updateCrc(crc, row, payload)
              context ??= summary(dataDir, id)
              const message = decodeMessage(id, context, row, payload)
              if (message) messages.push(message)
            }
            nextCache = { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc, total: messages.length }
            return { messages, position: encodeCursor(nextCache), restarted }
          }

          if (position === undefined) {
            result = fullReplay(false)
          } else {
            const cursor = parseCursor(position)
            if (!cursor) {
              result = fullReplay(true)
            } else {
              let valid = true
              if (cursor.lastIdx !== null) {
                if (stopIdx !== null && cursor.lastIdx >= stopIdx) {
                  valid = false
                } else if (!sameAggregates(prefixAggregates(db, cursor.lastIdx), cursor)) {
                  valid = false
                } else if (computePrefixCrc(db, cursor.lastIdx) !== cursor.crc) {
                  valid = false
                }
              }

              if (!valid) {
                result = fullReplay(true)
              } else {
                let newRows
                if (cursor.lastIdx === null) {
                  newRows = stopIdx !== null
                    ? db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx < ? ORDER BY idx").all(stopIdx)
                    : db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx").all()
                } else {
                  newRows = stopIdx !== null
                    ? db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? AND idx < ? ORDER BY idx").all(cursor.lastIdx, stopIdx)
                    : db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? ORDER BY idx").all(cursor.lastIdx)
                }

                const cachedMatchesCursor = cached
                  && cached.lastIdx === cursor.lastIdx
                  && cached.crc === cursor.crc
                  && sameAggregates(cached, cursor)

                if (newRows.length === 0) {
                  if (cachedMatchesCursor) nextCache = { ...cached }
                  result = { messages: [], position, restarted: false }
                } else {
                  const messages = []
                  let lastIdx = cursor.lastIdx
                  let cnt = cursor.cnt
                  let bytes = cursor.bytes
                  let sumStatus = cursor.sumStatus
                  let sumType = cursor.sumType
                  let sumIdx = cursor.sumIdx
                  let crc = cursor.crc
                  context ??= summary(dataDir, id)
                  for (const row of newRows) {
                    const payload = row.payload ?? new Uint8Array()
                    lastIdx = row.idx
                    cnt += 1
                    bytes += payload.length
                    sumStatus += row.status ?? 0
                    sumType += row.type ?? 0
                    sumIdx += row.idx
                    crc = updateCrc(crc, row, payload)
                    const message = decodeMessage(id, context, row, payload)
                    if (message) messages.push(message)
                  }
                  const state = { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc }
                  if (cachedMatchesCursor) nextCache = { ...state, total: cached.total + messages.length }
                  result = { messages, position: encodeCursor(state), restarted: false }
                }
              }
            }
          }
        }
      } finally {
        db.close()
      }
      if (nextCache) setTailCache(path, { ...nextCache, sig: settledSig(sigBefore, path) })
      return result
    },
  }
}
