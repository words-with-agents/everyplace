import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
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
// These list only `idx`, one index range per value, which SQLite merges in order. With the payload in the same query,
// it sorts every payload of the conversation before the first row.
const stepsWhere = (column, values) => [...values].map(value => `SELECT idx FROM steps WHERE ${column} = ${value}`)
// Even an unrelated step stops the transcript while it is being written.
const MESSAGE_STEPS_SQL = `${[...stepsWhere("step_type", MESSAGE_TYPES), ...stepsWhere("status", UNFINISHED)].join(" UNION ")} ORDER BY idx`
const TAIL_STEPS_SQL = `${stepsWhere("step_type", MESSAGE_TYPES).map(steps => `${steps} AND idx <= ?1`).join(" UNION ALL ")} ORDER BY idx DESC`
// Only read finished message payloads.
const STEP_SQL = `SELECT step_type AS type, status,
  CASE WHEN status IN (${UNFINISHED_SQL}) THEN NULL ELSE step_payload END AS payload
  FROM steps WHERE idx = ?`
const TAIL_CACHE_MAX = 64
const RACY_MS = 2000
const TAIL_RACY_MS = 20
const FULL_SWEEP_MS = 5 * 60_000
const FS_CONCURRENCY = 16
const WAL_MAGIC_LE = 0x377f0682
const WAL_MAGIC_BE = 0x377f0683
const WAL_VERSION = 3007000
const WAL_HEADER_BYTES = 32
const WAL_FRAME_HEADER_BYTES = 24
const MAX_BTREE_DEPTH = 16
// SQLite never uses the page at this offset, which also shifts pointer maps. Larger conversations take the full check.
const LOCK_BYTE_OFFSET = 2 ** 30
const UTF8 = new TextDecoder()
/** Passes over a path that is gone. One this user cannot open is added to `skipped`, so the sessions next to it stay listed. */
export const absent = (skipped = []) => (error) => {
  if (error.code === "EACCES" || error.code === "EPERM") skipped.push(error)
  else if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
}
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

/** When a step was created, in milliseconds, or undefined when it has no time that a `Date` can hold. */
function messageTimestamp(fields) {
  const time = child(child(fields, 5), 1)
  const timestamp = number(time, 1) * 1000 + Math.floor((number(time, 2) ?? 0) / 1e6)
  return Number.isNaN(new Date(timestamp).getTime()) ? undefined : timestamp
}

function decodeMessage(id, context, row, payload) {
  const fields = wireFields(payload)
  const [role, blocks] = turn({ type: row.type, status: row.status, fields }) ?? []
  if (!blocks?.length) return undefined
  const timestamp = messageTimestamp(fields)
  if (timestamp === undefined) return undefined
  return { source: "antigravity", sessionId: id, role, timestamp, timestampSource: "message", date: new Date(timestamp).toISOString().slice(0, 10), blocks, ...(Object.keys(context).length && { context }) }
}

/** Whether a step row decodes to a transcript message, without allocating decoded strings for skipped prefix rows. */
function hasMessage(row, payload) {
  if (!MESSAGE_TYPES.has(row.type) || payload.length === 0) return false
  const fields = wireFields(payload)
  if (fields.length === 0) return false
  if (messageTimestamp(fields) === undefined) return false
  if (row.type === USER_INPUT) return hasText(child(fields, 19), 2)
  if (row.type === SYSTEM_MESSAGE) return hasText(child(fields, 114), 1)
  if (row.type === PLANNER_RESPONSE) {
    const response = child(fields, 20)
    return hasText(response, 1) || hasText(response, 8) || all(response, 7).some(value => value instanceof Uint8Array)
  }
  if (row.type === GENERIC) return hasText(child(child(fields, 5), 4), 1)
  return false
}

/** Each listed step, read when the caller gets to it. */
function* readSteps(db, listed) {
  const step = db.prepare(STEP_SQL)
  for (const { idx } of listed) yield step.get(idx)
}

