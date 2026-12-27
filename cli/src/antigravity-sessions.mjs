import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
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
const MESSAGE_TYPES_SQL = `${USER_INPUT}, ${PLANNER_RESPONSE}, ${SYSTEM_MESSAGE}, ${GENERIC}`
const RACY_MS = 2000
const FULL_SWEEP_MS = 5 * 60_000
const FS_CONCURRENCY = 16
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

/** A source over the Antigravity CLI's data folder, which holds `conversations/<id>.db`. */
export function antigravitySource(dataDir, { fullSweepMs = FULL_SWEEP_MS } = {}) {
  const directory = join(dataDir, "conversations")
  let dirCache = null
  let lastFullSweep = 0

  const tails = new Map()

  function scanConversation(path, { position, from } = {}, cap) {
    const id = basename(path, ".db")
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      // Keep validation and any replay on the same snapshot, including pending steps.
      db.exec("BEGIN")
      const steps = db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx")
      const seek = position === undefined && from === "end"
      const skip = typeof position === "string" ? Number(position.split(":")[0]) : 0
      let context

      function scan(validate) {
        const hash = createHash("sha256")
        const cursor = () => `${count}:${hash.copy().digest("base64url")}`
        const messages = []
        let added = 0
        let prefixEnd
        let count = 0
        let verified = !validate || (skip === 0 && cursor() === position)
        for (const row of steps.iterate()) {
          if (UNFINISHED.has(row.status)) break
          const payload = row.payload ?? new Uint8Array()
          // Frame each payload so equal-length edits anywhere invalidate the cursor.
          hash.update(`${row.idx}:${row.type}:${row.status}:${payload.length}:`).update(payload)
          count++
          if (!verified) {
            if (count === skip) {
              if (cursor() !== position) return undefined
              verified = true
              prefixEnd = row.idx
            }
            continue
          }
          if (seek) continue
          context ??= summary(dataDir, id)
          const message = decodeMessage(id, context, row, payload)
          if (message) {
            added++
            if (cap && messages.length === cap) messages.shift()
            messages.push(message)
          }
        }
        if (!verified) return undefined
        if (cap === undefined) return { messages, position: cursor() }
        // Fill the rest of the window backwards from the validated prefix.
        if (prefixEnd !== undefined && messages.length < cap) {
          const older = []
          const rows = db.prepare(`SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx <= ? AND step_type IN (${MESSAGE_TYPES_SQL}) ORDER BY idx DESC`)
          context ??= summary(dataDir, id)
          for (const row of rows.iterate(prefixEnd)) {
            const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
            if (message) older.push(message)
            if (older.length + messages.length >= cap) break
          }
          return { messages: older.reverse().concat(messages), added, position: cursor() }
        }
        return { messages, added, position: cursor() }
      }

      const result = scan(position !== undefined)
      return result ? { ...result, restarted: false } : { ...scan(false), restarted: true }
    } finally {
      db.close()
    }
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

    /** Count only decoded messages. Reuse a previous count after validating its entire prefix. */
    async tail(path, limit = 50) {
      const cap = Math.max(1, Math.floor(limit) || 1)
      const cached = tails.get(path)
      const { messages, position, restarted, added } = scanConversation(path, { position: cached?.position }, cap)
      const total = (restarted ? 0 : cached?.total ?? 0) + added
      tails.delete(path)
      if (tails.size >= 128) tails.delete(tails.keys().next().value)
      tails.set(path, { position, total })
      return { messages, total, position }
    },

    /** Messages past position. Replay from the start if any earlier step changed. */
    async resume(path, options) {
      return scanConversation(path, options)
    },
  }
}
