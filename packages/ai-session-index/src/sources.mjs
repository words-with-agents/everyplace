import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { makeAnchor, MAX_LINE, readFd, scanStat, verifyAnchor, walk } from "./read.mjs"
import { claudeMessages, codexMessages } from "@loadsheet/harnesses/messages"
import { hostSteps, sessionSteps } from "@loadsheet/harnesses/workflows"
import { t3Database } from "@everyplace/t3-threads"

export const SEARCH_TOOL_LIMIT = 20

const CURSOR_VERSION = 1
// Older CLIs read any version 1 workflow cursor as a transcript with no runs, so one with runs needs its own version.
export const RELATED_CURSOR_VERSION = 2
const TERMINAL_EVENTS = new Set(["task_complete", "turn_aborted", "task_failed"])
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
const hashString = value => createHash("sha256").update(value).digest("hex")

const FAST_WIN = 512
const AMBIGUOUS = Symbol("ambiguous")
const B_TYPE = Buffer.from('"type"')
const B_SESSION_ID = Buffer.from('"sessionId"')
const B_CWD = Buffer.from('"cwd"')
const B_TIMESTAMP = Buffer.from('"timestamp"')
const B_MCP_PREFIX = Buffer.from("mcp__")
const K_FORKED_FROM = { full: Buffer.from('"forkedFrom"'), anchor: Buffer.from('From"'), offset: 7 }
const K_ENTRYPOINT = { full: Buffer.from('"entrypoint"'), anchor: Buffer.from('ypoint"'), offset: 5 }
const K_IS_META = { full: Buffer.from('"isMeta"'), anchor: Buffer.from('Meta"'), offset: 3 }
const K_ROLE = { full: Buffer.from('"role"'), anchor: Buffer.from('role"'), offset: 1 }
const K_TEXT = { full: Buffer.from('"text"'), anchor: Buffer.from('xt"'), offset: 3 }
const K_TOOL_USE_RESULT = { full: Buffer.from('"toolUseResult"'), anchor: Buffer.from('UseResult"'), offset: 5 }
const K_TIMESTAMP = { full: B_TIMESTAMP, anchor: Buffer.from('stamp"'), offset: 5 }
const K_SESSION_ID = { full: B_SESSION_ID, anchor: Buffer.from('Id"'), offset: 8 }
const K_CWD = { full: B_CWD, anchor: Buffer.from('cwd"'), offset: 1 }
const CLAUDE_SKIP_TYPES = new Set(["progress", "file-history-snapshot", "system", "summary"])
const CODEX_SKIP_RESPONSE_TYPES = new Set(["reasoning", "function_call_output", "custom_tool_call_output"])
const CODEX_SKIP_EVENT_TYPES = new Set(["token_count", "agent_reasoning", "agent_message"])

const isJsonWs = b => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d

// Searches for a quoted JSON token via a rare-first-byte SIMD anchor (e.g. `From"` for `"forkedFrom"`),
// then verifies the full token and an unescaped leading `"`.
function findKey(buf, spec, from = 0) {
  const { full, anchor, offset } = spec
  let pos = from + offset
  for (let tries = 0; tries < 64; tries++) {
    const idx = buf.indexOf(anchor, pos)
    if (idx === -1) return -1
    const q = idx - offset
    if (q >= from && q + full.length <= buf.length && buf.compare(full, 0, full.length, q, q + full.length) === 0) {
      if (q === 0 || buf[q - 1] !== 0x5c) return q
      let bs = 0
      for (let j = q - 1; j >= 0 && buf[j] === 0x5c; j--) bs++
      if ((bs & 1) === 0) return q
    }
    pos = idx + anchor.length
  }
  return buf.length
}

const hasKey = (buf, spec, from = 0) => findKey(buf, spec, from) !== -1

function findTopProperty(buf, spec, from = 0) {
  const q = findKey(buf, spec, from)
  if (q <= 0 || q >= buf.length) return -1
  const prev = buf[q - 1]
  if (prev !== 0x2c && prev !== 0x7b && !isJsonWs(prev)) return -1
  let i = q + spec.full.length
  while (i < buf.length && isJsonWs(buf[i])) i++
  return i < buf.length && buf[i] === 0x3a ? q : -1
}

function readPlainString(buf, quotePos, limit) {
  const start = quotePos + 1
  for (let i = start; i < limit; i++) {
    const b = buf[i]
    if (b === 0x22) return { value: buf.toString("utf8", start, i), end: i + 1 }
    if (b === 0x5c || b < 0x20) return AMBIGUOUS
  }
  return null
}

function skipJsonString(buf, quotePos, limit) {
  for (let i = quotePos + 1; i < limit; i++) {
    const b = buf[i]
    if (b === 0x5c) {
      i++
      continue
    }
    if (b === 0x22) return i + 1
  }
  return -1
}

function skipJsonValue(buf, pos, limit) {
  if (pos >= limit) return -1
  const first = buf[pos]
  if (first === 0x22) return skipJsonString(buf, pos, limit)
  if (first === 0x7b || first === 0x5b) {
    let depth = 1
    let i = pos + 1
    while (i < limit && depth > 0) {
      const b = buf[i]
      if (b === 0x22) {
        i = skipJsonString(buf, i, limit)
        if (i === -1) return -1
        continue
      }
      if (b === 0x7b || b === 0x5b) depth++
      else if (b === 0x7d || b === 0x5d) depth--
      i++
    }
    return depth === 0 ? i : -1
  }
  let i = pos
  while (i < limit && !isJsonWs(buf[i]) && buf[i] !== 0x2c && buf[i] !== 0x7d && buf[i] !== 0x5d) i++
  return i
}