/** Read up to `limit` finished messages from one conversation using pre-fetched `context`. */
export function readAntigravityHead(path, { context = {}, limit = 20, skipped } = {}) {
  const id = basename(path, ".db")
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    const messages = []
    for (const row of readSteps(db, db.prepare(MESSAGE_STEPS_SQL).iterate())) {
      if (UNFINISHED.has(row.status)) break
      const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
      if (message) {
        messages.push(message)
        if (messages.length === limit) break
      }
    }
    return messages
  } catch (error) {
    skipped?.push(error)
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

function computePrefixCrcWithAnchor(db, lastIdx, tailAnchorIdx = 0) {
  if (lastIdx === null) return { crc: 0, anchorState: null }
  let crc = 0
  let anchorCnt = 0
  let anchorBytes = 0
  let anchorSumStatus = 0
  let anchorSumType = 0
  let anchorSumIdx = 0
  let anchorCrc = 0
  for (const row of db.prepare(
    "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx <= ? ORDER BY idx",
  ).iterate(lastIdx)) {
    const payload = row.payload ?? new Uint8Array()
    crc = updateCrc(crc, row, payload)
    if (tailAnchorIdx > 0 && row.idx < tailAnchorIdx) {
      anchorCnt += 1
      anchorBytes += payload.length
      anchorSumStatus += row.status ?? 0
      anchorSumType += row.type ?? 0
      anchorSumIdx += row.idx
      anchorCrc = crc
    }
  }
  const anchorState = tailAnchorIdx > 0
    ? { cnt: anchorCnt, bytes: anchorBytes, sumStatus: anchorSumStatus, sumType: anchorSumType, sumIdx: anchorSumIdx, crc: anchorCrc }
    : null
  return { crc, anchorState }
}

function readExact(fd, buf, offset) {
  let done = 0
  while (done < buf.length) {
    const n = readSync(fd, buf, done, buf.length - done, offset + done)
    if (n <= 0) return false
    done += n
  }
  return true
}

function walChecksum(buf, length, littleEndian, s0 = 0, s1 = 0) {
  for (let i = 0; i < length; i += 8) {
    const x0 = littleEndian ? buf.readUInt32LE(i) : buf.readUInt32BE(i)
    const x1 = littleEndian ? buf.readUInt32LE(i + 4) : buf.readUInt32BE(i + 4)
    s0 = (s0 + x0 + s1) >>> 0
    s1 = (s1 + x1 + s0) >>> 0
  }
  return [s0, s1]
}

function readWalHeader(fd, expectedPageSize) {
  const buf = Buffer.allocUnsafe(WAL_HEADER_BYTES)
  if (!readExact(fd, buf, 0)) return null
  const magic = buf.readUInt32BE(0)
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) return null
  if (buf.readUInt32BE(4) !== WAL_VERSION) return null
  const pageSize = buf.readUInt32BE(8)
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return null
  if (expectedPageSize !== undefined && pageSize !== expectedPageSize) return null
  const checkpointSeq = buf.readUInt32BE(12)
  const salt1 = buf.readUInt32BE(16)
  const salt2 = buf.readUInt32BE(20)
  const s0 = buf.readUInt32BE(24)
  const s1 = buf.readUInt32BE(28)
  const [calc0, calc1] = walChecksum(buf, 24, magic === WAL_MAGIC_LE)
  if (calc0 !== s0 || calc1 !== s1) return null
  return { magic, pageSize, checkpointSeq, salt1, salt2, s0, s1 }
}

const sameWalHeader = (a, b) => Boolean(a && b)
  && a.magic === b.magic
  && a.pageSize === b.pageSize
  && a.checkpointSeq === b.checkpointSeq
  && a.salt1 === b.salt1
  && a.salt2 === b.salt2
  && a.s0 === b.s0
  && a.s1 === b.s1

// Closing any raw descriptor for the main file drops SQLite's POSIX locks, so
// pages that are not in the WAL are read through dbstat. It visits only the named
// tree, parents first and children left to right. Sorting on `path` alone would
// misplace children past 0xfff.
function treeNodes(db, name) {
  const nodes = new Map()
  const levels = []
  for (const row of db.prepare(`
    SELECT path, pageno, ncell FROM dbstat
    WHERE name = ? AND pagetype IN ('internal', 'leaf') ORDER BY name, path
  `).iterate(name)) {
    const node = { cells: row.ncell, children: [] }
    const depth = row.path.split("/").length - 2
    levels[depth - 1]?.children.push(row.pageno)
    levels[depth] = node
    nodes.set(row.pageno, node)
  }
  return nodes
}

/** Every B-tree page outside `steps`: its indexes, the other tables and their indexes. */
function otherTrees(db) {
  const roots = []
  const nodes = new Map()
  for (const { name, rootpage } of db.prepare("SELECT name, rootpage FROM sqlite_master WHERE rootpage > 0 AND name <> 'steps'").all()) {
    roots.push(rootpage)
    for (const [page, node] of treeNodes(db, name)) nodes.set(page, node)
  }
  return { roots, nodes }
}

