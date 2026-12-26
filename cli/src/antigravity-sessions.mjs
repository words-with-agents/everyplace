import { createHash } from "node:crypto"
import { existsSync, readdirSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"

// Antigravity CLI conversations as an @agntn/sessions source with the `files`, `read` and `resume`
// that `link-sessions.mjs` uses. Ported from the Antigravity source in agntn/sessions (MIT, commit
// cf6b16f), which no release has yet: swap this for `createSource("antigravity", { path })` once one
// does. Each conversation is a SQLite file whose `steps` rows hold one protobuf message each.

const USER_INPUT = 14
const PLANNER_RESPONSE = 15
const SYSTEM_MESSAGE = 101
const GENERIC = 132
const DONE = 3
const ERROR = 7
/** Statuses of a step the CLI is still writing, so a read stops before it. */
const UNFINISHED = new Set([1, 2, 8, 9, 11])
const UTF8 = new TextDecoder()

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

/** Last write to a conversation, counting its WAL. An empty WAL is just a reader opening it. */
function writtenAt(path) {
  const wal = statSync(path + "-wal", { throwIfNoEntry: false })
  return Math.max(statSync(path).mtimeMs, wal?.size ? wal.mtimeMs : 0)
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

/** Read only this conversation's title and folder, even when resuming a single step. */
function summary(dataDir, id) {
  const path = join(dataDir, "conversation_summaries.db")
  if (!existsSync(path)) return {}
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const row = db.prepare("SELECT title, workspace_uris AS uris FROM conversation_summaries WHERE conversation_id = ?").get(id)
    if (!row) return {}
    const cwd = folderOf(row.uris)
    return { ...(typeof row.title === "string" && row.title && { title: row.title }), ...(cwd && { cwd }) }
  } catch {
    // Without its summaries a conversation still lists, untitled.
    return {}
  } finally {
    db?.close()
  }
}

const UNFINISHED_SQL = [...UNFINISHED].join(", ")
const WEIGHT_MASK = 0xfffff
const TERM_MOD = 1_000_000_007
const AGG_COLUMNS = `count(*) AS n, min(idx) AS lo, max(idx) AS hi, sum(coalesce(step_type, 0) * 131 + coalesce(status, 0)) AS ts, sum((coalesce(length(step_payload), 0) * ((idx & ${WEIGHT_MASK}) + 1)) % ${TERM_MOD}) AS wl`

const stepDigest = (row, payload) => createHash("sha256").update(`${row.type}:${row.status}:`).update(payload).digest("base64url").slice(0, 22)
const emptyState = () => ({ count: 0, lo: null, hi: null, ts: 0, wl: 0, tail: "" })
const encodePosition = state => (state.count === 0
  ? "v2:0"
  : `v2:${state.count}:${state.lo}:${state.hi}:${state.ts}:${state.wl}:${state.tail}`)

function decodePosition(position) {
  if (position === "v2:0") return emptyState()
  if (typeof position !== "string" || !position.startsWith("v2:")) return undefined
  const parts = position.split(":")
  if (parts.length !== 7) return undefined
  const count = Number(parts[1])
  const lo = Number(parts[2])
  const hi = Number(parts[3])
  const ts = Number(parts[4])
  const wl = Number(parts[5])
  const tail = parts[6]
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || !Number.isSafeInteger(ts) || !Number.isSafeInteger(wl) || !tail) {
    return undefined
  }
  return { count, lo, hi, ts, wl, tail }
}

function advanceState(state, row, payload) {
  state.count += 1
  if (state.lo === null) state.lo = row.idx
  state.hi = row.idx
  state.ts += (row.type ?? 0) * 131 + (row.status ?? 0)
  state.wl += (payload.length * ((row.idx & WEIGHT_MASK) + 1)) % TERM_MOD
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

/** A source over the Antigravity CLI's data folder, which holds `conversations/<id>.db`. */
export function antigravitySource(dataDir) {
  const directory = join(dataDir, "conversations")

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

    async files() {
      if (!existsSync(directory)) return []
      return readdirSync(directory).filter(name => name.endsWith(".db")).map(name => {
        const path = join(directory, name)
        try {
          return { path, sessionId: name.slice(0, -3), size: statSync(path).size, mtime: writtenAt(path) }
        } catch {
          return undefined // deleted between the listing and the stat
        }
      }).filter(Boolean)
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

    /** Messages past `position`, or seek to end with `{ from: "end" }`. A conversation whose earlier steps changed is read again from the top. */
    async resume(path, { position, from } = {}) {
      const id = basename(path, ".db")
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        if (!position && from === "end") {
          const stop = db.prepare(`SELECT min(idx) AS stop FROM steps WHERE status IN (${UNFINISHED_SQL})`).get()?.stop
          const agg = stop === null || stop === undefined
            ? db.prepare(`SELECT ${AGG_COLUMNS} FROM steps`).get()
            : db.prepare(`SELECT ${AGG_COLUMNS} FROM steps WHERE idx < ?`).get(stop)
          if (!agg || agg.n === 0) return { messages: [], position: encodePosition(emptyState()), restarted: false }
          const last = db.prepare("SELECT step_type AS type, status, step_payload AS payload FROM steps WHERE idx = ?").get(agg.hi)
          const tail = stepDigest(last, last.payload ?? new Uint8Array())
          return {
            messages: [],
            position: encodePosition({ count: agg.n, lo: agg.lo, hi: agg.hi, ts: agg.ts, wl: agg.wl, tail }),
            restarted: false,
          }
        }

        const prev = position === undefined ? undefined : decodePosition(position)
        let restarted = position !== undefined && !prev
        let state = prev ? { ...prev } : emptyState()

        if (prev && prev.count > 0) {
          const agg = db.prepare(
            `SELECT ${AGG_COLUMNS}, sum(CASE WHEN status IN (${UNFINISHED_SQL}) THEN 1 ELSE 0 END) AS unfinished FROM steps WHERE idx <= ?`,
          ).get(prev.hi)
          const unchanged = agg
            && agg.unfinished === 0
            && agg.n === prev.count
            && agg.lo === prev.lo
            && agg.hi === prev.hi
            && agg.ts === prev.ts
            && agg.wl === prev.wl
          if (!unchanged) {
            restarted = true
            state = emptyState()
          } else {
            const last = db.prepare("SELECT step_type AS type, status, step_payload AS payload FROM steps WHERE idx = ?").get(prev.hi)
            if (!last || stepDigest(last, last.payload ?? new Uint8Array()) !== prev.tail) {
              restarted = true
              state = emptyState()
            }
          }
        }

        const rows = state.count > 0
          ? db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? ORDER BY idx").iterate(state.hi)
          : db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx").iterate()
        let context
        let lastRow
        let lastPayload
        const messages = []
        for (const row of rows) {
          if (UNFINISHED.has(row.status)) break
          const payload = row.payload ?? new Uint8Array()
          advanceState(state, row, payload)
          lastRow = row
          lastPayload = payload
          context ??= summary(dataDir, id)
          const message = decodeMessage(id, context, row, payload)
          if (message) messages.push(message)
        }
        if (lastRow) state.tail = stepDigest(lastRow, lastPayload)
        return { messages, position: encodePosition(state), restarted }
      } finally {
        db.close()
      }
    },
  }
}
