import { createSpanRecorder, TRACE_GET_METHOD, type Span, type SpanRecorder } from "fleetlink/trace"
import type { Connection } from "fleetlink/stream"
import { mergeSpans, traceKind, type TraceKind } from "../utils/link-trace"

export interface TraceItem {
  id: string
  kind: TraceKind | null
  label: string
  machineId: string | null
  startMs: number
  error: string | null
  spans: Span[]
}

interface TraceEntry {
  item: TraceItem
  root: Span | undefined
  spanIds: Set<string>
}

const LIMIT = 50
const items = shallowRef<TraceItem[]>([])
const byId = new Map<string, TraceEntry>()
interface MachineSpans { spans: Span[], error?: { code: string, traceId?: string } }
// One shared token per trace with outstanding requests, removed on eviction or the last reply.
const loads = new Map<string, { pending: number, completed: number }>()
let asked = 0
const machineSpans = shallowRef(new Map<string, MachineSpans & { turn: number }>())
const selectedId = ref<string | null>(null)

function label(root: Span | undefined) {
  if (!root) return "…"
  const route = root.attributes?.route ? ` via ${root.attributes.route}` : ""
  if (root.name === "client.pair") return "Pair this browser"
  if (root.name === "client.connect") return `Connect, attempt ${root.attributes?.attempt ?? 1}${route}`
  return String(root.attributes?.method ?? root.name)
}

function findRoot(spans: readonly Span[], spanIds: ReadonlySet<string>) {
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!
    if (!span.parentId || !spanIds.has(span.parentId)) return span
  }
  return undefined
}

function record(span: Span, machineId: string | null) {
  if (span.attributes?.method === TRACE_GET_METHOD) return
  let entry = byId.get(span.traceId)
  let item: TraceItem
  if (!entry) {
    const spanIds = new Set([span.spanId])
    const root = !span.parentId || span.parentId !== span.spanId ? span : undefined
    item = {
      id: span.traceId,
      kind: root ? traceKind(root) : null,
      label: label(root),
      machineId,
      startMs: span.startMs,
      error: root && root.code !== "ok" ? root.code : null,
      spans: [span],
    }
    entry = { item, root, spanIds }
    byId.set(span.traceId, entry)
  } else {
    entry.spanIds.add(span.spanId)
    const spans = [...entry.item.spans, span]
    const rootChanged = !entry.root || entry.root.parentId === span.spanId
    const root = rootChanged ? findRoot(spans, entry.spanIds) : entry.root
    const startMs = span.startMs < entry.item.startMs ? span.startMs : entry.item.startMs
    item = {
      id: span.traceId,
      kind: rootChanged ? (root ? traceKind(root) : null) : entry.item.kind,
      label: rootChanged ? label(root) : entry.item.label,
      machineId: entry.item.machineId ?? machineId,
      startMs,
      error: rootChanged ? (root && root.code !== "ok" ? root.code : null) : entry.item.error,
      spans,
    }
    entry.root = root
    entry.item = item
  }

  const prev = items.value
  const next: TraceItem[] = []
  let inserted = false
  for (let i = 0; i < prev.length; i++) {
    const other = prev[i]!
    if (other.id === item.id) continue
    if (!inserted && other.startMs <= item.startMs) {
      next.push(item)
      inserted = true
    }
    next.push(other)
  }
  if (!inserted) next.push(item)
  if (next.length > LIMIT) {
    for (let i = LIMIT; i < next.length; i++) {
      loads.delete(next[i]!.id)
      byId.delete(next[i]!.id)
      machineSpans.value.delete(next[i]!.id)
    }
    next.length = LIMIT
  }
  items.value = next
}

/** Spans this browser recorded and the machine's half of each trace, merged for the Trace panel. */
export function useLinkTraces() {
  /** A recorder that files each finished span under the machine it belongs to. */
  const recorder = (machineId: string | null): SpanRecorder => createSpanRecorder({ sink: span => record(span, machineId) })

  /** Files a trace recorded before its machine was known, such as pairing, under that machine. */
  function assign(traceId: string, machineId: string) {
    const entry = byId.get(traceId)
    if (!entry || entry.item.machineId === machineId) return
    const updated = { ...entry.item, machineId }
    entry.item = updated
    items.value = items.value.map(item => item.id === traceId ? updated : item)
  }

  async function load(traceId: string, connection: Connection | undefined) {
    if (!connection) return
    const turn = ++asked
    const asking = loads.get(traceId) ?? { pending: 0, completed: 0 }
    asking.pending++
    loads.set(traceId, asking)
    function save(entry: MachineSpans) {
      // The trace left the list while the computer was answering, even if a later span brought it back.
      if (loads.get(traceId) !== asking) return
      const current = machineSpans.value
      if (asking.completed > turn) return
      // Even if another pending trace takes the cache slot, this reply supersedes older requests.
      asking.completed = turn
      // A send in progress can be opened before its first span is recorded, so keep the latest such answer.
      const next = new Map(current)
      if (!byId.has(traceId)) {
        for (const [id, answer] of current) {
          if (byId.has(id)) continue
          if (answer.turn > turn) return
          next.delete(id)
        }
      }
      machineSpans.value = next.set(traceId, { ...entry, turn })
    }
    try {
      const { spans } = await connection.request<{ spans: Span[] }>(TRACE_GET_METHOD, { traceId })
      save({ spans })
    } catch (error) {
      const failure = error as { code?: string, traceId?: string }
      save({ spans: machineSpans.value.get(traceId)?.spans ?? [], error: { code: failure.code ?? "internal_error", traceId: failure.traceId } })
    } finally {
      asking.pending--
      if (!asking.pending && loads.get(traceId) === asking) loads.delete(traceId)
    }
  }

  const selected = computed(() => {
    void items.value
    return selectedId.value ? byId.get(selectedId.value)?.item ?? null : null
  })
  const merged = computed(() => selected.value ? mergeSpans(selected.value.spans, machineSpans.value.get(selected.value.id)?.spans ?? []) : [])
  const machineError = computed(() => selected.value ? machineSpans.value.get(selected.value.id)?.error ?? null : null)

  return { items, selectedId, selected, merged, machineError, recorder, assign, load }
}
