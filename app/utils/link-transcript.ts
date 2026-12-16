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

const snapshotEntries = (messages: LinkMessage[], seq: number) =>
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
    const notice = state.gap ? "Some events were missed while away (the machine restarted or its log moved on). Reloaded the latest messages." : null
    return { seq: message.seq, entries: snapshotEntries(messages, message.seq), notice, gap: false, error: null }
  }
  if (message.seq <= state.seq) return state
  const data = message.data as { type: "message", message: LinkMessage } | { type: "reset", messages: LinkMessage[] }
  if (data.type === "reset")
    return { ...state, seq: message.seq, entries: snapshotEntries(data.messages, message.seq), notice: "The transcript file was rewritten. Reloaded the latest messages." }
  const entry: Entry = {
    key: `e${message.seq}`,
    message: data.message,
    writtenToShownMs: now - data.message.at,
    ...(message.trace && { traceId: message.trace.traceId }),
  }
  return { ...state, seq: message.seq, entries: [...state.entries, entry] }
}

const cut = (text: string, max: number) => text.length > max ? text.slice(0, max - 1) + "…" : text

const SUMMARY_KEYS = ["command", "file_path", "pattern", "query", "url", "path", "description", "prompt"]

/** A short summary of a tool's input: its command, path or query when it names one, else its first line. */
export function toolSummary(input: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    // The machine cuts long inputs, which leaves JSON unparsed; read the key with a pattern instead.
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>
    const key = SUMMARY_KEYS.find(name => typeof record[name] === "string")
    if (key) return cut(String(record[key]).split("\n")[0]!, 80)
  }
  for (const key of SUMMARY_KEYS) {
    const found = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(input)
    if (found) return cut(found[1]!.replace(/\\n.*$/, ""), 80)
  }
  return cut(input.trim().split("\n")[0] ?? "", 80)
}

/** Text over the limit, cut at a line or the limit, with whether anything was cut. */
export function clip(text: string, maxChars = 280, maxLines = 4) {
  const lines = text.split("\n")
  let short = lines.slice(0, maxLines).join("\n")
  if (short.length > maxChars) short = short.slice(0, maxChars)
  return { short, cut: short.length < text.length }
}

export interface Row {
  key: string
  role: string
  at: number
  text: string
  traceId?: string
  tools: (LinkTool & { result?: LinkResult })[]
}

/** Messages as rows, each tool call joined with its result; a message that only carries results is folded away. */
export function transcriptRows(entries: readonly Entry[]): Row[] {
  const results = new Map(entries.flatMap(entry => entry.message.results.map(result => [result.id, result] as const)))
  return entries
    .filter(entry => entry.message.text || entry.message.tools.length)
    .map(({ key, message, traceId }) => ({
      key,
      role: message.role,
      at: message.at,
      text: message.text,
      ...(traceId && { traceId }),
      tools: message.tools.map(tool => ({ ...tool, ...(results.has(tool.id) && { result: results.get(tool.id) }) })),
    }))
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
  const seen = new Set(entries.map(entry => entry.traceId).filter(Boolean))
  return pending.filter(send => !seen.has(send.traceId))
}
