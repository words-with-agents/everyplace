import type { StreamMessage } from "fleetlink/stream"

export interface LinkTool { id: string, name: string, input: string }
export interface LinkResult { id: string, text: string, error: boolean }
/** A transcript message as `sessions.tail` and the `session:<id>` topic shape it; `at` is when the line was written, in epoch ms. */
export interface LinkMessage { role: string, at: number, text: string, tools: LinkTool[], results: LinkResult[] }

export interface Entry {
  key: string
  message: LinkMessage
  /** The trace of the request that caused it, e.g. a send. */
  traceId?: string
  /** How long after the transcript line was written it reached this page. Live events only. */
  writtenToShownMs?: number
}

export interface Transcript {
  seq: number
  entries: Entry[]
  /** Said once after the stream skipped ahead and the tail was reloaded. */
  notice: string | null
  gap: boolean
  error: { code: string, traceId?: string } | null
}

export const emptyTranscript = (): Transcript => ({ seq: -1, entries: [], notice: null, gap: false, error: null })

const SNAPSHOT_RELOAD_NOTICE = "Some events were missed while away (the machine restarted or its log moved on). Reloaded the latest messages."
const RESET_NOTICE = "The transcript file was rewritten. Reloaded the latest messages."

const snapshotEntries = (messages: readonly LinkMessage[], seq: number): Entry[] =>
  messages.map((message, index) => ({ key: `s${seq}.${index}`, message }))

/**
 * Folds one stream message into the transcript. A snapshot replaces it, an event appends once
 * (a seq it already has is dropped), and a gap marks the next snapshot as a reload.
 */
export function applyStream(state: Transcript, message: StreamMessage, now: number): Transcript {
  if (message.kind === "error") return { ...state, error: { code: message.error.code, traceId: message.error.traceId } }
  if (message.kind === "gap") return { ...state, gap: true }
  if (message.kind === "snapshot") {
    const { messages } = message.data as { messages: LinkMessage[] }
    const notice = state.gap ? SNAPSHOT_RELOAD_NOTICE : null
    return { seq: message.seq, entries: snapshotEntries(messages, message.seq), notice, gap: false, error: null }
  }
  if (message.seq <= state.seq) return state
  const data = message.data as { type: "message", message: LinkMessage } | { type: "reset", messages: LinkMessage[] }
  if (data.type === "reset")
    return { ...state, seq: message.seq, entries: snapshotEntries(data.messages, message.seq), notice: RESET_NOTICE }
  const entry: Entry = {
    key: `e${message.seq}`,
    message: data.message,
    writtenToShownMs: now - data.message.at,
    ...(message.trace && { traceId: message.trace.traceId }),
  }
  return { ...state, seq: message.seq, entries: [...state.entries, entry] }
}

const cut = (text: string, max: number) => text.length > max ? text.slice(0, max - 1) + "…" : text
const firstLine = (text: string) => {
  const newline = text.indexOf("\n")
  return newline === -1 ? text : text.slice(0, newline)
}