function tailDepthAfter(tail, pos, wantDepth) {
  let depth = 0
  let arrDepth = 0
  let inStr = false
  let esc = false
  for (let i = pos; i < tail.length; i++) {
    const b = tail[i]
    if (inStr) {
      if (esc) esc = false
      else if (b === 0x5c) esc = true
      else if (b === 0x22) inStr = false
      continue
    }
    if (b === 0x22) inStr = true
    else if (b === 0x7b) {
      if (depth <= wantDepth) return 0
      depth++
    } else if (b === 0x7d) {
      depth--
      if (depth < wantDepth) return 0
    } else if (b === 0x5b) {
      arrDepth++
    } else if (b === 0x5d) {
      arrDepth--
      if (arrDepth < 0) return 0
    }
  }
  return inStr || arrDepth !== 0 ? 0 : depth
}

function extractTailString(tail, keyBuf, wantDepth = -1) {
  const idx = tail.lastIndexOf(keyBuf)
  if (idx === -1) return undefined
  if (idx > 0) {
    const prev = tail[idx - 1]
    if (prev !== 0x2c && prev !== 0x7b && !isJsonWs(prev)) return AMBIGUOUS
  }
  let i = idx + keyBuf.length
  while (i < tail.length && isJsonWs(tail[i])) i++
  if (i >= tail.length || tail[i] !== 0x3a) return AMBIGUOUS
  i++
  while (i < tail.length && isJsonWs(tail[i])) i++
  if (i >= tail.length || tail[i] !== 0x22) return AMBIGUOUS
  const str = readPlainString(tail, i, tail.length)
  if (str === null || str === AMBIGUOUS) return AMBIGUOUS
  let after = str.end
  while (after < tail.length && isJsonWs(tail[after])) after++
  if (after >= tail.length || (tail[after] !== 0x2c && tail[after] !== 0x7d)) return AMBIGUOUS
  if (tailDepthAfter(tail, after, wantDepth) !== wantDepth) return AMBIGUOUS
  return str.value
}

function scanMessageFirstBlock(head, pos, limit) {
  let i = pos
  while (i < limit && isJsonWs(head[i])) i++
  if (i >= limit || head[i] !== 0x7b) return null
  i++
  while (i < limit) {
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] === 0x7d) break
    if (head[i] !== 0x22) return AMBIGUOUS
    const k = readPlainString(head, i, limit)
    if (k === AMBIGUOUS) return AMBIGUOUS
    if (k === null) break
    i = k.end
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] !== 0x3a) return AMBIGUOUS
    i++
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit) break
    if (k.value === "content") {
      if (head[i] !== 0x5b) return AMBIGUOUS
      i++
      while (i < limit && isJsonWs(head[i])) i++
      if (i >= limit || head[i] !== 0x7b) return AMBIGUOUS
      i++
      let blockType
      let blockAfter = i
      while (i < limit) {
        while (i < limit && isJsonWs(head[i])) i++
        if (i >= limit || head[i] === 0x7d) break
        if (head[i] !== 0x22) return AMBIGUOUS
        const bk = readPlainString(head, i, limit)
        if (bk === AMBIGUOUS) return AMBIGUOUS
        if (bk === null) break
        i = bk.end
        while (i < limit && isJsonWs(head[i])) i++
        if (i >= limit || head[i] !== 0x3a) return AMBIGUOUS
        i++
        while (i < limit && isJsonWs(head[i])) i++
        if (i >= limit) break
        if (bk.value === "type") {
          if (head[i] !== 0x22) return AMBIGUOUS
          const bv = readPlainString(head, i, limit)
          if (bv === AMBIGUOUS) return AMBIGUOUS
          if (bv === null) break
          blockType = bv.value
          blockAfter = bv.end
          i = bv.end
        } else if (bk.value === "is_error") {
          return AMBIGUOUS
        } else {
          const next = skipJsonValue(head, i, limit)
          if (next === -1) break
          i = next
        }
        while (i < limit && isJsonWs(head[i])) i++
        if (i < limit && head[i] === 0x2c) i++
        else break
      }
      return blockType ? { blockType, blockAfter } : null
    }
    const next = skipJsonValue(head, i, limit)
    if (next === -1) break
    i = next
    while (i < limit && isJsonWs(head[i])) i++
    if (i < limit && head[i] === 0x2c) i++
    else break
  }
  return null
}

function scanCodexPayload(head, pos, limit) {
  let i = pos
  while (i < limit && isJsonWs(head[i])) i++
  if (i >= limit || head[i] !== 0x7b) return AMBIGUOUS
  i++
  let payloadType
  while (i < limit) {
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] === 0x7d) break
    if (head[i] !== 0x22) return AMBIGUOUS
    const k = readPlainString(head, i, limit)
    if (k === AMBIGUOUS) return AMBIGUOUS
    if (k === null) break
    i = k.end
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] !== 0x3a) return AMBIGUOUS
    i++
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit) break
    if (k.value === "type") {
      if (head[i] !== 0x22) return AMBIGUOUS
      const v = readPlainString(head, i, limit)
      if (v === AMBIGUOUS) return AMBIGUOUS
      if (v === null) break
      payloadType = v.value
      i = v.end
    } else if (k.value === "role") {
      return AMBIGUOUS
    } else {
      const next = skipJsonValue(head, i, limit)
      if (next === -1) break
      i = next
    }
    while (i < limit && isJsonWs(head[i])) i++
    if (i < limit && head[i] === 0x2c) i++
    else break
  }
  return payloadType ? { payloadType } : null
}