/** The right edge of `steps`, from its root to the leaf that holds the newest rows. */
function initialSpine(db, rootPage) {
  const nodes = treeNodes(db, "steps")
  const spine = new Map()
  for (let page = rootPage; page; page = nodes.get(page).children.at(-1)) spine.set(page, nodes.get(page))
  return spine
}

const leafCells = spine => [...spine.values()].at(-1).cells
/** Roots of the subtrees left of the right edge, in key order. They hold every row before the anchor. */
const coldRoots = spine => [...spine.values()].flatMap(node => node.children.slice(0, -1))

function anchorIndex(db, cells) {
  if (!cells) return null
  const row = db.prepare("SELECT idx FROM steps ORDER BY idx DESC LIMIT 1 OFFSET ?").get(cells)
  return row && row.idx >= 1 && Number.isSafeInteger(row.idx + 1) ? row.idx + 1 : null
}

/** A B-tree page from a WAL frame, or null for any other page. */
function readNode(fd, offset, pageSize) {
  const header = Buffer.allocUnsafe(12)
  if (!readExact(fd, header, offset)) return null
  const cells = header.readUInt16BE(3)
  if (header[0] === 0x0d || header[0] === 0x0a) return { cells, children: [] }
  if (header[0] !== 0x05 && header[0] !== 0x02) return null
  const page = Buffer.allocUnsafe(pageSize)
  if (!readExact(fd, page, offset)) return null
  const children = Array.from({ length: cells }, (_, i) => page.readUInt32BE(page.readUInt16BE(12 + i * 2)))
  return { cells, children: [...children, header.readUInt32BE(8)] }
}

// Follow current links from the root. A page outside the new WAL frames is unchanged.
function updatedSpine(nodeAt, prev) {
  const spine = new Map()
  let page = prev.spine.keys().next().value
  while (spine.size < MAX_BTREE_DEPTH) {
    const node = spine.has(page) ? null : nodeAt(page, prev.spine)
    if (!node) return null
    spine.set(page, node)
    if (node.children.length === 0) return spine
    page = node.children.at(-1)
  }
  return null
}

function updatedTrees(nodeAt, { roots, nodes: old }) {
  const nodes = new Map()
  const queue = [...roots]
  for (const page of queue) {
    const node = nodes.has(page) ? null : nodeAt(page, old)
    if (!node) return null
    nodes.set(page, node)
    for (const child of node.children) queue.push(child)
  }
  return { roots, nodes }
}

function inspectWalSpine(db, path, sig) {
  if (!sig || sig.journal !== null) return null
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") return null
  const tableRow = db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get()
  const rootPage = tableRow?.rootpage
  if (!Number.isInteger(rootPage) || rootPage < 2) return null
  const cols = db.prepare("PRAGMA table_info(steps)").all()
  const pkCols = cols.filter(col => col.pk > 0)
  if (pkCols.length !== 1 || pkCols[0].name !== "idx" || !/^integer$/i.test(String(pkCols[0].type ?? ""))) return null
  // Only a rowid alias keeps steps in leaf pages ordered by idx. WITHOUT ROWID
  // and INTEGER PRIMARY KEY DESC both report a primary key in index_list.
  if (db.prepare("PRAGMA index_list(steps)").all().some(index => index.origin === "pk")) return null

  let walFd
  try {
    const { page_size: pageSize } = db.prepare("PRAGMA page_size").get()
    const { page_count: pageCount } = db.prepare("PRAGMA page_count").get()
    const { freelist_count: freelistCount } = db.prepare("PRAGMA freelist_count").get()
    const { schema_version: schemaCookie } = db.prepare("PRAGMA schema_version").get()
    if (pageCount * pageSize > LOCK_BYTE_OFFSET) return null
    const spine = initialSpine(db, rootPage)
    if (spine.size < 2) return null
    const tailAnchorIdx = anchorIndex(db, leafCells(spine))
    if (!tailAnchorIdx) return null
    let walHeader = null
    let walCommitEnd = WAL_HEADER_BYTES

    if (sig.wal !== null) {
      const walSize = Number(sig.wal.size)
      const frameSize = WAL_FRAME_HEADER_BYTES + pageSize
      if (!Number.isSafeInteger(walSize) || walSize < WAL_HEADER_BYTES || (walSize - WAL_HEADER_BYTES) % frameSize !== 0) return null
      walFd = openSync(`${path}-wal`, "r")
      walHeader = readWalHeader(walFd, pageSize)
      if (!walHeader) return null
      const fhdr = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES)
      for (let off = WAL_HEADER_BYTES; off + frameSize <= walSize; off += frameSize) {
        if (!readExact(walFd, fhdr, off)) return null
        const fSalt1 = fhdr.readUInt32BE(8)
        const fSalt2 = fhdr.readUInt32BE(12)
        if (fSalt1 !== walHeader.salt1 || fSalt2 !== walHeader.salt2) break
        const pgno = fhdr.readUInt32BE(0)
        const dbSize = fhdr.readUInt32BE(4)
        if (pgno === 0) return null
        if (dbSize > 0) walCommitEnd = off + frameSize
      }
    }
    return {
      mainStat: sig.main,
      mainSettled: sig.settled,
      walStat: sig.wal,
      walHeader,
      walCommitEnd,
      pageSize,
      pageCount,
      freelistCount,
      schemaCookie,
      spine,
      others: null,
      tailAnchorIdx,
      anchorState: null,
    }
  } catch {
    return null
  } finally {
    if (walFd !== undefined) closeSync(walFd)
  }
}