const SUMMARY_KEYS = ["command", "file_path", "pattern", "query", "url", "path", "description", "prompt"] as const
const SUMMARY_PATTERNS = SUMMARY_KEYS.map(key => new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`))
const ESCAPED_NEWLINE_TAIL = /\\n.*$/
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })

/** Formats a transcript timestamp once using a shared locale formatter. */
export const formatRowTime = (at: number) => TIME_FORMAT.format(at)

/** A short summary of a tool's input: its command, path or query when it names one, else its first line. */
export function toolSummary(input: string) {
  const trimmed = input.trim()
  let parsed: unknown
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      parsed = JSON.parse(input)
    } catch {
      // The machine cuts long inputs, which leaves JSON unparsed; read the key with a pattern instead.
    }
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>
    for (const key of SUMMARY_KEYS) {
      if (typeof record[key] === "string") return cut(firstLine(record[key]), 80)
    }
  }
  for (const pattern of SUMMARY_PATTERNS) {
    const found = pattern.exec(input)
    if (found) return cut(found[1]!.replace(ESCAPED_NEWLINE_TAIL, ""), 80)
  }
  return cut(firstLine(trimmed), 80)
}

export interface ClippedText { short: string, cut: boolean }

/** Text over the limit, cut at a line or the limit, with whether anything was cut. */
export function clip(text: string, maxChars = 280, maxLines = 4): ClippedText {
  if (maxChars <= 0 || maxLines <= 0) return { short: "", cut: text.length > 0 }
  let end = Math.min(text.length, maxChars)
  let lines = 1
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      if (lines === maxLines) {
        end = i
        break
      }
      lines++
    }
  }
  const short = end < text.length ? text.slice(0, end) : text
  return { short, cut: end < text.length }
}

export interface RowTool extends LinkTool {
  summary: string
  result?: LinkResult
  resultClip?: ClippedText
}

export interface Row {
  key: string
  role: string
  at: number
  iso: string
  timeText: string
  text: string
  textClip: ClippedText | null
  traceId?: string
  tools: RowTool[]
}

const buildTool = (tool: LinkTool, result?: LinkResult): RowTool => ({
  ...tool,
  summary: toolSummary(tool.input),
  ...(result && { result, resultClip: clip(result.text) }),
})

function buildRow(entry: Entry, results: ReadonlyMap<string, LinkResult>): Row {
  const { key, message, traceId } = entry
  return {
    key,
    role: message.role,
    at: message.at,
    iso: new Date(message.at).toISOString(),
    timeText: TIME_FORMAT.format(message.at),
    text: message.text,
    textClip: message.text ? clip(message.text, 1200, 16) : null,
    ...(traceId && { traceId }),
    tools: message.tools.map(tool => buildTool(tool, results.get(tool.id))),
  }
}

/** Messages as rows, each tool call joined with its result; a message that only carries results is folded away. */
export function transcriptRows(entries: readonly Entry[]): Row[] {
  const results = new Map<string, LinkResult>()
  for (const entry of entries) {
    for (const result of entry.message.results) results.set(result.id, result)
  }
  const rows: Row[] = []
  for (const entry of entries) {
    if (entry.message.text || entry.message.tools.length) rows.push(buildRow(entry, results))
  }
  return rows
}

export interface TranscriptUpdate {
  changed: boolean
  rowsChanged: boolean
  writtenToShownMs?: number
}

export interface TranscriptStream {
  readonly state: Transcript
  readonly rows: readonly Row[]
  apply(message: StreamMessage, now: number): TranscriptUpdate
  unsettled(pending: readonly PendingSend[]): PendingSend[]
  reset(): void
}

/**
 * Incremental transcript state for live streams: appends new rows in O(1), pairs tool results
 * through a tool-id index while preserving unchanged row references, and rebuilds cleanly on
 * snapshot, reset, or session switch.
 */
export function createTranscriptStream(): TranscriptStream {
  let seq = -1
  let entries: Entry[] = []
  let rows: Row[] = []
  let notice: string | null = null
  let gap = false
  let error: Transcript["error"] = null
  let state: Transcript = emptyTranscript()

  const toolRowIndex = new Map<string, number | number[]>()
  const resultsById = new Map<string, LinkResult>()
  const seenTraces = new Set<string>()

  function indexTools(row: Row, rowIndex: number) {
    for (const tool of row.tools) {
      const existing = toolRowIndex.get(tool.id)
      if (existing === undefined) toolRowIndex.set(tool.id, rowIndex)
      else if (typeof existing === "number") {
        if (existing !== rowIndex) toolRowIndex.set(tool.id, [existing, rowIndex])
      } else if (!existing.includes(rowIndex)) {
        existing.push(rowIndex)
      }
    }
  }

  function rebuild(messages: readonly LinkMessage[], nextSeq: number, nextNotice: string | null, nextGap: boolean, nextError: Transcript["error"]) {
    seq = nextSeq
    notice = nextNotice
    gap = nextGap
    error = nextError
    toolRowIndex.clear()
    resultsById.clear()
    seenTraces.clear()
    entries = snapshotEntries(messages, nextSeq)
    for (const entry of entries) {
      for (const result of entry.message.results) resultsById.set(result.id, result)
    }
    rows = []
    for (const entry of entries) {
      if (entry.message.text || entry.message.tools.length) {
        const row = buildRow(entry, resultsById)
        indexTools(row, rows.length)
        rows.push(row)
      }
    }
    state = { seq, entries, notice, gap, error }
  }

  function refreshRow(index: number) {
    const prev = rows[index]!
    rows[index] = {
      ...prev,
      tools: prev.tools.map((tool) => {
        const latest = resultsById.get(tool.id)
        if (!latest || latest === tool.result) return tool
        return { ...tool, result: latest, resultClip: clip(latest.text) }
      }),
    }
  }

  function apply(message: StreamMessage, now: number): TranscriptUpdate {
    if (message.kind === "error") {
      error = { code: message.error.code, traceId: message.error.traceId }
      state = { seq, entries, notice, gap, error }
      return { changed: true, rowsChanged: false }
    }
    if (message.kind === "gap") {
      gap = true
      state = { seq, entries, notice, gap, error }
      return { changed: true, rowsChanged: false }
    }
    if (message.kind === "snapshot") {
      const { messages } = message.data as { messages: LinkMessage[] }
      rebuild(messages, message.seq, gap ? SNAPSHOT_RELOAD_NOTICE : null, false, null)
      return { changed: true, rowsChanged: true }
    }
    if (message.seq <= seq) return { changed: false, rowsChanged: false }
    const data = message.data as { type: "message", message: LinkMessage } | { type: "reset", messages: LinkMessage[] }
    if (data.type === "reset") {
      rebuild(data.messages, message.seq, RESET_NOTICE, gap, error)
      return { changed: true, rowsChanged: true }
    }

    seq = message.seq
    const writtenToShownMs = now - data.message.at
    const entry: Entry = {
      key: `e${message.seq}`,
      message: data.message,
      writtenToShownMs,
      ...(message.trace && { traceId: message.trace.traceId }),
    }
    entries.push(entry)
    if (entry.traceId) seenTraces.add(entry.traceId)

    let rowsChanged = false
    if (data.message.results.length) {
      let dirty: number | Set<number> | null = null
      for (const result of data.message.results) {
        resultsById.set(result.id, result)
        const hit = toolRowIndex.get(result.id)
        if (hit === undefined) continue
        if (typeof hit === "number") {
          if (dirty === null) dirty = hit
          else if (dirty !== hit) {
            if (typeof dirty === "number") dirty = new Set([dirty, hit])
            else dirty.add(hit)
          }
        } else {
          if (dirty === null) dirty = new Set(hit)
          else if (typeof dirty === "number") dirty = new Set([dirty, ...hit])
          else for (const index of hit) dirty.add(index)
        }
      }
      if (dirty !== null) {
        rowsChanged = true
        if (typeof dirty === "number") refreshRow(dirty)
        else for (const index of dirty) refreshRow(index)
      }
    }

    if (data.message.text || data.message.tools.length) {
      const row = buildRow(entry, resultsById)
      indexTools(row, rows.length)
      rows.push(row)
      rowsChanged = true
    }

    state = { seq, entries, notice, gap, error }
    return { changed: true, rowsChanged, writtenToShownMs }
  }

  function reset() {
    seq = -1
    entries = []
    rows = []
    notice = null
    gap = false
    error = null
    toolRowIndex.clear()
    resultsById.clear()
    seenTraces.clear()
    state = emptyTranscript()
  }

  function streamUnsettled(pending: readonly PendingSend[]): PendingSend[] {
    if (!pending.length) return []
    if (!seenTraces.size) return [...pending]
    return pending.filter(send => !seenTraces.has(send.traceId))
  }

  return {
    get state() { return state },
    get rows() { return rows },
    apply,
    unsettled: streamUnsettled,
    reset,
  }
}

export interface PendingSend {
  id: string
  text: string
  traceId: string
  state: "pending" | "failed"
  /** The way the machine delivered it, once it accepted. */
  via?: string
  code?: string
  /** The machine's reason for refusing it, in a plain sentence. */
  reason?: string
}

/** Pending sends that no transcript entry has answered yet, matched by the send's trace id. */
export const unsettled = (pending: readonly PendingSend[], entries: readonly Entry[]) => {
  if (!pending.length) return []
  const seen = new Set<string>()
  for (const entry of entries) if (entry.traceId) seen.add(entry.traceId)
  if (!seen.size) return [...pending]
  return pending.filter(send => !seen.has(send.traceId))
}