function scanSearchHead(head, claude) {
  const limit = head.length
  let i = 1
  const out = {
    type: undefined,
    sessionId: undefined,
    cwd: undefined,
    timestamp: undefined,
    payloadType: undefined,
    blockType: undefined,
    blockAfter: 0,
  }
  while (i < limit) {
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] === 0x7d) break
    if (head[i] !== 0x22) return null
    const k = readPlainString(head, i, limit)
    if (k === AMBIGUOUS) return null
    if (k === null) break
    i = k.end
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit || head[i] !== 0x3a) return null
    i++
    while (i < limit && isJsonWs(head[i])) i++
    if (i >= limit) break
    const key = k.value
    if (key === "forkedFrom" || key === "entrypoint" || key === "isMeta") {
      if (head[i] === 0x66 || head[i] === 0x6e) {
        const next = skipJsonValue(head, i, limit)
        if (next === -1) return null
        const tok = head.toString("ascii", i, next)
        if (tok !== "false" && tok !== "null") return null
        i = next
      } else {
        return null
      }
    } else if (key === "type" || key === "sessionId" || key === "cwd" || key === "timestamp") {
      if (head[i] === 0x6e && (key === "sessionId" || key === "cwd")) {
        const next = skipJsonValue(head, i, limit)
        if (next === -1 || head.toString("ascii", i, next) !== "null") return null
        i = next
      } else if (head[i] !== 0x22) {
        return null
      } else {
        const v = readPlainString(head, i, limit)
        if (v === AMBIGUOUS) return null
        if (v === null) break
        out[key] = v.value
        i = v.end
      }
    } else if (claude && key === "message") {
      const msg = scanMessageFirstBlock(head, i, limit)
      if (msg === AMBIGUOUS) return null
      if (msg) {
        out.blockType = msg.blockType
        out.blockAfter = msg.blockAfter
      }
      const next = skipJsonValue(head, i, limit)
      if (next === -1) break
      i = next
    } else if (!claude && key === "payload") {
      const p = scanCodexPayload(head, i, limit)
      if (p === AMBIGUOUS) return null
      if (p) out.payloadType = p.payloadType
      const next = skipJsonValue(head, i, limit)
      if (next === -1) break
      i = next
    } else {
      const next = skipJsonValue(head, i, limit)
      if (next === -1) break
      i = next
    }
    while (i < limit && isJsonWs(head[i])) i++
    if (i < limit && head[i] === 0x2c) i++
    else break
  }
  return out
}

// Fast-path for large (>512 B) search lines. Returns true when handled without JSON.parse,
// false when the caller must fall back to JSON.parse.
function trySkipSearchLine(line, claude, ctxState) {
  const len = line.length
  if (len <= FAST_WIN || line[0] !== 0x7b || line[len - 1] !== 0x7d) return false
  const head = line.subarray(0, FAST_WIN)
  const tail = line.subarray(len - FAST_WIN)
  const info = scanSearchHead(head, claude)
  if (!info) return false

  let type = info.type
  if (type === undefined) {
    type = extractTailString(tail, B_TYPE, -1)
    if (type === AMBIGUOUS || type === undefined) return false
  }

  let timestamp = info.timestamp
  if (timestamp === undefined) {
    timestamp = extractTailString(tail, B_TIMESTAMP, -1)
    if (timestamp === AMBIGUOUS) return false
    if (timestamp === undefined && hasKey(line, K_TIMESTAMP)) return false
  }

  if (!claude) {
    if (type === "response_item") {
      if (CODEX_SKIP_RESPONSE_TYPES.has(info.payloadType)) {
        return !hasKey(line, K_ROLE)
      }
      if (info.payloadType === "function_call" || info.payloadType === "custom_tool_call") {
        return line.indexOf(B_MCP_PREFIX) === -1 && !hasKey(line, K_ROLE)
      }
      return false
    }
    if (type === "event_msg") {
      return CODEX_SKIP_EVENT_TYPES.has(info.payloadType)
    }
    return false
  }

  const isSkipType = CLAUDE_SKIP_TYPES.has(type)
  const isAssistant = type === "assistant"
  const isUserToolResult = type === "user"
    && info.blockType === "tool_result"
    && ctxState.mcpIds.size === 0
    && ctxState.state.via !== undefined
    && !ctxState.state.command
  if (!isSkipType && !isAssistant && !isUserToolResult) return false

  let sessionId = info.sessionId
  if (sessionId === undefined) {
    sessionId = extractTailString(tail, B_SESSION_ID, -1)
    if (sessionId === AMBIGUOUS) return false
    if (sessionId === undefined && hasKey(line, K_SESSION_ID)) return false
  }
  let cwdVal = info.cwd
  if (cwdVal === undefined) {
    cwdVal = extractTailString(tail, B_CWD, -1)
    if (cwdVal === AMBIGUOUS) return false
    if (cwdVal === undefined && hasKey(line, K_CWD)) return false
  }

  const metaChanges = ctxState.wouldChangeMeta(sessionId, cwdVal)
  if (metaChanges && hasKey(line, K_FORKED_FROM)) return false

  if (isAssistant) {
    if (line.indexOf(B_MCP_PREFIX) !== -1) return false
  } else if (isUserToolResult) {
    if (hasKey(tail, K_IS_META) || hasKey(tail, K_ENTRYPOINT)) return false
    const turIdx = findTopProperty(line, K_TOOL_USE_RESULT, info.blockAfter)
    if (turIdx === -1) {
      if (hasKey(line, K_TEXT, info.blockAfter)) return false
      if (hasKey(line, K_IS_META)) return false
    }
  }

  if (metaChanges) ctxState.applyClaudeMeta(sessionId, cwdVal)
  return true
}

// Keep only minimal parser flags in persisted cursors so neither prompts,
// tool payloads, nor foreign project paths ever enter the cache database.
function snapshotState(claude, state) {
  if (claude) {
    const out = {}
    if (typeof state.via === "string") out.via = state.via
    if (state.command && typeof state.command.hash === "string" && Number.isSafeInteger(state.command.lineIndex)) {
      out.command = { hash: state.command.hash, lineIndex: state.command.lineIndex }
    }
    return out
  }
  const out = {
    started: Boolean(state.started),
    copying: Boolean(state.copying),
  }
  if (typeof state.via === "string") out.via = state.via
  if (typeof state.child === "boolean") out.child = state.child
  if (typeof state.recordsTurnErrors === "boolean") out.recordsTurnErrors = state.recordsTurnErrors
  if (typeof state.since === "number" && Number.isFinite(state.since)) out.since = state.since
  if (state.task === true) out.task = true
  return out
}

