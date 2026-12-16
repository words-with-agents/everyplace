import { createSpanRecorder, TRACE_GET_METHOD, type Span, type SpanRecorder } from "fleetlink/trace"
import type { Connection } from "fleetlink/stream"
import { mergeSpans, rootSpan, traceKind, type TraceKind } from "../utils/link-trace"

export interface TraceItem {
  id: string
  kind: TraceKind | null
  label: string
  machineId: string | null
  startMs: number
  error: string | null
  spans: Span[]
}

const LIMIT = 50
const items = shallowRef<TraceItem[]>([])
const machineSpans = shallowRef(new Map<string, { spans: Span[], error?: { code: string, traceId?: string } }>())
const selectedId = ref<string | null>(null)

function label(root: Span | undefined) {
  if (!root) return "…"
  const route = root.attributes?.route ? ` via ${root.attributes.route}` : ""
  if (root.name === "client.pair") return "Pair this browser"
  if (root.name === "client.connect") return `Connect, attempt ${root.attributes?.attempt ?? 1}${route}`
  return String(root.attributes?.method ?? root.name)
}

function record(span: Span, machineId: string | null) {
  if (span.attributes?.method === TRACE_GET_METHOD) return
  const list = items.value
  const found = list.find(item => item.id === span.traceId)
  const spans = [...(found?.spans ?? []), span]
  const root = rootSpan(spans)
  const item: TraceItem = {
    id: span.traceId,
    kind: root ? traceKind(root) : null,
    label: label(root),
    machineId: found?.machineId ?? machineId,
    startMs: Math.min(...spans.map(s => s.startMs)),
    error: spans.find(s => s.code !== "ok")?.code ?? null,
    spans,
  }
  items.value = [item, ...list.filter(other => other.id !== span.traceId)].toSorted((a, b) => b.startMs - a.startMs).slice(0, LIMIT)
}

/** Spans this browser recorded and the machine's half of each trace, merged for the Trace panel. */
export function useLinkTraces() {
  /** A recorder that files each finished span under the machine it belongs to. */
  const recorder = (machineId: string | null): SpanRecorder => createSpanRecorder({ sink: span => record(span, machineId) })

  /** Files a trace recorded before its machine was known, such as pairing, under that machine. */
  function assign(traceId: string, machineId: string) {
    items.value = items.value.map(item => item.id === traceId ? { ...item, machineId } : item)
  }

  async function load(traceId: string, connection: Connection | undefined) {
    if (!connection) return
    const next = new Map(machineSpans.value)
    try {
      const { spans } = await connection.request<{ spans: Span[] }>(TRACE_GET_METHOD, { traceId })
      next.set(traceId, { spans })
    } catch (error) {
      const failure = error as { code?: string, traceId?: string }
      next.set(traceId, { spans: machineSpans.value.get(traceId)?.spans ?? [], error: { code: failure.code ?? "internal_error", traceId: failure.traceId } })
    }
    machineSpans.value = next
  }

  const selected = computed(() => items.value.find(item => item.id === selectedId.value) ?? null)
  const merged = computed(() => selected.value ? mergeSpans(selected.value.spans, machineSpans.value.get(selected.value.id)?.spans ?? []) : [])
  const machineError = computed(() => selected.value ? machineSpans.value.get(selected.value.id)?.error ?? null : null)

  return { items, selectedId, selected, merged, machineError, recorder, assign, load }
}