// The rows before the anchor are unchanged when the new snapshot still links the same
// cold subtrees in the same order and no page inside them has a new frame. A page
// belongs to one tree, so it is enough that every rewritten old page is on the right
// edge, in another tree or a pointer map now. What it held before doesn't matter: the
// freelist count can't show a page that one transaction frees and reuses.
function checkWalSpine(db, path, prev, sig) {
  if (!prev || !prev.anchorState || prev.tailAnchorIdx <= 0 || !sig || sig.journal !== null || sig.wal === null) return null
  // Both callers have pinned the SQL snapshot. A write since the initial stat
  // could make the WAL scan stop before a change already visible to SQL.
  if (!sameFile(prev.mainStat, sig.main) || !sameDbStat(sig, statDb(path))) return null
  const walSize = Number(sig.wal.size)
  const frameSize = WAL_FRAME_HEADER_BYTES + prev.pageSize
  if (!Number.isSafeInteger(walSize) || walSize < WAL_HEADER_BYTES || (walSize - WAL_HEADER_BYTES) % frameSize !== 0) return null

  let walFd
  try {
    walFd = openSync(`${path}-wal`, "r")
    const walHeader = readWalHeader(walFd, prev.pageSize)
    if (!walHeader) return null
    let scanStart
    if (prev.walHeader !== null) {
      if (!sameWalHeader(prev.walHeader, walHeader)) return null
      if (!prev.walStat || prev.walStat.dev !== sig.wal.dev || prev.walStat.ino !== sig.wal.ino) return null
      if (walSize < prev.walCommitEnd) return null
      scanStart = prev.walCommitEnd
    } else {
      if (!prev.mainSettled) return null
      scanStart = WAL_HEADER_BYTES
    }

    const fhdr = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES)
    const p1 = Buffer.allocUnsafe(100)
    const frames = new Map()
    const rewritten = new Set()
    let newCommitEnd = scanStart
    let newPageCount = prev.pageCount
    let off = scanStart
    for (; off + frameSize <= walSize; off += frameSize) {
      if (!readExact(walFd, fhdr, off)) return null
      const fSalt1 = fhdr.readUInt32BE(8)
      const fSalt2 = fhdr.readUInt32BE(12)
      if (fSalt1 !== walHeader.salt1 || fSalt2 !== walHeader.salt2) break
      const pgno = fhdr.readUInt32BE(0)
      const dbSize = fhdr.readUInt32BE(4)
      if (pgno === 0) return null
      if (pgno === 1) {
        if (!readExact(walFd, p1, off + WAL_FRAME_HEADER_BYTES)) return null
        const rawPs = p1.readUInt16BE(16)
        const ps = rawPs === 1 ? 65536 : rawPs
        if (ps !== prev.pageSize || p1.readUInt32BE(36) !== prev.freelistCount || p1.readUInt32BE(40) !== prev.schemaCookie || p1[20] !== 0) return null
      } else if (pgno <= prev.pageCount && !prev.spine.has(pgno)) {
        rewritten.add(pgno)
      }
      frames.set(pgno, off + WAL_FRAME_HEADER_BYTES)
      if (dbSize > 0) {
        newCommitEnd = off + frameSize
        newPageCount = dbSize
      }
    }
    // A restarted WAL can retain old-salt frames past the last current frame.
    // Still reject current frames that do not end in a commit.
    if (newPageCount < prev.pageCount || newCommitEnd !== off) return null
    if (newPageCount * prev.pageSize > LOCK_BYTE_OFFSET) return null
    const nodeAt = (page, known) => frames.has(page) ? readNode(walFd, frames.get(page), prev.pageSize) : known.get(page)
    const spine = updatedSpine(nodeAt, prev)
    if (!spine) return null
    const cold = coldRoots(spine)
    if (coldRoots(prev.spine).some((page, i) => page !== cold[i])) return null

    // Page 1 shows that no bytes are reserved per page, which fixes where the pointer maps are.
    if (rewritten.size > 0 && frames.has(1) && db.prepare("PRAGMA auto_vacuum").get().auto_vacuum !== 0) {
      const mapEvery = Math.floor(prev.pageSize / 5) + 1
      for (const page of rewritten) if ((page - 2) % mapEvery === 0) rewritten.delete(page)
    }
    let others = null
    if (prev.others) others = updatedTrees(nodeAt, prev.others)
    else if (rewritten.size > 0) others = otherTrees(db)
    for (const page of rewritten) if (!others?.nodes.has(page)) return null
    return { walHeader, walCommitEnd: newCommitEnd, pageCount: newPageCount, spine, others }
  } catch {
    return null
  } finally {
    if (walFd !== undefined) closeSync(walFd)
  }
}

