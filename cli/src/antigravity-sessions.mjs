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
const MESSAGE_TYPES_SQL = `${USER_INPUT}, ${PLANNER_RESPONSE}, ${SYSTEM_MESSAGE}, ${GENERIC}`
const TAIL_CACHE_MAX = 64
const RACY_MS = 2000
const TAIL_RACY_MS = 20
const FULL_SWEEP_MS = 5 * 60_000
const FS_CONCURRENCY = 16
const TAIL_BATCH_MAX = 256
const WAL_MAGIC_LE = 0x377f0682
const WAL_MAGIC_BE = 0x377f0683
const WAL_VERSION = 3007000
const WAL_HEADER_BYTES = 32
const WAL_FRAME_HEADER_BYTES = 24
const MAX_BTREE_DEPTH = 16
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii")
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

function readSqliteVarint(buf, offset) {
  let value = 0n
  for (let i = 0; i < 8; i++) {
    if (offset + i >= buf.length) return null
    const byte = buf[offset + i]
    value = (value << 7n) | BigInt(byte & 0x7f)
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 }
  }
  if (offset + 8 >= buf.length) return null
  value = (value << 8n) | BigInt(buf[offset + 8])
  if (value >= (1n << 63n)) value -= (1n << 64n)
  return { value, next: offset + 9 }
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

function readMainDbHeader(fd, fileSize) {
  const buf = Buffer.allocUnsafe(100)
  if (!readExact(fd, buf, 0)) return null
  if (!buf.subarray(0, 16).equals(SQLITE_MAGIC)) return null
  const rawPageSize = buf.readUInt16BE(16)
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return null
  const hdrPages = buf.readUInt32BE(28)
  const pageCount = hdrPages > 0 ? hdrPages : Math.floor(Number(fileSize) / pageSize)
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) return null
  return {
    pageSize,
    pageCount,
    freelistCount: buf.readUInt32BE(36),
    schemaCookie: buf.readUInt32BE(40),
  }
}

function walkRightmostSpine(mainFd, walFd, walLatestFrame, pageSize, pageCount, rootPage) {
  const pageBuf = Buffer.allocUnsafe(pageSize)
  const spinePages = new Set()
  let pgno = rootPage
  let leftBoundKey = null
  for (let depth = 0; depth < MAX_BTREE_DEPTH; depth++) {
    if (pgno < 1 || pgno > pageCount || spinePages.has(pgno)) return null
    spinePages.add(pgno)
    const walOff = walLatestFrame.get(pgno)
    const ok = walOff !== undefined
      ? readExact(walFd, pageBuf, walOff)
      : readExact(mainFd, pageBuf, (pgno - 1) * pageSize)
    if (!ok) return null
    const hdrOff = pgno === 1 ? 100 : 0
    const pageType = pageBuf[hdrOff]
    if (pageType === 0x05) {
      const cellCount = pageBuf.readUInt16BE(hdrOff + 3)
      const rightMost = pageBuf.readUInt32BE(hdrOff + 8)
      if (cellCount > 0) {
        const ptrArrayEnd = hdrOff + 12 + cellCount * 2
        if (ptrArrayEnd > pageSize) return null
        const cellOff = pageBuf.readUInt16BE(ptrArrayEnd - 2)
        if (cellOff < ptrArrayEnd || cellOff + 5 > pageSize) return null
        const key = readSqliteVarint(pageBuf, cellOff + 4)
        if (!key || key.value < 1n || key.value > BigInt(Number.MAX_SAFE_INTEGER)) return null
        leftBoundKey = Number(key.value)
      }
      pgno = rightMost
      continue
    }
    if (pageType === 0x0d) {
      if (spinePages.size < 2 || leftBoundKey === null) return null
      return { spinePages, tailAnchorIdx: leftBoundKey + 1 }
    }
    return null
  }
  return null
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

  let mainFd
  let walFd
  try {
    mainFd = openSync(path, "r")
    const mainHdr = readMainDbHeader(mainFd, sig.main.size)
    if (!mainHdr) return null
    const { pageSize } = mainHdr
    let pageCount = mainHdr.pageCount
    let freelistCount = mainHdr.freelistCount
    let schemaCookie = mainHdr.schemaCookie
    let walHeader = null
    let walCommitEnd = WAL_HEADER_BYTES
    const walLatestFrame = new Map()

    if (sig.wal !== null) {
      const walSize = Number(sig.wal.size)
      const frameSize = WAL_FRAME_HEADER_BYTES + pageSize
      if (!Number.isSafeInteger(walSize) || walSize < WAL_HEADER_BYTES || (walSize - WAL_HEADER_BYTES) % frameSize !== 0) return null
      walFd = openSync(`${path}-wal`, "r")
      walHeader = readWalHeader(walFd, pageSize)
      if (!walHeader) return null
      const fhdr = Buffer.allocUnsafe(WAL_FRAME_HEADER_BYTES)
      const pending = new Map()
      for (let off = WAL_HEADER_BYTES; off + frameSize <= walSize; off += frameSize) {
        if (!readExact(walFd, fhdr, off)) return null
        const fSalt1 = fhdr.readUInt32BE(8)
        const fSalt2 = fhdr.readUInt32BE(12)
        if (fSalt1 !== walHeader.salt1 || fSalt2 !== walHeader.salt2) break
        const pgno = fhdr.readUInt32BE(0)
        const dbSize = fhdr.readUInt32BE(4)
        if (pgno === 0) return null
        pending.set(pgno, off + WAL_FRAME_HEADER_BYTES)
        if (dbSize > 0) {
          for (const [p, dataOff] of pending) walLatestFrame.set(p, dataOff)
          pending.clear()
          walCommitEnd = off + frameSize
          pageCount = dbSize
        }
      }
      if (walLatestFrame.has(1)) {
        const p1 = Buffer.allocUnsafe(100)
        if (!readExact(walFd, p1, walLatestFrame.get(1))) return null
        freelistCount = p1.readUInt32BE(36)
        schemaCookie = p1.readUInt32BE(40)
      }
    }

    const walked = walkRightmostSpine(mainFd, walFd, walLatestFrame, pageSize, pageCount, rootPage)
    if (!walked) return null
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
      rootPage,
      spinePages: walked.spinePages,
      tailAnchorIdx: walked.tailAnchorIdx,
      anchorState: null,
    }
  } catch {
    return null
  } finally {
    if (walFd !== undefined) closeSync(walFd)
    if (mainFd !== undefined) closeSync(mainFd)
  }
}