function restoreState(claude, state, saved) {
  if (!isRecord(saved)) return false
  if (claude) {
    if (saved.via !== undefined) {
      if (typeof saved.via !== "string") return false
      state.via = saved.via
    }
    if (saved.command !== undefined) {
      if (!isRecord(saved.command) || typeof saved.command.hash !== "string" || !Number.isSafeInteger(saved.command.lineIndex)) return false
      state.command = { hash: saved.command.hash, lineIndex: saved.command.lineIndex }
    }
    return true
  }
  if (typeof saved.started !== "boolean" || typeof saved.copying !== "boolean") return false
  state.started = saved.started
  state.copying = saved.copying
  if (saved.via !== undefined) {
    if (typeof saved.via !== "string") return false
    state.via = saved.via
  }
  if (saved.child !== undefined) {
    if (typeof saved.child !== "boolean") return false
    state.child = saved.child
  }
  if (saved.recordsTurnErrors !== undefined) {
    if (typeof saved.recordsTurnErrors !== "boolean") return false
    state.recordsTurnErrors = saved.recordsTurnErrors
  }
  if (saved.since !== undefined) {
    if (typeof saved.since !== "number" || !Number.isFinite(saved.since)) return false
    state.since = saved.since
  }
  if (saved.task !== undefined) {
    if (typeof saved.task !== "boolean") return false
    state.task = saved.task
  }
  return true
}

// Keep only the minimal MCP call/result fields that sessionSteps inspects so
// long turns with large built-in Read/Bash/CommandExecution payloads do not
// accumulate tens of megabytes in turn.records.
function extractMcpRecord(claude, row, p, event, mcpIds) {
  if (claude) {
    const content = row.message?.content
    if (!Array.isArray(content)) return null
    if (row.type === "assistant") {
      let uses
      for (const block of content) {
        if (block?.type === "tool_use" && typeof block.name === "string" && block.name.startsWith("mcp__")) {
          uses ??= []
          uses.push({ type: "tool_use", id: block.id, name: block.name })
          if (typeof block.id === "string" && block.id) mcpIds.add(block.id)
        }
      }
      return uses ? { type: "assistant", message: { content: uses } } : null
    }
    if (row.type === "user" && mcpIds.size > 0) {
      let results
      for (const block of content) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && mcpIds.has(block.tool_use_id)) {
          results ??= []
          results.push({ type: "tool_result", tool_use_id: block.tool_use_id, is_error: block.is_error, content: block.content })
        }
      }
      if (!results) return null
      return content.length === 1 && row.toolUseResult !== undefined
        ? { type: "user", toolUseResult: row.toolUseResult, message: { content: results } }
        : { type: "user", message: { content: results } }
    }
    return null
  }
  if (row.type === "response_item" && p.type === "function_call") {
    const isMcp = (typeof p.namespace === "string" && p.namespace.startsWith("mcp__"))
      || (typeof p.name === "string" && p.name.startsWith("mcp__"))
    if (!isMcp) return null
    return { type: "response_item", payload: { type: "function_call", call_id: p.call_id, namespace: p.namespace, name: p.name } }
  }
  if (event?.type === "mcp_tool_call_begin" || event?.type === "mcp_tool_call_end") return row
  if (event?.type === "item_completed" && p.item?.type === "McpToolCall") return row
  return null
}

function parseRow(text) {
  const row = JSON.parse(text)
  if (!isRecord(row)) throw new SyntaxError("Expected a transcript record.")
  if (row.timestamp !== null && typeof row.timestamp === "object") throw new SyntaxError("Invalid transcript timestamp.")
  if ((row.type === "session_meta" || row.type === "turn_context" || row.type === "response_item") && !isRecord(row.payload))
    throw new SyntaxError("Expected a transcript payload.")
  return row
}

// Smaller transcripts are cheap to read whole, so they keep no cursor.
const RESUME_MIN_BYTES = 1 << 20
const mentionsProject = (row, projects) => projects.has(row.cwd) || projects.has(row.payload?.cwd)

// A transcript that never entered a selected project has no runs, so after one full read only its new lines
// need checking. Returns null when a new line enters a project or looks wrong: the full read then decides what
// to record or which error to throw.
function resumeUnrelated(fd, stat, projects, buffer, cursor) {
  if (cursor?.v !== CURSOR_VERSION || !verifyAnchor(fd, stat, cursor)) return null
  let done
  try {
    done = readFd(fd, stat, cursor.offset, null, text => {
      if (!text.trim()) return
      const row = parseRow(text)
      const badTurn = row.type === "event_msg" && row.payload?.type === "task_started" && row.payload.turn_id && typeof row.payload.turn_id !== "string"
      if (mentionsProject(row, projects) || badTurn || (row.sessionId && typeof row.sessionId !== "string"))
        throw new Error("Read the whole transcript.")
    }, { strict: true, buffer })
  } catch {
    return null
  }
  return done === stat.size ? { v: CURSOR_VERSION, ...makeAnchor(fd, stat, done) } : null
}

// Workflow cursors point at the line that named the session, so its id never enters the database.
function readSession(fd, sessionLine, offset, claude, buffer) {
  if (sessionLine === null) return { session: undefined }
  if (!Array.isArray(sessionLine) || !sessionLine.every(Number.isSafeInteger)) return null
  const [start, end] = sessionLine
  if (start < 0 || end <= start || end > offset) return null
  let session
  try {
    readFd(fd, { size: end }, start, null, text => {
      const row = parseRow(text)
      session = claude ? row.sessionId : row.payload.id
    }, { strict: true, buffer })
  } catch {
    return null
  }
  return typeof session === "string" ? { session } : null
}