function advanceAnchorState(db, anchorState, fromIdx, toIdxExclusive) {
  let { cnt, bytes, sumStatus, sumType, sumIdx, crc } = anchorState
  if (fromIdx < toIdxExclusive) {
    for (const row of db.prepare(
      "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx >= ? AND idx < ? ORDER BY idx",
    ).iterate(fromIdx, toIdxExclusive)) {
      const payload = row.payload ?? new Uint8Array()
      cnt += 1
      bytes += payload.length
      sumStatus += row.status ?? 0
      sumType += row.type ?? 0
      sumIdx += row.idx
      crc = updateCrc(crc, row, payload)
    }
  }
  return { cnt, bytes, sumStatus, sumType, sumIdx, crc }
}

function verifySuffixFromAnchor(db, walSpine, cursor) {
  const acc = advanceAnchorState(db, walSpine.anchorState, walSpine.tailAnchorIdx, cursor.lastIdx + 1)
  return sameAggregates(acc, cursor) && acc.crc === cursor.crc
}

function refreshWalSpine(db, prev, walCheck, sigAfter) {
  const tailAnchorIdx = anchorIndex(db, leafCells(walCheck.spine))
  if (!tailAnchorIdx || tailAnchorIdx < prev.tailAnchorIdx) return null
  const next = { ...prev, ...walCheck, walStat: sigAfter.wal, tailAnchorIdx }
  next.anchorState = advanceAnchorState(db, prev.anchorState, prev.tailAnchorIdx, next.tailAnchorIdx)
  return next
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
  const racyNs = BigInt(TAIL_RACY_MS) * 1_000_000n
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

function findStopIdxFrom(db, minIdx) {
  const row = db.prepare(`SELECT MIN(idx) AS stopIdx FROM steps WHERE idx >= ? AND status IN (${UNFINISHED_SQL})`).get(minIdx)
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
  for (const row of readSteps(db, db.prepare(TAIL_STEPS_SQL).iterate(lastIdx))) {
    const message = decodeMessage(id, context, row, row.payload ?? new Uint8Array())
    if (message) {
      collected.push(message)
      if (collected.length === cap) break
    }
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
      for (const row of readSteps(db, db.prepare(MESSAGE_STEPS_SQL).iterate())) {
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

    async files({ since, skipped } = {}) {
      const now = Date.now()
      const fullSweep = since === undefined || now - lastFullSweep >= fullSweepMs
      const ds = await stat(directory).catch(absent(skipped))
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
        const names = await readdir(directory).catch(absent(skipped))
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
        const dbStat = await stat(path).catch(absent(skipped))
        if (!dbStat?.isFile()) return undefined
        const wal = info?.hasWal ? await stat(`${path}-wal`).catch(absent(skipped)) : undefined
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
      const dbStat = await stat(path).catch(absent())
      if (!dbStat?.isFile()) return undefined
      const wal = await stat(`${path}-wal`).catch(absent())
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

      if (cached?.sig && cached.total !== undefined && sameDbStat(cached.sig, sigBefore)) {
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
      let walSpine = null
      try {
        db.exec("BEGIN")
        let fastDone = false
        if (
          cached?.total !== undefined
          && cached.lastIdx !== null
          && cached.walSpine?.anchorState
          && cached.walSpine.tailAnchorIdx > 0
          && cached.walSpine.tailAnchorIdx <= cached.lastIdx + 1
        ) {
          const fastStopIdx = findStopIdxFrom(db, cached.walSpine.tailAnchorIdx)
          const walCheck = checkWalSpine(db, path, cached.walSpine, sigBefore)
          if (
            walCheck !== null
            && (fastStopIdx === null || cached.lastIdx < fastStopIdx)
            && verifySuffixFromAnchor(db, cached.walSpine, cached)
          ) {
            let lastIdx = cached.lastIdx
            let cnt = cached.cnt
            let bytes = cached.bytes
            let sumStatus = cached.sumStatus
            let sumType = cached.sumType
            let sumIdx = cached.sumIdx
            let crc = cached.crc
            let total = cached.total
            const iter = fastStopIdx !== null
              ? db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? AND idx < ? ORDER BY idx").iterate(cached.lastIdx, fastStopIdx)
              : db.prepare("SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? ORDER BY idx").iterate(cached.lastIdx)
            for (const row of iter) {
              const payload = row.payload ?? new Uint8Array()
              lastIdx = row.idx
              cnt += 1
              bytes += payload.length
              sumStatus += row.status ?? 0
              sumType += row.type ?? 0
              sumIdx += row.idx
              crc = updateCrc(crc, row, payload)
              if (hasMessage(row, payload)) total += 1
            }
            const messages = total === 0 ? [] : readTailMessages(db, id, summary(dataDir, id), lastIdx, cap)
            nextCache = { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc, total }
            result = { messages, total, position: encodeCursor(nextCache) }
            const sigAfter = statDb(path)
            if (sameDbStat(sigBefore, sigAfter)) walSpine = refreshWalSpine(db, cached.walSpine, walCheck, sigAfter)
            fastDone = true
          }
        }

        if (!fastDone) {
          const stopIdx = findStopIdx(db)
          const meta = finishedSummary(db, stopIdx)
          if (meta.lastIdx === null) {
            nextCache = { ...EMPTY_CURSOR, total: 0 }
            result = { messages: [], total: 0, position: encodeCursor(EMPTY_CURSOR) }
          } else {
            const inspected = inspectWalSpine(db, path, sigBefore)
            const tailAnchorIdx = inspected?.tailAnchorIdx ?? 0
            let validatedPrefix = false
            let prefixAnchorState = null
            if (cached?.total !== undefined && cached.lastIdx !== null && cached.lastIdx <= meta.lastIdx) {
              const agg = cached.lastIdx === meta.lastIdx ? meta : prefixAggregates(db, cached.lastIdx)
              if (sameAggregates(agg, cached)) {
                const { crc: prefixCrc, anchorState } = computePrefixCrcWithAnchor(db, cached.lastIdx, tailAnchorIdx)
                if (prefixCrc === cached.crc) {
                  validatedPrefix = true
                  prefixAnchorState = anchorState
                }
              }
            }

            if (validatedPrefix) {
              let crc = cached.crc
              let total = cached.total
              let anchor = prefixAnchorState
              if (meta.lastIdx > cached.lastIdx) {
                for (const row of db.prepare(
                  "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx > ? AND idx <= ? ORDER BY idx",
                ).iterate(cached.lastIdx, meta.lastIdx)) {
                  const payload = row.payload ?? new Uint8Array()
                  crc = updateCrc(crc, row, payload)
                  if (anchor && row.idx < tailAnchorIdx) {
                    anchor.cnt += 1
                    anchor.bytes += payload.length
                    anchor.sumStatus += row.status ?? 0
                    anchor.sumType += row.type ?? 0
                    anchor.sumIdx += row.idx
                    anchor.crc = crc
                  }
                  if (hasMessage(row, payload)) total += 1
                }
              }
              const messages = total === 0 ? [] : readTailMessages(db, id, summary(dataDir, id), meta.lastIdx, cap)
              nextCache = { ...meta, crc, total }
              result = { messages, total, position: encodeCursor(nextCache) }
              if (inspected && anchor && sameDbStat(sigBefore, statDb(path))) {
                walSpine = { ...inspected, anchorState: anchor }
              }
            } else {
              let crc = 0
              let total = 0
              let anchorCnt = 0
              let anchorBytes = 0
              let anchorSumStatus = 0
              let anchorSumType = 0
              let anchorSumIdx = 0
              let anchorCrc = 0
              const ring = []
              let ringAt = 0
              for (const row of db.prepare(
                "SELECT idx, step_type AS type, status, step_payload AS payload FROM steps WHERE idx <= ? ORDER BY idx",
              ).iterate(meta.lastIdx)) {
                const payload = row.payload ?? new Uint8Array()
                crc = updateCrc(crc, row, payload)
                if (tailAnchorIdx > 0 && row.idx < tailAnchorIdx) {
                  anchorCnt += 1
                  anchorBytes += payload.length
                  anchorSumStatus += row.status ?? 0
                  anchorSumType += row.type ?? 0
                  anchorSumIdx += row.idx
                  anchorCrc = crc
                }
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
              if (inspected && sameDbStat(sigBefore, statDb(path))) {
                walSpine = {
                  ...inspected,
                  anchorState: { cnt: anchorCnt, bytes: anchorBytes, sumStatus: anchorSumStatus, sumType: anchorSumType, sumIdx: anchorSumIdx, crc: anchorCrc },
                }
              }
            }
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
        walSpine,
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
      let walSpine = null
      try {
        // Keep validation and any replay on the same snapshot, including pending steps.
        db.exec("BEGIN")

        if (position === undefined && from === "end") {
          const stopIdx = findStopIdx(db)
          const meta = finishedSummary(db, stopIdx)
          const inspected = meta.lastIdx !== null ? inspectWalSpine(db, path, sigBefore) : null
          const { crc, anchorState } = computePrefixCrcWithAnchor(db, meta.lastIdx, inspected?.tailAnchorIdx ?? 0)
          nextCache = { ...meta, crc, total: undefined }
          if (inspected && anchorState && sameDbStat(sigBefore, statDb(path))) {
            walSpine = { ...inspected, anchorState }
          }
          result = { messages: [], position: encodeCursor(nextCache), restarted: false }
        } else {
          let context
          const fullReplay = (restarted, stopIdx) => {
            const inspected = inspectWalSpine(db, path, sigBefore)
            const tailAnchorIdx = inspected?.tailAnchorIdx ?? 0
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
            let anchorCnt = 0
            let anchorBytes = 0
            let anchorSumStatus = 0
            let anchorSumType = 0
            let anchorSumIdx = 0
            let anchorCrc = 0
            for (const row of iter) {
              const payload = row.payload ?? new Uint8Array()
              lastIdx = row.idx
              cnt += 1
              bytes += payload.length
              sumStatus += row.status ?? 0
              sumType += row.type ?? 0
              sumIdx += row.idx
              crc = updateCrc(crc, row, payload)
              if (tailAnchorIdx > 0 && row.idx < tailAnchorIdx) {
                anchorCnt += 1
                anchorBytes += payload.length
                anchorSumStatus += row.status ?? 0
                anchorSumType += row.type ?? 0
                anchorSumIdx += row.idx
                anchorCrc = crc
              }
              context ??= summary(dataDir, id)
              const message = decodeMessage(id, context, row, payload)
              if (message) messages.push(message)
            }
            nextCache = { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc, total: messages.length }
            if (inspected && lastIdx !== null && sameDbStat(sigBefore, statDb(path))) {
              walSpine = {
                ...inspected,
                anchorState: { cnt: anchorCnt, bytes: anchorBytes, sumStatus: anchorSumStatus, sumType: anchorSumType, sumIdx: anchorSumIdx, crc: anchorCrc },
              }
            }
            return { messages, position: encodeCursor(nextCache), restarted }
          }

          if (position === undefined) {
            result = fullReplay(false, findStopIdx(db))
          } else {
            const cursor = parseCursor(position)
            if (!cursor) {
              result = fullReplay(true, findStopIdx(db))
            } else {
              const cachedMatchesCursor = Boolean(
                cached
                && cached.lastIdx === cursor.lastIdx
                && cached.crc === cursor.crc
                && sameAggregates(cached, cursor),
              )

              let stopIdx = null
              let valid = true
              let usedWalSpine = false
              let walCheck = null
              let fallbackInspected = null
              let fallbackAnchor = null

              if (
                cachedMatchesCursor
                && cursor.lastIdx !== null
                && cached.walSpine?.anchorState
                && cached.walSpine.tailAnchorIdx > 0
                && cached.walSpine.tailAnchorIdx <= cursor.lastIdx + 1
              ) {
                // Pin SQLite's read snapshot first, then verify that no new WAL frame touches an earlier step.
                const fastStopIdx = findStopIdxFrom(db, cached.walSpine.tailAnchorIdx)
                walCheck = checkWalSpine(db, path, cached.walSpine, sigBefore)
                if (walCheck !== null) {
                  usedWalSpine = true
                  stopIdx = fastStopIdx
                  if (stopIdx !== null && cursor.lastIdx >= stopIdx) {
                    valid = false
                  } else if (!verifySuffixFromAnchor(db, cached.walSpine, cursor)) {
                    valid = false
                  }
                }
              }

              if (!usedWalSpine) {
                stopIdx = findStopIdx(db)
                if (cursor.lastIdx !== null) {
                  if (stopIdx !== null && cursor.lastIdx >= stopIdx) {
                    valid = false
                  } else if (!sameAggregates(prefixAggregates(db, cursor.lastIdx), cursor)) {
                    valid = false
                  } else {
                    fallbackInspected = inspectWalSpine(db, path, sigBefore)
                    const { crc: prefixCrc, anchorState } = computePrefixCrcWithAnchor(db, cursor.lastIdx, fallbackInspected?.tailAnchorIdx ?? 0)
                    if (prefixCrc !== cursor.crc) valid = false
                    else fallbackAnchor = anchorState
                  }
                }
              }

              if (!valid) {
                result = fullReplay(true, usedWalSpine ? findStopIdx(db) : stopIdx)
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

                if (newRows.length === 0) {
                  if (cachedMatchesCursor) {
                    nextCache = { ...cached }
                    const sigAfter = statDb(path)
                    if (sameDbStat(sigBefore, sigAfter)) {
                      if (usedWalSpine) walSpine = refreshWalSpine(db, cached.walSpine, walCheck, sigAfter)
                      else if (fallbackInspected && fallbackAnchor) walSpine = { ...fallbackInspected, anchorState: fallbackAnchor }
                    }
                  } else if (fallbackInspected && fallbackAnchor && sameDbStat(sigBefore, statDb(path))) {
                    nextCache = { ...cursor, total: undefined }
                    walSpine = { ...fallbackInspected, anchorState: fallbackAnchor }
                  }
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
                  const fbTailAnchor = fallbackInspected?.tailAnchorIdx ?? 0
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
                    if (fallbackAnchor && row.idx < fbTailAnchor) {
                      fallbackAnchor.cnt += 1
                      fallbackAnchor.bytes += payload.length
                      fallbackAnchor.sumStatus += row.status ?? 0
                      fallbackAnchor.sumType += row.type ?? 0
                      fallbackAnchor.sumIdx += row.idx
                      fallbackAnchor.crc = crc
                    }
                    const message = decodeMessage(id, context, row, payload)
                    if (message) messages.push(message)
                  }
                  const state = { lastIdx, cnt, bytes, sumStatus, sumType, sumIdx, crc }
                  const nextTotal = cachedMatchesCursor && cached.total !== undefined ? cached.total + messages.length : undefined
                  nextCache = { ...state, total: nextTotal }
                  const sigAfter = statDb(path)
                  if (sameDbStat(sigBefore, sigAfter)) {
                    if (usedWalSpine) walSpine = refreshWalSpine(db, cached.walSpine, walCheck, sigAfter)
                    else if (fallbackInspected && fallbackAnchor) walSpine = { ...fallbackInspected, anchorState: fallbackAnchor }
                  }
                  result = { messages, position: encodeCursor(state), restarted: false }
                }
              }
            }
          }
        }
      } finally {
        db.close()
      }
      if (nextCache) {
        const sig = settledSig(sigBefore, path)
        setTailCache(path, {
          ...nextCache,
          sig,
          walSpine,
          summarySig: undefined,
          messages: undefined,
          limit: undefined,
        })
      }
      return result
    },
  }
}
