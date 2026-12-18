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

/** Title and folder by conversation id, from `conversation_summaries.db`. A missing or unreadable file gives none, and a bad row costs only its own title and folder. */
function summaries(dataDir) {
  const path = join(dataDir, "conversation_summaries.db")
  const found = new Map()
  if (!existsSync(path)) return found
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    for (const row of db.prepare("SELECT conversation_id AS id, title, workspace_uris AS uris FROM conversation_summaries").all()) {
      const cwd = folderOf(row.uris)
      found.set(row.id, { ...(typeof row.title === "string" && row.title && { title: row.title }), ...(cwd && { cwd }) })
    }
  } catch {
    // Without its summaries a conversation still lists, untitled.
  } finally {
    db?.close()
  }
  return found
}

const digest = bytes => createHash("sha256").update(bytes).digest("base64url").slice(0, 22)

/** A source over the Antigravity CLI's data folder, which holds `conversations/<id>.db`. */
export function antigravitySource(dataDir) {
  const directory = join(dataDir, "conversations")

  /** The finished steps of one conversation as messages, and a digest per step so a resume sees a step rewritten in place. */
  function conversation(path) {
    const id = basename(path, ".db")
    const context = summaries(dataDir).get(id) ?? {}
    const db = new DatabaseSync(path, { readOnly: true })
    const steps = []
    try {
      for (const row of db.prepare("SELECT step_type AS type, status, step_payload AS payload FROM steps ORDER BY idx").iterate()) {
        if (UNFINISHED.has(row.status)) break
        const payload = row.payload ?? new Uint8Array()
        steps.push({ type: row.type, status: row.status, fields: wireFields(payload), digest: `${row.type}:${row.status}:${digest(payload)}` })
      }
    } finally {
      db.close()
    }
    return steps.map(step => {
      const [role, blocks] = turn(step) ?? []
      const time = child(child(step.fields, 5), 1)
      const seconds = number(time, 1)
      if (!blocks?.length || seconds === undefined) return { digest: step.digest }
      const timestamp = seconds * 1000 + Math.floor((number(time, 2) ?? 0) / 1e6)
      const message = { source: "antigravity", sessionId: id, role, timestamp, timestampSource: "message", date: new Date(timestamp).toISOString().slice(0, 10), blocks, ...(Object.keys(context).length && { context }) }
      return { digest: step.digest, message }
    })
  }

  /** `<count>:<hash of the steps read>`, so the next read knows whether those steps are unchanged. */
  const positionOf = steps => `${steps.length}:${digest(steps.map(step => step.digest).join("\n"))}`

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
        let steps
        try {
          steps = conversation(path)
        } catch {
          continue // one conversation that is half created or unreadable must not hide the others
        }
        for (const step of steps) if (step.message) yield step.message
      }
    },

    /** Messages past `position`. A conversation whose earlier steps changed is read again from the top. */
    async resume(path, { position } = {}) {
      const steps = conversation(path)
      const count = Number(position?.split(":")[0] ?? 0)
      const held = !position || (count <= steps.length && positionOf(steps.slice(0, count)) === position)
      return { messages: steps.slice(held ? count : 0).flatMap(step => step.message ?? []), position: positionOf(steps), restarted: !held }
    },
  }
}