// Replay from the start of the open turn (when verified) or from byte 0 so late
// tool results join their original call without checkpointing prompts or outputs.
function transcript(home, source, path, stat, projects, record, search, buffer, resumeOptions, projectHashes) {
  const claude = source === "claude"
  const reader = claude ? claudeMessages : codexMessages
  const state = reader.initial()
  const context = { place: { home, cwd: home, env: {} }, source: reader.fromPath(path), lineIndex: -1 }
  let session, sessionLine, cwd, turn, pendingTurn
  let mcpIds = new Set()
  let openCheckpoint = null
  let related = !search && resumeOptions?.cursor?.v === RELATED_CURSOR_VERSION
  const track = search || stat.size >= RESUME_MIN_BYTES

  let fd
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (search && error.code === "ENOENT") return false
    throw error
  }

  try {
    if (!search && !related && resumeOptions?.cursor) {
      const cursor = resumeUnrelated(fd, stat, projects, buffer, resumeOptions.cursor)
      if (cursor) return { cursor }
    }
    let startOffset = 0
    const prevCursor = (search || related) && resumeOptions?.cursor && !resumeOptions.cursor.skipped ? resumeOptions.cursor : null
    if (prevCursor) {
      const valid = prevCursor.v === (search ? CURSOR_VERSION : RELATED_CURSOR_VERSION)
        && Number.isSafeInteger(prevCursor.lineIndex)
        && prevCursor.lineIndex >= -1
        && (!search || prevCursor.session === null || typeof prevCursor.session === "string")
        && (prevCursor.cwdHash === null || (typeof prevCursor.cwdHash === "string" && projectHashes.hashToProject.has(prevCursor.cwdHash)))
        && verifyAnchor(fd, stat, prevCursor)
        && restoreState(claude, state, prevCursor.state)
      const named = valid && (search ? prevCursor : readSession(fd, prevCursor.sessionLine, prevCursor.offset, claude, buffer))
      if (!named) return "reset"
      startOffset = prevCursor.offset
      context.lineIndex = prevCursor.lineIndex
      session = named.session ?? undefined
      sessionLine = prevCursor.sessionLine
      cwd = prevCursor.cwdHash !== null ? projectHashes.hashToProject.get(prevCursor.cwdHash) : undefined
      resumeOptions.onResume?.(startOffset)
    } else {
      resumeOptions?.onFull?.()
    }

    const flush = () => {
      if (!turn) return
      const { records, ...input } = turn
      record({ source, ...input, ...(search && { session }), steps: records.length ? sessionSteps(records) : [] })
      turn = undefined
      if (mcpIds.size) mcpIds = new Set()
      if (!pendingTurn) openCheckpoint = null
    }

    const fastCtx = search
      ? {
          mcpIds,
          state,
          wouldChangeMeta(nextSession, nextCwd) {
            return Boolean((nextSession && nextSession !== session) || (nextCwd && nextCwd !== cwd))
          },
          applyClaudeMeta(nextSession, nextCwd) {
            if (nextSession && nextSession !== session) {
              flush()
              session = nextSession
              cwd = undefined
            }
            if (nextCwd && nextCwd !== cwd) {
              flush()
              cwd = nextCwd
            }
          },
        }
      : null

    const handleParsedLine = (text, lineStart, lineEnd) => {
      const preLineIndex = context.lineIndex
      const preSession = session
      const preSessionLine = sessionLine
      const preCwd = cwd
      let preState = null
      const capturePreState = () => {
        if (track && preState === null) preState = snapshotState(claude, state)
      }

      context.lineIndex++
      if (!text.trim()) return
      const row = parseRow(text)
      const p = row.payload
      if (!search && !related) related = mentionsProject(row, projects)
      const event = row.type === "event_msg" && p
      if (claude) {
        if (row.forkedFrom) return
        if (row.sessionId && row.sessionId !== session) {
          flush()
          session = row.sessionId
          sessionLine = [lineStart, lineEnd]
          cwd = undefined
        }
        if (row.cwd && row.cwd !== cwd) {
          flush()
          cwd = row.cwd
        }
      } else {
        if (row.type === "session_meta") {
          if (!session) {
            session = p.id
            sessionLine = [lineStart, lineEnd]
            cwd = p.cwd
            reader.parseRecord(row, state, context)
          }
          return
        }
        if (event?.type === "task_started") {
          if (state.copying && typeof p.started_at !== "number") return
          capturePreState()
          reader.parseRecord(row, state, context)
        }
        if (state.copying || row.metadata?.inherited_user_message) return
        if (row.type === "turn_context" && p.cwd && p.cwd !== cwd) {
          flush()
          cwd = p.cwd
        }
      }
      if (!session) return
      if (TERMINAL_EVENTS.has(event?.type)) {
        flush()
        pendingTurn = undefined
        openCheckpoint = null
        return
      }
      const taskStarted = event?.type === "task_started"
      if (!taskStarted && !projects.has(cwd)) return
      const at = Date.parse(row.timestamp)
      if (!Number.isFinite(at)) return
      const child = context.source.child || state.child || row.isSidechain
      const start = key => {
        if (typeof session !== "string" || (key && typeof key !== "string")) throw new SyntaxError("Invalid transcript identifier.")
        if (track) {
          openCheckpoint = {
            offset: lineStart,
            lineIndex: preLineIndex,
            session: preSession,
            sessionLine: preSessionLine,
            cwd: preCwd,
            state: preState ?? snapshotState(claude, state),
          }
        }
        return {
          at, runId: key && JSON.stringify([session, key]), eventId: String(context.lineIndex),
          actor: child ? "agent" : undefined, records: [], ...(track && { turnOffset: lineStart }),
        }
      }
      if (taskStarted) {
        flush()
        pendingTurn = start(p.turn_id)
        return
      }
      const currentTurn = key => {
        turn ??= pendingTurn ?? start(key)
        pendingTurn = undefined
        return turn
      }
      if (row.type === "user" || (row.type === "response_item" && p.role === "user") || event?.type === "user_message") {
        const entry = event ? { ...row, type: "response_item", payload: {
          type: "message", role: "user", content: [{ type: "input_text", text: p.message }],
        } } : row
        capturePreState()
        const message = reader.parseRecord(entry, state, context)[0]?.message
        if (message?.by === "user" && message.kind === "prompt") {
          if (claude || (search && turn?.prompt && turn.prompt !== message.text)) flush()
          currentTurn(row.uuid).prompt ??= message.text
        } else if (message?.by === "wake") {
          currentTurn(row.uuid).actor = "automation"
        }
      }
      const mcpRecord = extractMcpRecord(claude, row, p, event, mcpIds)
      if (mcpRecord) currentTurn().records.push(mcpRecord)
    }

    const done = search
      ? readFd(fd, stat, startOffset, null, (buf, start, end, _ctx, lineStart) => {
          let s = start
          let e = end
          while (s < e && isJsonWs(buf[s])) s++
          while (e > s && isJsonWs(buf[e - 1])) e--
          if (s === e) {
            context.lineIndex++
            return
          }
          if (e - s > FAST_WIN && buf[s] === 0x7b && buf[e - 1] === 0x7d) {
            fastCtx.mcpIds = mcpIds
            if (trySkipSearchLine(buf.subarray(s, e), claude, fastCtx)) {
              context.lineIndex++
              return
            }
          }
          handleParsedLine(buf.toString("utf8", s, e), lineStart)
        }, { strict: true, buffer, raw: true })
      : readFd(fd, stat, startOffset, null, (text, _ctx, lineStart, lineEnd) => handleParsedLine(text, lineStart, lineEnd), { strict: true, buffer })

    let nextCursor = null
    if (resumeOptions && track && (search || related)) {
      const cp = openCheckpoint ?? {
        offset: done,
        lineIndex: context.lineIndex,
        session,
        sessionLine,
        cwd,
        state: snapshotState(claude, state),
      }
      if (cp.offset > 0 && (cp.session == null || typeof cp.session === "string")) {
        nextCursor = {
          v: search ? CURSOR_VERSION : RELATED_CURSOR_VERSION,
          ...makeAnchor(fd, stat, cp.offset),
          lineIndex: cp.lineIndex,
          ...(search ? { session: cp.session ?? null } : { sessionLine: cp.sessionLine ?? null }),
          cwdHash: cp.cwd !== undefined ? (projectHashes.projectToHash.get(cp.cwd) ?? null) : null,
          state: cp.state,
        }
      }
    }
    flush()
    if (!search && done !== stat.size) throw new Error("A workflow transcript is incomplete. Retry after it finishes writing.")
    if (!search && !related && stat.size >= RESUME_MIN_BYTES && typeof session === "string" && session)
      return { cursor: { v: CURSOR_VERSION, ...makeAnchor(fd, stat, done) } }
    return resumeOptions ? { cursor: nextCursor } : undefined
  } finally {
    closeSync(fd)
  }
}

