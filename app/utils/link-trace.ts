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
  let start = spans[0]!.startMs
  let end = spans[0]!.endMs
  const ids = new Set<string>()
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    if (span.startMs < start) start = span.startMs
    if (span.endMs > end) end = span.endMs
    ids.add(span.spanId)
  }
  const children = new Map<string | null, SidedSpan[]>()
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    const parentKey = span.parentId && ids.has(span.parentId) ? span.parentId : null
    let list = children.get(parentKey)
    if (!list) {
      list = []
      children.set(parentKey, list)
    }
    list.push(span)
  }
  const rows: TimelineRow[] = []
  let reached = start
  const roots = children.get(null) ?? []
  const stack: { span: SidedSpan; depth: number }[] = []
  for (let i = roots.length - 1; i >= 0; i--) stack.push({ span: roots[i]!, depth: 0 })
  while (stack.length) {
    const { span, depth } = stack.pop()!
    const gap = Math.max(0, span.startMs - reached)
    if (span.endMs > reached) reached = span.endMs
    rows.push({ span, depth, offset: span.startMs - start, duration: span.endMs - span.startMs, gap })
    const kids = children.get(span.spanId)
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ span: kids[i]!, depth: depth + 1 })
    }
  }
  return { start, total: end - start, rows }
}

/** A span's own time: its duration minus the time its children cover. */
function selfTime(span: SidedSpan, kids: readonly SidedSpan[] | undefined) {
  const duration = span.endMs - span.startMs
  if (!kids || !kids.length) return duration
  const intervals: [number, number][] = []
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i]!
    const from = child.startMs > span.startMs ? child.startMs : span.startMs
    const to = child.endMs < span.endMs ? child.endMs : span.endMs
    if (to > from) intervals.push([from, to])
  }
  if (!intervals.length) return duration
  if (intervals.length > 1) intervals.sort((a, b) => a[0] - b[0])
  let covered = 0
  let until = span.startMs
  for (let i = 0; i < intervals.length; i++) {
    const [from, to] = intervals[i]!
    if (to <= until) continue
    covered += to - (from > until ? from : until)
    until = to
  }
  return duration - covered
}

export function slowestHop(spans: readonly SidedSpan[]) {
  if (!spans.length) return null
  const children = new Map<string, SidedSpan[]>()
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    if (!span.parentId) continue
    let list = children.get(span.parentId)
    if (!list) {
      list = []
      children.set(span.parentId, list)
    }
    list.push(span)
  }
  let slowest: { span: SidedSpan, ms: number } | null = null
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    const ms = selfTime(span, children.get(span.spanId))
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

function spanTotal(spans: readonly SidedSpan[]) {
  if (!spans.length) return 0
  let start = spans[0]!.startMs
  let end = spans[0]!.endMs
  for (let i = 1; i < spans.length; i++) {
    const span = spans[i]!
    if (span.startMs < start) start = span.startMs
    if (span.endMs > end) end = span.endMs
  }
  return end - start
}

/** One sentence naming where the time went, e.g. "Most of the 84 ms went to handler.sessions.list on the machine (61 ms)." */
export function slowestLine(spans: readonly SidedSpan[], total?: number) {
  const slowest = slowestHop(spans)
  if (!slowest) return ""
  const duration = total ?? spanTotal(spans)
  const where = slowest.span.side === "device" ? "in this browser" : "on the machine"
  const failed = failedRoot(spans)
  const lead = `Most of the ${formatMs(duration)} went to ${slowest.span.name} ${where} (${formatMs(slowest.ms)}).`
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
export function rootSpan(spans: readonly Span[]) {
  if (!spans.length) return undefined
  const ids = new Set<string>()
  for (let i = 0; i < spans.length; i++) ids.add(spans[i]!.spanId)
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    if (!span.parentId || !ids.has(span.parentId)) return span
  }
  return undefined
}

/** The span that started a trace, when it failed. A route that did not answer a probe leaves the rest of its trace fine. */
export function failedRoot(spans: readonly Span[]) {
  const root = rootSpan(spans)
  return root && root.code !== "ok" ? root : null
}
