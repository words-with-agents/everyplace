import { readdirSync, readFileSync, statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { MAX_BODY, regularFile, SKILL_NAME } from "../files.mjs"
import { claudeLine, codexLine, digest, label, proxyLine } from "./parse.mjs"
import { hasT3, readT3, t3Home } from "../t3-threads.mjs"
import { attribution } from "./attribution.mjs"
import { aggregateUsage } from "./model-library.mjs"
import { isLocked, readNew, scanStat } from "./read.mjs"
import { skippedText } from "./text.mjs"
import {
  clearDailyCacheOk, costAttribution, dailyCacheReady, dailyModelCostsQuery, dailySourceCostsQuery, dailySummaryFromQuery, dailySummaryQuery,
  dailyTokensCoverCostsQuery, dailyTokensFromQuery, dailyTokensQuery, DAY, EVENT_KEEP_MS, groupedModelCostsQuery, hasher,
  isDailyCacheOk, open, rebuildDailyCacheInTx, recentQuery, refreshDailyDays, setDailyCacheOk, skillSamplesQuery,
  summaryQuery, tokensQuery, utcDayRange, writer,
} from "./store.mjs"

const SOURCES = [
  { parse: claudeLine, root: (home) => join(home, ".claude", "projects"), match: /\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: codexLine, root: (home) => join(home, ".codex", "archived_sessions"), match: /^rollout-.*\.jsonl$/ },
  { parse: proxyLine, root: (_home, data) => join(data, "usage", "inbox"), match: /\.jsonl$/, depth: 0 },
]
const ROLLOUT_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const TRANSCRIPT_CURSOR_VERSION = 4
const SAFE_REDACTION = { builtins: ["bearer", "apiKeys", "privateKey", "urlPassword", "jwt", "email"] }
const SCAN_CACHE_LIMIT = 4
const MAINTAIN_EVERY_MS = 3_600_000
const DIR_SETTLE_MS = 2_000
const HOT_FILE_MS = 60 * 60_000
const FULL_SWEEP_MS = 5 * 60_000
const YIELD_MS = 8
const YIELD_CHECK_EVERY = 64
const YIELD_MAX_VISITED = 1024
const BATCH_LIMIT = 256

const FAST_WIN = 512
const CODEX_HEADER_CHARS = 4096
const CODEX_SKILL_SCAN_BYTES = 49_152
const AMBIGUOUS = Symbol("ambiguous")
const B_TYPE = Buffer.from('"type"')
const B_SESSION_ID = Buffer.from('"sessionId"')
const B_CWD = Buffer.from('"cwd"')
const B_TIMESTAMP = Buffer.from('"timestamp"')
const B_CALL_ID = Buffer.from('"call_id"')
const B_NAME = Buffer.from('"name"')
const K_CWD = { full: B_CWD, anchor: Buffer.from('cwd"'), offset: 1 }
const K_CALL_ID = { full: B_CALL_ID, anchor: Buffer.from('_id"'), offset: 5 }
const K_FORKED_FROM = { full: Buffer.from('"forkedFrom"'), anchor: Buffer.from('From"'), offset: 7 }
const K_ENTRYPOINT = { full: Buffer.from('"entrypoint"'), anchor: Buffer.from('ypoint"'), offset: 5 }
const K_IS_META = { full: Buffer.from('"isMeta"'), anchor: Buffer.from('Meta"'), offset: 3 }
const K_IS_ERROR = { full: Buffer.from('"is_error"'), anchor: Buffer.from('is_err'), offset: 1 }
const K_ROLE = { full: Buffer.from('"role"'), anchor: Buffer.from('role"'), offset: 1 }
const K_TEXT = { full: Buffer.from('"text"'), anchor: Buffer.from('xt"'), offset: 3 }
const K_TOOL_RESULT = { full: Buffer.from('"tool_result"'), anchor: Buffer.from('tool_res'), offset: 1 }
const K_TOOL_USE_RESULT = { full: Buffer.from('"toolUseResult"'), anchor: Buffer.from('UseResult"'), offset: 5 }
const B_SKILL_MD = Buffer.from("SKILL.md")
const B_ESC_U = Buffer.from("\\u")
const B_JSON_NL_OUTPUT = Buffer.from("\\nOutput:")
const B_QUOTE = Buffer.from('"')

const isJsonWs = b => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d

function findUnescapedQuote(buf, from = 0) {
  let pos = from
  for (let tries = 0; tries < 8; tries++) {
    const idx = buf.indexOf(B_QUOTE, pos)
    if (idx === -1) return -1
    if (idx === 0 || buf[idx - 1] !== 0x5c) return idx
    let bs = 0
    for (let j = idx - 1; j >= 0 && buf[j] === 0x5c; j--) bs++
    if ((bs & 1) === 0) return idx
    pos = idx + 1
  }
  return buf.length
}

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

// Decodes at most the first 4096 UTF-16 chars (or up to \nOutput: when in the first 512 B)
// of a non-JSON Codex tool output string, returning null on any escape/encoding ambiguity.
function decodeCodexOutputPrefix(line, quotePos) {
  const start = quotePos + 1
  if (start >= line.length) return null
  const first = line[start]
  if (first === 0x7b) return null
  if (first === 0x5c && start + 1 < line.length && line[start + 1] === 0x75) return null

  const quickEnd = Math.min(line.length, start + FAST_WIN)
  const nlOut = line.subarray(start, quickEnd).indexOf(B_JSON_NL_OUTPUT)
  if (nlOut !== -1) {
    const cut = start + nlOut
    let bs = 0
    for (let j = cut - 1; j >= start && line[j] === 0x5c; j--) bs++
    if ((bs & 1) === 0) {
      // Ensure no unescaped quote closed the string before \nOutput:.
      const closeIdx = findUnescapedQuote(line.subarray(start, cut))
      if (closeIdx === -1) {
        try {
          return JSON.parse(`"${line.toString("utf8", start, cut)}"`)
        } catch {
          return null
        }
      }
    }
  }

  let i = start
  let chars = 0
  const maxBytes = Math.min(line.length, start + 24_576)
  while (i < maxBytes && chars < CODEX_HEADER_CHARS) {
    const b = line[i]
    if (b === 0x22) break
    if (b < 0x20) return null
    if (b === 0x5c) {
      if (i + 1 >= maxBytes) return null
      const next = line[i + 1]
      if (next === 0x75) {
        if (i + 6 > maxBytes) return null
        i += 6
      } else {
        i += 2
      }
      chars++
      continue
    }
    if (b < 0x80) {
      i++
      chars++
    } else if ((b & 0xe0) === 0xc0) {
      if (i + 2 > maxBytes) return null
      i += 2
      chars++
    } else if ((b & 0xf0) === 0xe0) {
      if (i + 3 > maxBytes) return null
      i += 3
      chars++
    } else if ((b & 0xf8) === 0xf0) {
      if (i + 4 > maxBytes) return null
      i += 4
      chars += 2
    } else {
      return null
    }
  }
  if (i >= maxBytes && chars < CODEX_HEADER_CHARS) return null
  try {
    return JSON.parse(`"${line.toString("utf8", start, i)}"`)
  } catch {
    return null
  }
}

function scanClaudeUserMessage(head, pos, limit) {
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
      let toolUseId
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
          blockAfter = Math.max(blockAfter, bv.end)
          i = bv.end
        } else if (bk.value === "tool_use_id" || bk.value === "id") {
          if (head[i] !== 0x22) return AMBIGUOUS
          const bv = readPlainString(head, i, limit)
          if (bv === AMBIGUOUS) return AMBIGUOUS
          if (bv === null) break
          if (bk.value === "id" || toolUseId === undefined) toolUseId = bv.value
          blockAfter = Math.max(blockAfter, bv.end)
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
      return blockType ? { blockType, toolUseId, blockAfter } : null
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

function scanCodexUsagePayload(head, pos, limit) {
  let i = pos
  while (i < limit && isJsonWs(head[i])) i++
  if (i >= limit || head[i] !== 0x7b) return AMBIGUOUS
  i++
  const out = { payloadType: undefined, callId: undefined, name: undefined, outputQuotePos: -1 }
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
    if (k.value === "type" || k.value === "call_id" || k.value === "name") {
      if (head[i] !== 0x22) return AMBIGUOUS
      const v = readPlainString(head, i, limit)
      if (v === AMBIGUOUS) return AMBIGUOUS
      if (v === null) break
      if (k.value === "type") out.payloadType = v.value
      else if (k.value === "call_id") out.callId = v.value
      else out.name = v.value
      i = v.end
    } else if (k.value === "role") {
      return AMBIGUOUS
    } else if (k.value === "output") {
      if (head[i] !== 0x22) return AMBIGUOUS
      out.outputQuotePos = i
      const next = skipJsonString(head, i, limit)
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
  return out.payloadType ? out : null
}

function scanUsageHead(head, codex) {
  const limit = head.length
  let i = 1
  const out = {
    type: undefined,
    sessionId: undefined,
    cwd: undefined,
    timestamp: undefined,
    blockType: undefined,
    toolUseId: undefined,
    blockAfter: 0,
    payloadType: undefined,
    callId: undefined,
    name: undefined,
    outputQuotePos: -1,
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
    } else if (!codex && key === "message") {
      const msg = scanClaudeUserMessage(head, i, limit)
      if (msg === AMBIGUOUS) return null
      if (msg) {
        out.blockType = msg.blockType
        out.toolUseId = msg.toolUseId
        out.blockAfter = msg.blockAfter
      }
      const next = skipJsonValue(head, i, limit)
      if (next === -1) break
      i = next
    } else if (codex && key === "payload") {
      const p = scanCodexUsagePayload(head, i, limit)
      if (p === AMBIGUOUS) return null
      if (p) {
        out.payloadType = p.payloadType
        out.callId = p.callId
        out.name = p.name
        out.outputQuotePos = p.outputQuotePos
      }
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

// Builds a minimal synthetic record for large (>512 B) Claude progress, single-tool_result user,
// and Codex reasoning / non-JSON tool-output / non-skill tool-call lines without JSON.parse.
// Returns null whenever any field is ambiguous, escaped, or unexpected.
function tryExtractUsageRecord(line, codex, ctx) {
  const len = line.length
  if (len <= FAST_WIN || line[0] !== 0x7b || line[len - 1] !== 0x7d) return null
  const head = line.subarray(0, FAST_WIN)
  const tail = line.subarray(len - FAST_WIN)
  const info = scanUsageHead(head, codex)
  if (!info) return null

  let type = info.type
  if (type === undefined) {
    type = extractTailString(tail, B_TYPE, -1)
    if (type === AMBIGUOUS || type === undefined) return null
  }
  let timestamp = info.timestamp
  if (timestamp === undefined) {
    timestamp = extractTailString(tail, B_TIMESTAMP, -1)
    if (timestamp === AMBIGUOUS || timestamp === undefined) return null
  }

  if (!codex) {
    if (type !== "progress" && type !== "user") return null
    if (type === "user" && (info.blockType !== "tool_result" || !info.toolUseId)) return null
    let sessionId = info.sessionId
    if (sessionId === undefined) {
      sessionId = extractTailString(tail, B_SESSION_ID, -1)
      if (sessionId === AMBIGUOUS || sessionId === undefined) return null
    }
    let cwd = info.cwd
    if (ctx.project === undefined && cwd === undefined) {
      cwd = extractTailString(tail, B_CWD, -1)
      if (cwd === AMBIGUOUS) return null
      if (cwd === undefined && hasKey(line, K_CWD)) return null
    }
    if (hasKey(line, K_FORKED_FROM) || hasKey(line, K_ENTRYPOINT)) return null
    if (type === "progress") {
      return { type: "progress", sessionId, timestamp, cwd }
    }
    if (hasKey(line, K_IS_META)) return null
    const turIdx = findTopProperty(line, K_TOOL_USE_RESULT, info.blockAfter)
    const beforeTur = turIdx === -1 ? line : line.subarray(0, turIdx)
    if (hasKey(beforeTur, K_IS_ERROR, info.blockAfter)) return null
    if (hasKey(beforeTur, K_TEXT, info.blockAfter)) return null
    if (hasKey(beforeTur, K_TOOL_RESULT, info.blockAfter)) return null
    return {
      type: "user",
      sessionId,
      timestamp,
      cwd,
      message: { content: [{ type: "tool_result", tool_use_id: info.toolUseId, is_error: false }] },
    }
  }

  if (type !== "response_item") return null
  const pType = info.payloadType
  if (pType !== "reasoning" && pType !== "function_call_output" && pType !== "custom_tool_call_output"
    && pType !== "function_call" && pType !== "custom_tool_call") return null
  if (hasKey(line, K_FORKED_FROM) || hasKey(line, K_ROLE)) return null

  if (pType === "reasoning") {
    if (hasKey(line, K_CALL_ID)) return null
    return { type: "response_item", timestamp, payload: { type: "reasoning" } }
  }

  let callId = info.callId
  if (callId === undefined) {
    callId = extractTailString(tail, B_CALL_ID, -2)
    if (callId === AMBIGUOUS || callId === undefined) return null
  }

  if (pType === "function_call_output" || pType === "custom_tool_call_output") {
    if (info.outputQuotePos === -1) return null
    const outputPrefix = decodeCodexOutputPrefix(line, info.outputQuotePos)
    if (outputPrefix === null) return null
    return { type: "response_item", timestamp, payload: { type: pType, call_id: callId, output: outputPrefix } }
  }

  let name = info.name
  if (name === undefined) {
    name = extractTailString(tail, B_NAME, -2)
    if (name === AMBIGUOUS || name === undefined) return null
  }
  const skillWindow = line.subarray(0, Math.min(len, CODEX_SKILL_SCAN_BYTES))
  if (skillWindow.indexOf(B_SKILL_MD) !== -1 || skillWindow.indexOf(B_ESC_U) !== -1) return null
  return { type: "response_item", timestamp, payload: { type: pType, call_id: callId, name, arguments: "" } }
}

const sqlMax = (a, b) => (a == null || b == null ? null : Math.max(a, b))
const minDefined = (a, b) => (a == null ? (b ?? null) : b == null ? a : Math.min(a, b))
const maxDefined = (a, b) => (a == null ? (b ?? null) : b == null ? a : Math.max(a, b))

function hasMeasuredConflict(prev, next) {
  return Boolean(
    prev.measured && !next.measured && (
      (prev.kind == null && next.kind != null)
      || (prev.name == null && next.name != null)
      || (prev.server == null && next.server != null)
      || (prev.durationMs == null && next.durationMs != null)
    ),
  )
}

function mergeRecord(prev, next) {
  const measured = Boolean(next.measured)
  const prevTokens = prev.tokens
  const nextTokens = next.tokens
  const tokens = prevTokens && nextTokens
    ? {
        input: sqlMax(prevTokens.input, nextTokens.input),
        cacheRead: sqlMax(prevTokens.cacheRead, nextTokens.cacheRead),
        cacheWrite: sqlMax(prevTokens.cacheWrite, nextTokens.cacheWrite),
        output: sqlMax(prevTokens.output, nextTokens.output),
      }
    : undefined
  const kind = measured ? (next.kind ?? prev.kind ?? null) : (prev.kind ?? next.kind ?? null)
  const name = measured ? (next.name ?? prev.name ?? null) : (prev.name ?? next.name ?? null)
  const server = measured ? (next.server ?? prev.server ?? null) : (prev.server ?? next.server ?? null)
  const durationMs = measured ? (next.durationMs ?? prev.durationMs ?? null) : (prev.durationMs ?? next.durationMs ?? null)
  const merged = {
    source: prev.source,
    rawKey: prev.rawKey,
    session: prev.session ?? next.session ?? null,
    invocationKey: prev.invocationKey ?? next.invocationKey ?? null,
    kind,
    name,
    server,
    ts: minDefined(prev.ts, next.ts),
    endTs: maxDefined(prev.endTs, next.endTs),
    durationMs,
    error: Boolean(prev.error || next.error),
    measured: Boolean(prev.measured || next.measured),
  }
  if (tokens !== undefined) merged.tokens = tokens
  if (kind === "model") {
    const prevRun = prev.run ?? null
    const nextRun = next.run ?? null
    merged.actor = prev.actor === "human" && next.actor === "automation" && prevRun === nextRun
      ? next.actor
      : (prev.actor ?? next.actor ?? null)
    merged.run = prevRun ?? nextRun
    merged.costUsd = maxDefined(prev.costUsd, next.costUsd)
  }
  if (prev.project || prev.status || next.project || next.status) {
    const prevHas = Boolean(prev.project || prev.status)
    const nextHas = Boolean(next.project || next.status)
    if (prevHas && nextHas) {
      merged.project = prev.project ?? next.project ?? null
      const prevAt = prev.stateAt ?? 0
      const nextAt = next.stateAt
      merged.status = nextAt != null && nextAt >= prevAt ? (next.status ?? null) : (prev.status ?? null)
      merged.stateAt = Math.max(prevAt, nextAt ?? 0)
    } else if (nextHas) {
      merged.project = next.project ?? null
      merged.status = next.status ?? null
      merged.stateAt = next.stateAt ?? null
    } else {
      merged.project = prev.project ?? null
      merged.status = prev.status ?? null
      merged.stateAt = prev.stateAt ?? null
    }
  }
  return merged
}

const scanCache = new Map()
const openPoolHandles = new Set()

process.on("beforeExit", () => {
  closeUsagePool()
})

export function closeUsagePool() {
  for (const close of openPoolHandles) close()
}

function closePool(pool) {
  if (!pool) return
  if (pool.timer) {
    clearTimeout(pool.timer)
    pool.timer = null
  }
  openPoolHandles.delete(pool.close)
  if (!pool.closed) {
    pool.closed = true
    try {
      pool.db.close()
    } catch {
      // Already closed.
    }
  }
}

function deleteScanCache(key) {
  const entry = scanCache.get(key)
  if (!entry) return
  closePool(entry.pool)
  entry.pool = null
  scanCache.delete(key)
}

function getScanCache(key) {
  const entry = scanCache.get(key)
  if (!entry) return undefined
  scanCache.delete(key)
  scanCache.set(key, entry)
  return entry
}

function makeScanCacheRoom() {
  if (scanCache.size < SCAN_CACHE_LIMIT) return true
  for (const [key, entry] of scanCache) {
    if (entry.busy) continue
    deleteScanCache(key)
    return true
  }
  return false
}

function prepareHandle(db) {
  const stmts = {
    dataVersion: db.prepare("PRAGMA data_version"),
    schemaVersion: db.prepare("PRAGMA schema_version"),
    userVersion: db.prepare("PRAGMA user_version"),
    salt: db.prepare("SELECT value FROM meta WHERE key = 'salt'"),
    // A real call replayed from another file has an attribution row, even when its actor is unknown.
    removeCopy: db.prepare(`DELETE FROM events WHERE id = ? AND kind = 'model'
      AND NOT EXISTS (SELECT 1 FROM model_attribution WHERE id = events.id) RETURNING ts`),
    getCursor: db.prepare("SELECT cursor FROM files WHERE id = ?"),
    putCursor: db.prepare("INSERT OR REPLACE INTO files (id, cursor, mtime) VALUES (?, ?, ?)"),
    getSession: db.prepare("SELECT e.end_ts, s.project FROM events e LEFT JOIN session_state s ON s.id = e.id WHERE e.id = ?"),
    readMoved: null,
    clearMoved: null,
  }
  const hash = hasher(db)
  const salt = stmts.salt.get()?.value ?? ""
  return {
    db,
    salt,
    hash,
    write: writer(db),
    stmts,
    movedTrackingReady: false,
    schemaVersion: stmts.schemaVersion.get().schema_version,
    lastDataVersion: stmts.dataVersion.get().data_version,
  }
}

function createPool(data, file, cacheKey) {
  const db = open(data)
  try {
    const st = statSync(file, { bigint: true })
    const handle = prepareHandle(db)
    const pool = {
      ...handle,
      file,
      dev: st.dev,
      ino: st.ino,
      lastMaintainAt: Date.now(),
      timer: null,
      closed: false,
      close() {
        const entry = scanCache.get(cacheKey)
        if (entry?.pool === pool) {
          if (entry.busy) return
          scanCache.delete(cacheKey)
        }
        closePool(pool)
      },
    }
    openPoolHandles.add(pool.close)
    return pool
  } catch (error) {
    try { db.close() } catch {}
    throw error
  }
}

function schedulePoolClose(pool) {
  if (!pool || pool.closed) return
  if (pool.timer) clearTimeout(pool.timer)
  // Keep data_version comparable across watch ticks until a full sweep is due.
  pool.timer = setTimeout(pool.close, FULL_SWEEP_MS)
  pool.timer.unref()
}

async function loadCursorStamps(db, maybeYield) {
  const stamps = new Map()
  for (const row of db.prepare("SELECT id, cursor FROM files").iterate()) {
    const cursor = JSON.parse(row.cursor)
    stamps.set(row.id, {
      ino: cursor.ino,
      size: cursor.size,
      mtime: cursor.mtime,
      parserVersion: cursor.parserVersion,
    })
    if (maybeYield()) await maybeYield.now()
  }
  return stamps
}

function dropDir(dirMap, dir) {
  const entry = dirMap.get(dir)
  if (!entry) return
  dirMap.delete(dir)
  for (const sub of entry.dirs) dropDir(dirMap, sub)
}

function stampValid(stamp, transcript) {
  return Boolean(stamp && (!transcript || stamp.parserVersion === TRANSCRIPT_CURSOR_VERSION))
}

function stampMatches(stamp, stat, transcript) {
  return stampValid(stamp, transcript)
    && stamp.ino === String(stat.ino)
    && stamp.size === stat.size
    && stamp.mtime === stat.mtimeMs
}

let evlogLog
let currentDrain
async function getLogger() {
  if (!evlogLog) {
    const { initLogger, log } = await import("evlog")
    initLogger({
      env: { service: "everyplace-usage", environment: "local" },
      silent: true,
      pretty: false,
      redact: SAFE_REDACTION,
      drain: (ctx) => currentDrain?.(ctx),
    })
    evlogLog = log
  }
  return evlogLog
}

async function collectWith({ home, data, now = Date.now() }, onDb) {
  const file = join(data, "usage", "usage.db")
  const cacheKey = `${home}\0${data}`
  let cached = getScanCache(cacheKey)
  const ownsCache = cached ? !cached.busy : makeScanCacheRoom()
  let handle
  let pool = null
  let useCache = false
  let cacheEntry = null

  if (!ownsCache) {
    const db = open(data)
    try {
      handle = prepareHandle(db)
    } catch (error) {
      try { db.close() } catch {}
      throw error
    }
  } else {
    const existingPool = cached?.pool
    if (existingPool && !existingPool.closed) {
      if (existingPool.timer) {
        clearTimeout(existingPool.timer)
        existingPool.timer = null
      }
      const st = statSync(file, { bigint: true, throwIfNoEntry: false })
      const sameFile = Boolean(st && st.dev === existingPool.dev && st.ino === existingPool.ino)
      const maintenanceFresh = Date.now() - existingPool.lastMaintainAt < MAINTAIN_EVERY_MS
      if (sameFile && maintenanceFresh) {
        const currentDataVersion = existingPool.stmts.dataVersion.get().data_version
        if (currentDataVersion === existingPool.lastDataVersion) {
          pool = existingPool
          useCache = Boolean(cached.sources)
        } else {
          const schemaVersion = existingPool.stmts.schemaVersion.get().schema_version
          const userVersion = existingPool.stmts.userVersion.get().user_version
          const salt = existingPool.stmts.salt.get()?.value ?? ""
          const cacheOk = dailyCacheReady(existingPool.db)
          if (schemaVersion !== existingPool.schemaVersion || userVersion < 4 || !cacheOk || !salt) {
            deleteScanCache(cacheKey)
            cached = undefined
            pool = createPool(data, file, cacheKey)
          } else {
            if (salt !== existingPool.salt) {
              existingPool.salt = salt
              existingPool.hash = hasher(existingPool.db)
            }
            pool = existingPool
          }
        }
      } else {
        deleteScanCache(cacheKey)
        cached = undefined
        pool = createPool(data, file, cacheKey)
      }
    } else {
      if (cached) deleteScanCache(cacheKey)
      cached = undefined
      pool = createPool(data, file, cacheKey)
    }
    handle = pool
    cacheEntry = {
      busy: true,
      pool,
      sources: useCache ? cached.sources : null,
      fullScanWallAt: useCache ? cached.fullScanWallAt : 0,
      fullScanNow: useCache ? cached.fullScanNow : 0,
    }
    scanCache.set(cacheKey, cacheEntry)
  }

  const { db, hash, write, stmts } = handle
  const stats = { files: 0, lines: 0, records: 0, skipped: [] }
  const onLocked = error => stats.skipped.push(error.code)
  const batchMap = new Map()
  const allDirtyDayNums = new Set()
  const getDataVersion = stmts.dataVersion
  let logger
  let inTransaction = false
  let dailyCachePending = false
  let dailyCacheValid = false
  let lastCommitDataVersion = null

  const begin = () => {
    if (inTransaction) return
    if (!handle.movedTrackingReady) {
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _daily_moved (day_num INTEGER);
        CREATE TEMP TRIGGER IF NOT EXISTS _events_day_moved AFTER UPDATE ON events
        WHEN coalesce(old.ts, old.end_ts) >= 0
          AND coalesce(old.ts, old.end_ts) / 86400000 != coalesce(new.ts, new.end_ts) / 86400000
        BEGIN
          INSERT INTO _daily_moved VALUES (coalesce(old.ts, old.end_ts) / 86400000);
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS _session_project_changed AFTER UPDATE OF project ON session_state
        -- The collector tracks NULL-to-project changes by session day range.
        WHEN old.project IS NOT NULL AND old.project IS NOT new.project
        BEGIN
          INSERT INTO _daily_moved VALUES (-1);
        END;
      `)
      stmts.readMoved = db.prepare("SELECT DISTINCT day_num FROM _daily_moved")
      stmts.clearMoved = db.prepare("DELETE FROM _daily_moved")
      handle.movedTrackingReady = true
    }
    db.exec("BEGIN IMMEDIATE")
    inTransaction = true
    if (!dailyCachePending) {
      dailyCacheValid = isDailyCacheOk(db)
      if (dailyCacheValid) clearDailyCacheOk(db)
      dailyCachePending = true
    } else if (getDataVersion.get().data_version !== lastCommitDataVersion) {
      dailyCacheValid = false
      if (isDailyCacheOk(db)) clearDailyCacheOk(db)
    }
  }

  const commit = (final = false) => {
    if (!final) {
      if (!inTransaction) return
      if (dailyCacheValid) {
        for (const row of stmts.readMoved.all()) {
          if (row.day_num < 0) {
            dailyCacheValid = false
            allDirtyDayNums.clear()
            break
          }
          allDirtyDayNums.add(row.day_num)
        }
      } else {
        allDirtyDayNums.clear()
      }
      stmts.clearMoved.run()
      lastCommitDataVersion = getDataVersion.get().data_version
      db.exec("COMMIT")
      inTransaction = false
      return
    }
    if (!inTransaction && !dailyCachePending) return
    if (!inTransaction) {
      db.exec("BEGIN IMMEDIATE")
      inTransaction = true
      if (dailyCacheValid && getDataVersion.get().data_version !== lastCommitDataVersion) dailyCacheValid = false
    }
    if (dailyCacheValid) {
      for (const row of stmts.readMoved.all()) {
        if (row.day_num < 0) {
          dailyCacheValid = false
          break
        }
        allDirtyDayNums.add(row.day_num)
      }
    }
    stmts.clearMoved.run()
    if (dailyCacheValid) {
      if (allDirtyDayNums.size) {
        refreshDailyDays(db, allDirtyDayNums)
        allDirtyDayNums.clear()
      }
      setDailyCacheOk(db)
    } else {
      allDirtyDayNums.clear()
      rebuildDailyCacheInTx(db)
    }
    db.exec("COMMIT")
    inTransaction = false
    dailyCachePending = false
  }

  function flush() {
    if (!batchMap.size) return
    const records = []
    for (const entry of batchMap.values()) {
      const { rawKey, invocationKey, ...rest } = entry
      if (rest.kind === "session") {
        records.push({ ...rest, id: rest.session })
      } else {
        records.push({
          ...rest,
          id: hash(rest.source, rest.session, "call", rawKey),
          invocationId: invocationKey ? hash(rest.source, rest.session, "call", invocationKey) : null,
        })
      }
    }
    let sanitized
    currentDrain = ({ event }) => { sanitized = event.usage }
    try {
      logger.info({ usage: records })
    } finally {
      currentDrain = undefined
    }
    // evlog catches drain errors. Write outside the drain so a failure rolls the cursor back too.
    if (sanitized?.length !== records.length) throw new Error("Usage batch was not delivered.")
    begin()
    for (const record of sanitized) {
      const mayAttribute = dailyCacheValid && record.kind === "session" && record.project
      const stored = mayAttribute ? stmts.getSession.get(record.id) : undefined
      const at = write({
        ...record,
        name: record.name == null ? record.name : label(record.name),
        server: record.server ? label(record.server) : record.server,
      })
      if (at != null && at >= 0) {
        const startDay = Math.floor(at / DAY)
        allDirtyDayNums.add(startDay)
        // Only a session's first project sticks, and it moves the costs of every day already stored.
        // `at` is the earliest start, but the stored session can end after this record.
        if (mayAttribute && !stored?.project) {
          const endDay = Math.floor(Math.max(record.endTs ?? at, stored?.end_ts ?? at) / DAY)
          if (endDay - startDay <= 14) {
            for (let d = startDay + 1; d <= endDay; d++) allDirtyDayNums.add(d)
          } else {
            dailyCacheValid = false
          }
        }
      }
    }
    stats.records += sanitized.length
    batchMap.clear()
  }

  function queueBatch(batchKey, entry) {
    const existing = batchMap.get(batchKey)
    if (existing) {
      if (hasMeasuredConflict(existing, entry)) {
        flush()
        batchMap.set(batchKey, entry)
      } else {
        batchMap.set(batchKey, mergeRecord(existing, entry))
      }
      return
    }
    batchMap.set(batchKey, entry)
    if (batchMap.size >= BATCH_LIMIT) flush()
  }

  const projectCache = new Map()
  const sessionIds = new Map()
  const sessionHash = (source, session) => {
    const key = `${source}\0${session}`
    let sid = sessionIds.get(key)
    if (sid === undefined) {
      sid = hash(source, "session", session)
      sessionIds.set(key, sid)
    }
    return sid
  }

  const sessions = new Map()
  function emit({ key, invocationKey, session, ...record }) {
    const at = record.ts ?? record.endTs
    if (at < now - EVENT_KEEP_MS || at > now + 300_000) return
    if (record.kind === "session") {
      const sid = sessionHash(record.source, session)
      if (record.status) record.stateAt = at
      const current = sessions.get(sid)
      if (current) {
        current.project ??= record.project
        if (record.status && at >= (current.stateAt ?? 0)) {
          current.status = record.status
          current.stateAt = at
        }
        current.ts = Math.min(current.ts, record.ts)
        current.endTs = Math.max(current.endTs, record.endTs)
        return
      }
      sessions.set(sid, record)
      return
    }
    const sid = session ? sessionHash(record.source, session) : null
    queueBatch(`${record.source}\0${sid ?? ""}\0${key}`, {
      ...record,
      rawKey: key,
      invocationKey: invocationKey ?? null,
      session: sid,
    })
  }

  let fullSweep = true
  let activeSources
  let scanWallStart = 0
  let startDataVersion = 0
  let endDataVersion = 0
  let result
  try {
    startDataVersion = getDataVersion.get().data_version
    endDataVersion = startDataVersion
    scanWallStart = Date.now()
    const hotCutoff = scanWallStart - HOT_FILE_MS
    fullSweep = !useCache
      || Math.abs(scanWallStart - cacheEntry.fullScanWallAt) >= FULL_SWEEP_MS
      || Math.abs(now - cacheEntry.fullScanNow) >= FULL_SWEEP_MS
    activeSources = useCache ? cacheEntry.sources : SOURCES.map(() => new Map())

    let sliceStart = performance.now()
    let visited = 0
    const yieldNow = async () => {
      flush()
      commit(false)
      await new Promise(resolve => setImmediate(resolve))
      sliceStart = performance.now()
    }
    const shouldYield = () => {
      visited++
      return visited % YIELD_MAX_VISITED === 0
        || (visited % YIELD_CHECK_EVERY === 0 && performance.now() - sliceStart >= YIELD_MS)
    }
    shouldYield.now = yieldNow

    let dbStamps = fullSweep ? await loadCursorStamps(db, shouldYield) : null

    const { removeCopy, getCursor, putCursor } = stmts
    function discardCopy({ source, session, key, kind }) {
      if (kind === "model") {
        begin()
        const removed = removeCopy.get(hash(source, sessionHash(source, session), "call", key))
        if (removed?.ts != null && removed.ts >= 0) allDirtyDayNums.add(Math.floor(removed.ts / DAY))
      }
    }
    let sharedBuf

    for (let sourceIndex = 0; sourceIndex < SOURCES.length; sourceIndex++) {
      const source = SOURCES[sourceIndex]
      const dirMap = activeSources[sourceIndex]
      const codex = source.parse === codexLine
      const transcript = source.parse !== proxyLine
      const maxDepth = source.depth ?? 8

      const checkFileSync = (path, cachedStamp) => {
        const stat = scanStat(path, onLocked)
        if (!stat) return { done: true, stamp: null }
        if (!dbStamps && stampMatches(cachedStamp, stat, transcript)) return { done: true, stamp: cachedStamp }
        const id = hash("file", path)
        if (dbStamps) {
          const preloaded = dbStamps.get(id)
          if (stampMatches(preloaded, stat, transcript)) return { done: true, stamp: preloaded }
        }
        const row = getCursor.get(id)
        const cursor = row && JSON.parse(row.cursor)
        const resume = !transcript || cursor?.parserVersion === TRANSCRIPT_CURSOR_VERSION ? cursor : undefined
        if (resume && resume.ino === String(stat.ino) && resume.size === stat.size && resume.mtime === stat.mtimeMs) {
          return {
            done: true,
            stamp: { ino: resume.ino, size: resume.size, mtime: resume.mtime, parserVersion: resume.parserVersion },
          }
        }
        return { done: false, stat, id, resume }
      }

      const processFile = async (path, stat, id, resume) => {
        logger ??= await getLogger()
        const rollout = codex && ROLLOUT_ID.exec(path)?.[1]
        const attribute = transcript && attribution({ home, path, codex, hash })
        // Reconstruct the old parser's keys for skipped rows without changing the live session.
        const legacy = transcript && !resume && { session: rollout ? digest(rollout) : undefined }
        sharedBuf ??= Buffer.allocUnsafe(1 << 20)
        const readLines = () => readNew(path, stat, resume, (buf, start, end, ctx) => {
          stats.lines++
          if (!ctx.session && rollout) ctx.session = digest(rollout)
          let o = null
          if (transcript) {
            let s = start
            let e = end
            while (s < e && isJsonWs(buf[s])) s++
            while (e > s && isJsonWs(buf[e - 1])) e--
            if (s === e) return
            if (e - s > FAST_WIN && buf[s] === 0x7b && buf[e - 1] === 0x7d) {
              o = tryExtractUsageRecord(buf.subarray(s, e), codex, ctx)
            }
            if (!o) {
              try {
                o = JSON.parse(buf.toString("utf8", s, e))
              } catch {
                return
              }
            }
          } else {
            try {
              o = JSON.parse(buf.toString("utf8", start, end))
            } catch {
              return
            }
          }
          if (!o || typeof o !== "object") return
          const copied = attribute && !attribute(o, ctx)
          if (legacy && (copied || (codex && (o.type === "session_meta" || o.type === "turn_context"))))
            source.parse(o, legacy, discardCopy, projectCache)
          if (!copied) source.parse(o, ctx, emit, projectCache)
        }, { skipMissing: true, buffer: sharedBuf, raw: true })
        let next
        try {
          next = readLines()
        } catch (error) {
          if (!isLocked(error)) throw error
          stats.skipped.push(error.code)
        }
        if (!next) return null
        for (const [sid, record] of sessions) {
          queueBatch(`session\0${sid}`, { ...record, rawKey: null, invocationKey: null, session: sid })
        }
        sessions.clear()
        if (transcript) next.parserVersion = TRANSCRIPT_CURSOR_VERSION
        begin()
        putCursor.run(id, JSON.stringify(next), stat.mtimeMs)
        stats.files++
        if (stats.files % 100 === 0) await yieldNow()
        return {
          ino: next.ino,
          size: next.size,
          mtime: next.mtime,
          parserVersion: next.parserVersion,
        }
      }

      const stack = [{ dir: source.root(home, data), depth: maxDepth }]
      while (stack.length) {
        if (shouldYield()) await yieldNow()
        const { dir, depth } = stack.pop()
        const dirStat = scanStat(dir, onLocked)
        if (!dirStat || !dirStat.isDirectory()) {
          dropDir(dirMap, dir)
          continue
        }
        const prev = dirMap.get(dir)
        const dirUnchanged = Boolean(
          prev
          && prev.settled
          && prev.ino === dirStat.ino
          && prev.mtimeMs === dirStat.mtimeMs
          && prev.ctimeMs === dirStat.ctimeMs,
        )
        let entry = prev
        if (dirUnchanged) {
          if (fullSweep || !transcript || !prev.allValid || prev.maxFileMtime >= hotCutoff) {
            let maxFileMtime = -1
            let allValid = true
            for (const [filePath, prevStamp] of prev.files) {
              if (shouldYield()) await yieldNow()
              if (!fullSweep && transcript && stampValid(prevStamp, transcript) && prevStamp.mtime < hotCutoff) {
                if (prevStamp.mtime > maxFileMtime) maxFileMtime = prevStamp.mtime
                continue
              }
              const checked = checkFileSync(filePath, prevStamp)
              const nextStamp = checked.done
                ? checked.stamp
                : await processFile(filePath, checked.stat, checked.id, checked.resume)
              if (!nextStamp) {
                prev.files.delete(filePath)
                prev.settled = false
              } else {
                if (nextStamp !== prevStamp) prev.files.set(filePath, nextStamp)
                if (nextStamp.mtime > maxFileMtime) maxFileMtime = nextStamp.mtime
                if (!stampValid(nextStamp, transcript)) allValid = false
              }
            }
            prev.maxFileMtime = maxFileMtime
            prev.allValid = allValid
          }
        } else {
          let entries
          try {
            entries = readdirSync(dir, { withFileTypes: true })
          } catch (error) {
            if (isLocked(error)) stats.skipped.push(error.code)
            dropDir(dirMap, dir)
            continue
          }
          const nextDirs = []
          const nextFiles = new Map()
          for (const item of entries) {
            const full = join(dir, item.name)
            if (item.isDirectory() && depth > 0) nextDirs.push(full)
            else if (item.isFile() && source.match.test(item.name)) nextFiles.set(full, prev?.files.get(full) ?? null)
          }
          if (prev) {
            const kept = new Set(nextDirs)
            for (const oldSub of prev.dirs) if (!kept.has(oldSub)) dropDir(dirMap, oldSub)
          }
          let maxFileMtime = -1
          let allValid = true
          let vanished = false
          for (const [filePath, prevStamp] of nextFiles) {
            if (shouldYield()) await yieldNow()
            const checked = checkFileSync(filePath, prevStamp)
            const nextStamp = checked.done
              ? checked.stamp
              : await processFile(filePath, checked.stat, checked.id, checked.resume)
            if (!nextStamp) {
              nextFiles.delete(filePath)
              vanished = true
            } else {
              if (nextStamp !== prevStamp) nextFiles.set(filePath, nextStamp)
              if (nextStamp.mtime > maxFileMtime) maxFileMtime = nextStamp.mtime
              if (!stampValid(nextStamp, transcript)) allValid = false
            }
          }
          entry = {
            ino: dirStat.ino,
            mtimeMs: dirStat.mtimeMs,
            ctimeMs: dirStat.ctimeMs,
            settled: !vanished && dirStat.mtimeMs < scanWallStart - DIR_SETTLE_MS,
            dirs: nextDirs,
            files: nextFiles,
            maxFileMtime,
            allValid,
          }
          dirMap.set(dir, entry)
        }
        for (let i = entry.dirs.length - 1; i >= 0; i--) {
          stack.push({ dir: entry.dirs[i], depth: depth - 1 })
        }
      }
    }

    dbStamps = null
    flush()
    commit(true)
    result = onDb ? onDb(db, stats.skipped) : stats
    endDataVersion = getDataVersion.get().data_version
  } catch (error) {
    if (inTransaction) {
      try { db.exec("ROLLBACK") } catch {}
      inTransaction = false
    }
    if (ownsCache) deleteScanCache(cacheKey)
    throw error
  } finally {
    if (!ownsCache) db.close()
  }

  if (ownsCache) {
    const postSt = statSync(file, { bigint: true, throwIfNoEntry: false })
    const sameFile = Boolean(postSt && postSt.dev === pool.dev && postSt.ino === pool.ino)
    if (!sameFile) {
      deleteScanCache(cacheKey)
    } else if (endDataVersion !== startDataVersion) {
      pool.lastDataVersion = null
      cacheEntry.sources = null
      cacheEntry.busy = false
      schedulePoolClose(pool)
    } else {
      pool.lastDataVersion = endDataVersion
      cacheEntry.sources = activeSources
      if (fullSweep) {
        cacheEntry.fullScanWallAt = scanWallStart
        cacheEntry.fullScanNow = now
      }
      cacheEntry.busy = false
      schedulePoolClose(pool)
    }
  }
  return result
}

const skippedReport = skipped => skipped.length > 0 && { count: skipped.length, reasons: [...new Set(skipped)] }

let warned
/** For the callers whose result has no room for it. A watcher collects for days, so only a change is repeated. */
function warnSkipped(skipped) {
  const report = skippedReport(skipped)
  const line = report && skippedText(report)
  if (line && line !== warned) console.error(line)
  warned = line
}

export async function collect(where) {
  const { skipped, ...stats } = await collectWith(where)
  warnSkipped(skipped)
  return stats
}

const read = (data, fn, empty = []) => {
  const db = open(data, { create: false })
  if (!db) return empty
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

const querySummary = (db, { now = Date.now(), start = 0, end = Math.floor(now / DAY) * DAY + DAY, limit = -1, offset = 0 } = {}) => {
  const range = utcDayRange(start, end)
  if (range && dailyCacheReady(db)) {
    const sql = range.endDay === null ? dailySummaryFromQuery : dailySummaryQuery
    const params = range.endDay === null ? [range.startDay, limit, offset] : [range.startDay, range.endDay, limit, offset]
    return db.prepare(sql).all(...params).map((r) => ({ ...r }))
  }
  return db.prepare(summaryQuery).all(start, end, limit, offset).map((r) => ({ ...r }))
}

const queryTokens = (db, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY } = {}) => {
  const range = utcDayRange(start, end)
  if (range && dailyCacheReady(db)) {
    const sql = range.endDay === null ? dailyTokensFromQuery : dailyTokensQuery
    const params = range.endDay === null ? [range.startDay] : [range.startDay, range.endDay]
    return db.prepare(sql).all(...params).map((r) => ({ ...r }))
  }
  return db.prepare(tokensQuery).all(start, end).map((r) => ({ ...r }))
}

const queryRecent = (db, limit = 50, { start = 0, end = Math.floor(Date.now() / DAY) * DAY + DAY, offset = 0 } = {}) =>
  db.prepare(recentQuery).all(start, end, Math.max(1, Math.min(1000, Math.floor(limit) || 50)), offset).map((r) => ({
    at: new Date(r.at).toISOString(), source: r.source, kind: r.kind, name: r.name, server: r.server ?? "",
    session: r.session, durationMs: r.dur ?? null, error: r.error === 1,
  }))

export function summary(data, opts) {
  return read(data, (db) => querySummary(db, opts))
}

export function activitySessions(data, now = Date.now()) {
  return read(data, db => db.prepare(`
    SELECT id, source AS agent, ts AS startedAt, end_ts AS updatedAt, project,
      CASE WHEN status = 'running' AND state_at <= ? THEN 'idle' ELSE coalesce(status, 'idle') END AS status
    FROM events LEFT JOIN session_state USING (id)
    WHERE kind = 'session' AND end_ts BETWEEN ? AND ? ORDER BY end_ts DESC
  `).all(now - 120_000, now - 30 * DAY, now))
}

export function sharedSummary(data, now = Date.now(), days = 30) {
  const end = Math.floor(now / DAY) * DAY + DAY
  const range = { start: end - days * DAY, end }
  return read(data, (db) => {
    const models = queryTokens(db, range).map(({ calls, input, cacheRead, cacheWrite, output, ...row }) => ({
      ...row, kind: "model", server: "", calls, errors: 0, timed: 0, durationMs: 0, tokens: { input, cacheRead, cacheWrite, output },
    }))
    return [...querySummary(db, range), ...models]
  })
}

export function recent(data, limit = 50, opts) {
  return read(data, (db) => queryRecent(db, limit, opts))
}

function dayStart(value) {
  const ms = Date.parse(value)
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value)
    throw new Error("Use a UTC date in YYYY-MM-DD format.")
  return ms
}

// A PR link belongs to a thread. Attribute a provider session only when every link
// agrees. A stack or a reused native session must not multiply one model request.
function pullRequests(where, hash) {
  const dir = t3Home(where.agentEnv ?? {}, where.home)
  const links = new Map()
  if (!hasT3(dir)) return links
  const rows = readT3(dir, `
    SELECT p.provider, json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native,
      json_extract(pr.value, '$.host') AS host, json_extract(pr.value, '$.repository') AS repo,
      json_extract(pr.value, '$.number') AS number
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_provider_threads p ON t.thread_id = p.thread_id
    JOIN json_each(t.payload_json, '$.pullRequests') pr
    WHERE t.deleted_at IS NULL AND p.provider IN ('claudeAgent', 'codex')`)
  for (const { provider, native, host, repo, number } of rows) {
    if (!native || !host || !repo || !Number.isSafeInteger(number) || number < 1) continue
    const id = provider === "codex" ? hash("codex", "session", digest(native)) : hash("claude", "session", native)
    const pr = hash("pr", host, repo, number)
    links.set(id, links.has(id) && links.get(id) !== pr ? null : pr)
  }
  return links
}

const DAILY_COST_DIM = new Map([["actor", "actor"], ["project", "project"], ["model", "name"]])
const EVENT_COST_SPEC = new Map([
  ["actor", { dimExpr: "a.actor", needAttr: true, needSession: false }],
  ["run", { dimExpr: "a.run", needAttr: true, needSession: false }],
  ["project", { dimExpr: "s.project", needAttr: false, needSession: true }],
  ["session", { dimExpr: "e.session", needAttr: false, needSession: false }],
  ["pr", { dimExpr: "e.session", needAttr: false, needSession: false }],
  ["source", { dimExpr: "e.source", needAttr: false, needSession: false }],
  ["model", { dimExpr: "e.name", needAttr: false, needSession: false }],
])

function aggregateGroupedCosts(rows, { groupBy, links = null, emptyToNull = false }) {
  const callCounts = new Map()
  function* records() {
    for (const row of rows) {
      const rawDim = emptyToNull && row.dim === "" ? null : row.dim
      const dim = links ? (links.get(rawDim) ?? null) : rawDim
      const key = dim ?? "unknown"
      callCounts.set(key, (callCounts.get(key) ?? 0) + row.calls)
      const model = row.model ?? ""
      const measuredCalls = row.measuredCalls ?? 0
      const estInput = row.estInput ?? row.input
      const estCacheRead = row.estCacheRead ?? row.cacheRead
      const estCacheWrite = row.estCacheWrite ?? row.cacheWrite
      const estOutput = row.estOutput ?? row.output
      if (measuredCalls > 0) {
        yield {
          model,
          [groupBy]: dim,
          costUsd: row.measuredUsd,
          tokens: {
            input: row.input - estInput,
            cacheRead: row.cacheRead - estCacheRead,
            cacheWrite: row.cacheWrite - estCacheWrite,
            output: row.output - estOutput,
          },
        }
      }
      if (row.calls > measuredCalls) {
        yield {
          model,
          [groupBy]: dim,
          costUsd: null,
          tokens: {
            input: estInput,
            cacheRead: estCacheRead,
            cacheWrite: estCacheWrite,
            output: estOutput,
          },
        }
      }
    }
  }
  const result = aggregateUsage(records(), { groupBy })
  for (const row of result) row.calls = callCounts.get(row.key)
  return result
}

export async function usageCosts(where, { groupBy = "actor", from, to, skipCollect = false } = {}) {
  const end = to === undefined ? Math.floor((where.now ?? Date.now()) / DAY) * DAY + DAY : dayStart(to) + DAY
  const start = from === undefined ? end - 30 * DAY : dayStart(from)
  if (start >= end) throw new Error("Choose an end date on or after the start date.")
  const runQuery = (db, skipped = []) => {
    warnSkipped(skipped)
    const range = utcDayRange(start, end)
    const dailyDim = DAILY_COST_DIM.get(groupBy)
    if (dailyDim && range && range.endDay !== null && dailyCacheReady(db)) {
      const rows = db.prepare(dailyModelCostsQuery(dailyDim)).iterate(range.startDay, range.endDay)
      return aggregateGroupedCosts(rows, { groupBy, emptyToNull: true })
    }
    if (groupBy === "source" && range && range.endDay !== null && dailyCacheReady(db)
      && db.prepare(dailyTokensCoverCostsQuery).get(range.startDay, range.endDay).covered) {
      const rows = db.prepare(dailySourceCostsQuery).iterate(range.startDay, range.endDay)
      return aggregateGroupedCosts(rows, { groupBy })
    }
    const links = groupBy === "pr" ? pullRequests(where, hasher(db)) : null
    const spec = EVENT_COST_SPEC.get(groupBy) ?? { dimExpr: "NULL", needAttr: false, needSession: false }
    const { available, includeMeasured } = costAttribution(db)
    const joinAttribution = (spec.needAttr && available) || includeMeasured
    const dimExpr = spec.needAttr && !available ? "NULL" : spec.dimExpr
    const sql = groupedModelCostsQuery({ dimExpr, joinAttribution, joinSession: spec.needSession, includeMeasured })
    const rows = db.prepare(sql).iterate(start, end)
    return aggregateGroupedCosts(rows, { groupBy, links })
  }
  return skipCollect ? read(where.data, runQuery, []) : collectWith(where, runQuery)
}

async function auditCurrentSkills({ store, skillAuditor }, samples) {
  if (!isAbsolute(skillAuditor)) throw new Error("Use an absolute path for EVERYPLACE_SKILL_AUDITOR.")
  // The auditor is outside code, so its own messages could carry skill text or paths: only fixed text leaves this function.
  const failed = () => new Error("The skill auditor in EVERYPLACE_SKILL_AUDITOR failed. Its message is withheld. Fix the auditor or call without sampleSkills.")
  const { audit } = await import(pathToFileURL(skillAuditor).href).catch(() => { throw failed() })
  const results = []
  for (const name of new Set(samples.map(row => row.name))) {
    if (!SKILL_NAME.test(name) || name === "other") continue
    const path = `skills/${name}/SKILL.md`
    const file = join(store, path)
    if (!regularFile(store, path) || statSync(file).size > MAX_BODY) continue
    const text = readFileSync(file, "utf8")
    let audited
    try {
      audited = audit([{ path, text }])
    } catch {
      throw failed()
    }
    const { clauses, diagnostics, review } = audited
    const conflicts = diagnostics.filter(d => d.code === "logic.conflict").length
    results.push({ name, clauses, conflicts, review: review.total })
  }
  return results
}

function assess(row) {
  if (row.error) return "failed"
  if (row.read_error) return "read-failed"
  if (row.previous_kind === "skill" && row.previous === row.name && row.name !== "other") return "repeated"
  if (row.invocation_id) return "inferred"
  return row.end_ts == null ? "unconfirmed" : "completed"
}

export async function localUsage(where, { from, to, page, sampleSkills = false, skipCollect = false } = {}) {
  const start = from === undefined ? 0 : dayStart(from)
  const end = to === undefined ? Math.floor(Date.now() / DAY) * DAY + DAY : dayStart(to) + DAY
  if (start >= end) throw new Error("Choose an end date on or after the start date.")
  if (page !== undefined && (!Number.isInteger(page) || page < 1 || page > 1_000_000))
    throw new Error("Choose a page between 1 and 1000000.")
  if (typeof sampleSkills !== "boolean") throw new Error("Use a boolean for sampleSkills.")
  const size = 50
  const range = { start, end, offset: ((page ?? 1) - 1) * size }
  let skipped = []
  const runQuery = (db, locked = []) => {
    skipped = locked
    if (sampleSkills) return db.prepare(skillSamplesQuery).all(start, end, size + 1, range.offset)
    return {
      days: querySummary(db, { ...range, limit: page ? size + 1 : -1 }),
      events: queryRecent(db, page ? size + 1 : size, range),
    }
  }
  const result = skipCollect
    ? read(where.data, runQuery, sampleSkills ? [] : { days: [], events: [] })
    : await collectWith(where, runQuery)
  const unread = skippedReport(skipped)
  const missing = unread && { skipped: unread }
  if (sampleSkills) {
    const visible = result.slice(0, size)
    return {
      ...(where.skillAuditor && { currentSkills: await auditCurrentSkills(where, visible) }),
      samples: visible.map(r => ({
        at: new Date(r.at).toISOString(), source: r.source, name: r.name, session: r.session,
        assessment: assess(r), error: r.error === 1, durationMs: r.dur, previous: r.previous, next: r.next,
      })),
      nextPage: result.length > size ? (page ?? 1) + 1 : null,
      ...missing,
    }
  }
  const { days, events } = result
  if (!page) return { days, recent: events, ...missing }
  const nextPage = days.length > size || events.length > size ? page + 1 : null
  return { days: days.slice(0, size), recent: events.slice(0, size), nextPage, ...missing }
}