const CWD_KEY = Buffer.from('"cwd"')
const TURN_CONTEXT = Buffer.from('"turn_context"')

function hasEscapedCwd(buf, hasMore) {
  const len = buf.length
  let from = 0
  while (from < len) {
    const idx = buf.indexOf(CWD_KEY, from)
    if (idx === -1) return false
    let i = idx + CWD_KEY.length
    while (i < len && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++
    if (i >= len) return hasMore
    if (buf[i] !== 0x3a) {
      from = idx + CWD_KEY.length
      continue
    }
    i++
    while (i < len && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++
    if (i >= len) return hasMore
    if (buf[i] !== 0x22) {
      from = i
      continue
    }
    i++
    let closed = false
    while (i < len) {
      const b = buf[i]
      if (b === 0x22) {
        closed = true
        i++
        break
      }
      if (b === 0x5c) {
        if (i + 1 >= len) return hasMore
        const next = buf[i + 1]
        if (next === 0x75 || next === 0x2f) return true
        i += 2
        continue
      }
      i++
    }
    if (!closed && hasMore) return true
    from = i
  }
  return false
}

// Claude sessions can change cwd after launch, so the directory alone cannot exclude them.
function projectPrefilter(path, stat, claude, projects, needles, maxOverlap, buffer, prevCursor = null) {
  if (maxOverlap >= buffer.length >> 1) return { status: "parse", cursor: null, verified: false }
  let fd
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing", cursor: null, verified: false }
    throw error
  }
  try {
    if (stat.size === 0) return { status: "skip", cursor: null, verified: false }
    let pos = 0
    let overlap = 0
    let carried = 0
    let checkedHead = claude
    let inTurnContextLine = false
    let verified = false

    if (
      prevCursor
      && prevCursor.skipped === true
      && prevCursor.v === CURSOR_VERSION
      && Number.isSafeInteger(prevCursor.carried)
      && prevCursor.carried >= 0
      && typeof prevCursor.inTurnContextLine === "boolean"
      && verifyAnchor(fd, stat, prevCursor)
    ) {
      verified = true
      pos = prevCursor.offset
      carried = prevCursor.carried
      checkedHead = true
      inTurnContextLine = prevCursor.inTurnContextLine
      if (pos < stat.size && maxOverlap > 0 && carried > 0) {
        overlap = Math.min(maxOverlap, carried, pos)
        if (overlap > 0) {
          const got = readSync(fd, buffer, 0, overlap, pos - overlap)
          if (got !== overlap) {
            verified = false
            pos = 0
            overlap = 0
            carried = 0
            checkedHead = claude
            inTurnContextLine = false
          }
        }
      }
    }

    while (pos < stat.size) {
      const n = readSync(fd, buffer, overlap, Math.min(buffer.length - overlap, stat.size - pos), pos)
      if (n === 0) break
      const fresh = buffer.subarray(overlap, overlap + n)
      const hasMore = pos + n < stat.size
      let scanStart = 0
      if (!checkedHead) {
        checkedHead = true
        const nl = fresh.indexOf(10)
        if (nl === -1) return { status: "parse", cursor: null, verified }
        try {
          const head = JSON.parse(fresh.toString("utf8", 0, nl))
          if (
            !isRecord(head)
            || head.type !== "session_meta"
            || (head.timestamp !== null && typeof head.timestamp === "object")
            || !isRecord(head.payload)
            || typeof head.payload.cwd !== "string"
            || projects.has(head.payload.cwd)
          ) return { status: "parse", cursor: null, verified }
        } catch {
          return { status: "parse", cursor: null, verified }
        }
        scanStart = nl + 1
      }
      const scanView = buffer.subarray(scanStart, overlap + n)
      let scanChunk = claude
      if (!claude) {
        const firstTc = inTurnContextLine ? 0 : scanView.indexOf(TURN_CONTEXT)
        if (firstTc !== -1) {
          scanChunk = true
          const lastTc = scanView.lastIndexOf(TURN_CONTEXT)
          if (lastTc !== -1) inTurnContextLine = scanView.indexOf(10, lastTc + TURN_CONTEXT.length) === -1
          else inTurnContextLine = fresh.indexOf(10) === -1
        }
      }
      if (scanChunk) {
        const unfinished = !hasMore && fresh[n - 1] !== 10
        if (hasEscapedCwd(scanView, hasMore || unfinished)) return { status: "parse", cursor: null, verified }
        for (const needle of needles) {
          if (scanView.indexOf(needle) !== -1) return { status: "parse", cursor: null, verified }
        }
      }
      if (carried + n > MAX_LINE) {
        const firstNl = fresh.indexOf(10)
        if (firstNl !== -1) {
          if (carried + firstNl > MAX_LINE)
            throw Object.assign(new Error("A transcript line was too large."), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
          carried = n - 1 - fresh.lastIndexOf(10)
        } else {
          carried += n
        }
      } else {
        const lastNl = fresh.lastIndexOf(10)
        carried = lastNl === -1 ? carried + n : n - 1 - lastNl
      }
      pos += n
      if (pos < stat.size && maxOverlap > 0) {
        overlap = Math.min(maxOverlap, scanView.length)
        scanView.copy(buffer, 0, scanView.length - overlap)
      } else {
        overlap = 0
      }
    }
    const cursor = pos > 0
      ? {
          v: CURSOR_VERSION,
          skipped: true,
          ...makeAnchor(fd, stat, pos),
          carried,
          inTurnContextLine,
        }
      : null
    return { status: "skip", cursor, verified }
  } finally {
    closeSync(fd)
  }
}

export function scanTranscripts(home, source, projects, visit, archived, { search, env = {}, onLocked } = {}) {
  const claude = source === "claude"
  const codexHome = env.CODEX_HOME || join(home, ".codex")
  const roots = [claude ? join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects") : join(codexHome, "sessions")]
  const archive = join(codexHome, "archived_sessions")
  if (!claude && (archived || existsSync(archive))) roots.push(archive)
  let sharedBuf
  let needles
  let maxOverlap = 0
  const projectToHash = new Map()
  const hashToProject = new Map()
  for (const project of projects) {
    if (!project) continue
    const digest = hashString(project)
    projectToHash.set(project, digest)
    hashToProject.set(digest, project)
  }
  const projectHashes = { projectToHash, hashToProject }
  if (search && projects.size) {
    const list = []
    for (const project of projects) {
      if (!project) {
        list.length = 0
        break
      }
      const buf = Buffer.from(JSON.stringify(project), "utf8")
      list.push(buf)
      if (buf.length - 1 > maxOverlap) maxOverlap = buf.length - 1
    }
    if (list.length) {
      needles = list
      maxOverlap = Math.max(maxOverlap, TURN_CONTEXT.length - 1, CWD_KEY.length - 1)
    }
  }
  for (const root of roots) {
    const files = walk(root, claude ? /\.jsonl$/ : /^rollout-.*\.jsonl$/, 8, true, search, onLocked)
    for (const path of files) {
      const stat = search ? scanStat(path, onLocked) : statSync(path)
      if (!stat) continue
      visit(path, [stat.ino, stat.size, stat.mtimeMs, ...(search ? [stat.ctimeMs] : [])], (record, resumeOptions) => {
        sharedBuf ??= Buffer.allocUnsafe(1 << 20)
        const prevCursor = resumeOptions?.cursor ?? null
        if (prevCursor && !prevCursor.skipped) {
          const res = transcript(home, source, path, stat, projects, record, search, sharedBuf, resumeOptions, projectHashes)
          if (res !== "reset") return res
        }
        if (needles) {
          const pre = projectPrefilter(path, stat, claude, projects, needles, maxOverlap, sharedBuf, prevCursor?.skipped ? prevCursor : null)
          if (pre.status === "missing") return false
          if (pre.status === "skip") {
            if (resumeOptions) {
              if (pre.verified) resumeOptions.onSkip?.()
              else resumeOptions.onFull?.()
              return { cursor: pre.cursor }
            }
            return
          }
        }
        const fullOpts = resumeOptions ? { onFull: resumeOptions.onFull } : resumeOptions
        return transcript(home, source, path, stat, projects, record, search, sharedBuf, fullOpts, projectHashes)
      })
    }
  }
  return roots.includes(archive)
}

function readThread(thread, items, messages, record) {
  const groups = new Map()
  const requests = new Map()
  const attempted = new Set()
  const agent = JSON.parse(thread.payload_json).lineage?.relationshipToParent === "subagent"
  for (const row of messages.iterate(thread.thread_id)) {
    const msg = JSON.parse(row.payload_json)
    if (!row.run_id || agent || requests.has(row.run_id)) continue
    const human = msg.createdBy === "user" && !msg.notification && !msg.delegatedCompletion
    requests.set(row.run_id, { at: Date.parse(row.created_at), actor: human ? "user" : "automation", prompt: human ? msg.text : undefined })
  }
  for (const row of items.iterate(thread.thread_id)) {
    const payload = JSON.parse(row.payload_json)
    const steps = hostSteps(payload, row.status)
    if (!steps.length) continue
    attempted.add(row.run_id)
    const name = payload.toolName
    const source = /^(executor\.invoke|mcp__executor__invoke)$/.test(name) ? "invoke"
      : /^(executor\.|mcp__executor__)/.test(name) ? "executor" : "t3"
    const runId = row.run_id && JSON.stringify([thread.thread_id, row.run_id])
    const key = JSON.stringify([source, runId, runId ? null : row.turn_item_id])
    const group = groups.get(key) ?? {
      source, runId, eventId: row.turn_item_id, steps: [], actor: agent ? "agent" : "unknown",
      at: Date.parse(payload.startedAt ?? row.updated_at), ...requests.get(row.run_id),
    }
    group.steps.push(...steps)
    groups.set(key, group)
  }
  for (const group of groups.values()) record(group)
  for (const [id, request] of requests) {
    if (!attempted.has(id) && request.prompt)
      record({ source: "t3", ...request, runId: JSON.stringify([thread.thread_id, id]), steps: [] })
  }
}

const T3_WORKTREE = "CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END"

export const T3_SEARCH_THREADS = `WITH wanted(path) AS (SELECT value FROM json_each(?))
  SELECT t.thread_id, t.updated_at, t.payload_json
  FROM projection_projects p
  CROSS JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
  WHERE p.deleted_at IS NULL AND p.archived_at IS NULL AND p.workspace_root IN (SELECT path FROM wanted)
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND (${T3_WORKTREE}) IS NULL
  UNION ALL
  SELECT t.thread_id, t.updated_at, t.payload_json
  FROM orchestration_v2_projection_threads t
  JOIN projection_projects p ON p.project_id = t.project_id
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    AND (${T3_WORKTREE}) IS NOT NULL AND (${T3_WORKTREE}) IN (SELECT path FROM wanted)
    AND p.deleted_at IS NULL AND p.archived_at IS NULL`

export function scanT3(home, projects, visit, { search, dir = join(home, ".t3"), db: existingDb } = {}) {
  const db = existingDb ?? new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  const ownsDb = !existingDb
  let inTx = false
  try {
    db.exec("BEGIN")
    inTx = true
    const projectList = JSON.stringify([...projects])
    const threads = db.prepare(search ? T3_SEARCH_THREADS : `SELECT t.thread_id, t.updated_at, t.payload_json
      FROM projection_projects p
      CROSS JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
      WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
        AND p.workspace_root IN (SELECT value FROM json_each(?))`).all(projectList)
    const matched = search ? threads.filter(thread => {
      const { delegatedFrom, lineage, handoff } = JSON.parse(thread.payload_json)
      return !delegatedFrom && lineage?.relationshipToParent !== "subagent" && !lineage?.sideChat && !lineage?.workflowStep && handoff?.state !== "departed"
    }) : threads
    if (!matched.length) return
    const threadList = JSON.stringify(matched.map(thread => thread.thread_id))
    const userMessages = search ? "role = 'user' AND streaming = 0" : "role = 'user'"
    const itemRevisions = new Map()
    for (const row of db.prepare(`SELECT i.thread_id,
      json_group_array(json_array(i.turn_item_id, i.run_id, i.ordinal, i.status, i.updated_at) ORDER BY i.ordinal, i.turn_item_id) AS revision
      FROM orchestration_v2_projection_turn_items i
      WHERE type = 'dynamic_tool' AND thread_id IN (SELECT value FROM json_each(?))
      GROUP BY i.thread_id`).iterate(threadList)) {
      itemRevisions.set(row.thread_id, row.revision)
    }
    const messageRevisions = new Map()
    for (const row of db.prepare(`SELECT m.thread_id,
      json_group_array(json_array(m.message_id, m.run_id, m.updated_at) ORDER BY m.created_at, m.message_id) AS revision
      FROM orchestration_v2_projection_messages m
      WHERE ${userMessages} AND thread_id IN (SELECT value FROM json_each(?))
      GROUP BY m.thread_id`).iterate(threadList)) {
      messageRevisions.set(row.thread_id, row.revision)
    }
    // The + stops SQLite from picking thread_ordinal_idx to skip the sort, which reads every payload in the thread, over thread_type_idx.
    const items = db.prepare(`SELECT turn_item_id, run_id, status, updated_at, payload_json
      FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type = 'dynamic_tool' ORDER BY +ordinal, turn_item_id`)
    const messages = db.prepare(`SELECT message_id, run_id, created_at, payload_json
      FROM orchestration_v2_projection_messages WHERE thread_id = ? AND ${userMessages} ORDER BY created_at, message_id`)
    for (const thread of matched) {
      const id = thread.thread_id
      const revision = [thread.updated_at, thread.payload_json, itemRevisions.get(id) ?? null, messageRevisions.get(id) ?? null]
      if (search) visit(id, revision, record => readPrompts(id, items, messages, record))
      else visit(id, revision, record => readThread(thread, items, messages, record))
    }
  } finally {
    if (inTx) {
      try {
        db.exec("COMMIT")
      } catch {
        // Ignore rollback/commit cleanup errors.
      }
    }
    if (ownsDb) db.close()
  }
}

// Workflow reports group by executor. Search keeps all human messages, even
// when several were sent during one run or that run never used a tool.
function readPrompts(id, items, messages, record) {
  const byRun = new Map()
  for (const row of items.iterate(id)) {
    if (!row.run_id) continue
    const steps = byRun.get(row.run_id) ?? []
    if (steps.length >= SEARCH_TOOL_LIMIT) continue
    steps.push(...hostSteps(JSON.parse(row.payload_json), row.status).slice(0, SEARCH_TOOL_LIMIT - steps.length))
    byRun.set(row.run_id, steps)
  }
  for (const row of messages.iterate(id)) {
    const msg = JSON.parse(row.payload_json)
    if (msg.createdBy !== "user" || msg.notification || msg.delegatedCompletion) continue
    if (/^(?:Ultrathink:\s*)?\[User attached one or more files without additional text\./i.test(msg.text)) continue
    record({
      session: id, runId: row.run_id && JSON.stringify([id, row.run_id]), eventId: row.message_id,
      at: Date.parse(row.created_at), prompt: msg.text, steps: byRun.get(row.run_id) ?? [],
    })
  }
}