function checkWalSpine(path, prev, sig) {
  if (!prev || !prev.anchorState || prev.tailAnchorIdx <= 0 || !sig || sig.journal !== null || sig.wal === null) return null
  if (!sameFile(prev.mainStat, sig.main)) return null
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
    let newCommitEnd = scanStart
    let newPageCount = prev.pageCount
    for (let off = scanStart; off + frameSize <= walSize; off += frameSize) {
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
        if (ps !== prev.pageSize || p1.readUInt32BE(36) !== prev.freelistCount || p1.readUInt32BE(40) !== prev.schemaCookie) return null
      } else if (pgno <= prev.pageCount && !prev.spinePages.has(pgno)) {
        return null
      }
      if (dbSize > 0) {
        newCommitEnd = off + frameSize
        newPageCount = dbSize
      }
    }
    if (newPageCount < prev.pageCount) return null
    return { walHeader, walCommitEnd: newCommitEnd, pageCount: newPageCount, spineChanged: newPageCount > prev.pageCount }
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

function refreshWalSpine(db, path, prev, walCheck, sigAfter) {
  if (!walCheck.spineChanged) {
    return {
      ...prev,
      walStat: sigAfter.wal,
      walHeader: walCheck.walHeader,
      walCommitEnd: walCheck.walCommitEnd,
      pageCount: walCheck.pageCount,
    }
  }
  const next = inspectWalSpine(db, path, sigAfter)
  if (!next || next.tailAnchorIdx < prev.tailAnchorIdx) return null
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
          const walCheck = checkWalSpine(path, cached.walSpine, sigBefore)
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
            if (sameDbStat(sigBefore, sigAfter)) walSpine = refreshWalSpine(db, path, cached.walSpine, walCheck, sigAfter)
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
                // Pin SQLite's read snapshot first, then verify new WAL frames touch only the spine or new pages.
                const fastStopIdx = findStopIdxFrom(db, cached.walSpine.tailAnchorIdx)
                walCheck = checkWalSpine(path, cached.walSpine, sigBefore)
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
                      if (usedWalSpine) walSpine = refreshWalSpine(db, path, cached.walSpine, walCheck, sigAfter)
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
                    if (usedWalSpine) walSpine = refreshWalSpine(db, path, cached.walSpine, walCheck, sigAfter)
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
