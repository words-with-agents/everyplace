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
              }
              continue
            }
            if (seek) continue
            context ??= summary(dataDir, id)
            const message = decodeMessage(id, context, row, payload)
            if (message) messages.push(message)
          }
          return verified ? { messages, position: cursor() } : undefined
        }

        const result = scan(position !== undefined)
        return result ? { ...result, restarted: false } : { ...scan(false), restarted: true }
      } finally {
        db.close()
      }
    },
  }
}
