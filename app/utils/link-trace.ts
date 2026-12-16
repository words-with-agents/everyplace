import type { Span } from "fleetlink/trace"

export type Side = "device" | "machine"
export interface SidedSpan extends Span { readonly side: Side }

export interface TimelineRow {
  readonly span: SidedSpan
  readonly depth: number
  /** Milliseconds from the start of the trace. */
  readonly offset: number
  readonly duration: number
  /** Time since the latest earlier hop ended, when this one started later. */
  readonly gap: number
}

/** Device and machine spans of one trace, each span once, in start order on one time axis. */
export function mergeSpans(device: readonly Span[], machine: readonly Span[]): SidedSpan[] {
  const seen = new Map<string, SidedSpan>()
  for (const span of device) seen.set(span.spanId, { ...span, side: "device" })
  for (const span of machine) if (!seen.has(span.spanId)) seen.set(span.spanId, { ...span, side: "machine" })
  return [...seen.values()].toSorted((a, b) => a.startMs - b.startMs || b.endMs - a.endMs)
}

/** The spans as a tree on one axis: each hop under its parent, siblings in start order. */
export function timeline(spans: readonly SidedSpan[]) {
  if (!spans.length) return { start: 0, total: 0, rows: [] as TimelineRow[] }
  const start = Math.min(...spans.map(span => span.startMs))
  const end = Math.max(...spans.map(span => span.endMs))
  const ids = new Set(spans.map(span => span.spanId))
  const children = Map.groupBy(spans, span => span.parentId && ids.has(span.parentId) ? span.parentId : null)
  const rows: TimelineRow[] = []
  let reached = start
  const walk = (span: SidedSpan, depth: number) => {
    const gap = Math.max(0, span.startMs - reached)
    reached = Math.max(reached, span.endMs)
    rows.push({ span, depth, offset: span.startMs - start, duration: span.endMs - span.startMs, gap })
    for (const child of children.get(span.spanId) ?? []) walk(child, depth + 1)
  }
  for (const root of children.get(null) ?? []) walk(root, 0)
  return { start, total: end - start, rows }
}

/** A span's own time: its duration minus the time its children cover. */
function selfTime(span: SidedSpan, spans: readonly SidedSpan[]) {
  const children = spans
    .filter(child => child.parentId === span.spanId)
    .map(child => [Math.max(child.startMs, span.startMs), Math.min(child.endMs, span.endMs)] as const)
    .filter(([from, to]) => to > from)
    .toSorted((a, b) => a[0] - b[0])
  let covered = 0
  let until = span.startMs
  for (const [from, to] of children) {
    if (to <= until) continue
    covered += to - Math.max(from, until)
    until = to
  }
  return span.endMs - span.startMs - covered
}

export function slowestHop(spans: readonly SidedSpan[]) {
  let slowest: { span: SidedSpan, ms: number } | null = null
  for (const span of spans) {
    const ms = selfTime(span, spans)
    if (!slowest || ms > slowest.ms) slowest = { span, ms }
  }
  return slowest
}

/** Spans can be shorter than a millisecond, so short ones keep a decimal: "0.3 ms", "4.2 ms", "84 ms", "1.2 s". */
export function formatMs(ms: number) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
  if (ms < 0.1) return "<0.1 ms"
  return ms < 10 ? `${Number(ms.toFixed(1))} ms` : `${Math.round(ms)} ms`
}

/** One sentence naming where the time went, e.g. "Most of the 84 ms went to handler.sessions.list on the machine (61 ms)." */
export function slowestLine(spans: readonly SidedSpan[]) {
  const slowest = slowestHop(spans)
  if (!slowest) return ""
  const { total } = timeline(spans)
  const where = slowest.span.side === "device" ? "in this browser" : "on the machine"
  const failed = failedRoot(spans)
  const lead = `Most of the ${formatMs(total)} went to ${slowest.span.name} ${where} (${formatMs(slowest.ms)}).`
  return failed ? `${lead} ${failed.name} failed with ${failed.code}.` : lead
}

export type TraceKind = "pair" | "connect" | "request" | "send"

/** What a trace was for, from the span that started it. */
export function traceKind(root: Pick<Span, "name" | "attributes">): TraceKind {
  if (root.name === "client.pair") return "pair"
  if (root.name === "client.connect") return "connect"
  if (root.name === "page.send" || root.attributes?.method === "session.send") return "send"
  return "request"
}

/** The span whose parent is not in the trace: the one that started it. */
export const rootSpan = (spans: readonly Span[]) => spans.find(span => !span.parentId || !spans.some(other => other.spanId === span.parentId))

/** The span that started a trace, when it failed. A route that did not answer a probe leaves the rest of its trace fine. */
export function failedRoot(spans: readonly Span[]) {
  const root = rootSpan(spans)
  return root && root.code !== "ok" ? root : null
}
