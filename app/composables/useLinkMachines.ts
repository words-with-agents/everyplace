import { isHostError } from "fleetlink"
import { createKeyPair } from "fleetlink/identity"
import { readPairingLink, redeemPairing } from "fleetlink/pairing"
import { loopbackRoute, networkPermission, tailscaleRoute, tunnelRoute, type NetworkPermission, type Route, type RouteEndpoint } from "fleetlink/routes"
import { connect, type Connection, type ConnectionStatus } from "fleetlink/stream"
import { startSpan, type SpanRecorder } from "fleetlink/trace"
import { machineStore, type PairedMachine } from "../utils/link-store"
import { onPairing } from "../utils/link-pairing"
import { routeName } from "../utils/link-status"
import { formatMs } from "../utils/link-trace"
import { useLinkTraces } from "./useLinkTraces"

const ROUTES: Route[] = [loopbackRoute(), tailscaleRoute(), tunnelRoute("quick-tunnel"), tunnelRoute("managed-tunnel")]
// The spans redeemPairing records for each pairing step, in order.
const PAIRING_SPANS = ["route.probe", "client.identity", "client.redeem"]

export interface MachineView {
  id: string
  label: string
  scopes: readonly string[]
  status: ConnectionStatus
  lastAnsweredAt: number | null
  expiresAt: number
}

/** A failed call as the page shows it: a stable code and the trace to look it up by. */
export interface LinkFailure { code: string, message: string, traceId: string | null, host: boolean }

export interface PairingStep { name: string, state: "waiting" | "done" | "failed", detail?: string }
export interface Pairing { source?: symbol, label: string | null, steps: PairingStep[], failure: LinkFailure | null }

export interface Reconnect { machine: string, at: number, cause: string }

const machines = shallowRef<MachineView[]>([])
const selectedId = ref<string | null>(null)
const pairing = ref<Pairing | null>(null)
const offer = ref<{ link: string, label: string | null } | null>(null)
const networkAccess = ref<NetworkPermission["state"] | null>(null)
/** False until the pairings stored in this browser are open, so an empty list does not mean unpaired yet. */
const ready = ref(false)
const checks = reactive({ pairToConnectedMs: null as number | null, reconnects: [] as Reconnect[], writtenToShownMs: [] as number[] })
const connections = shallowReactive(new Map<string, Connection>())
const lastAnswered = shallowReactive(new Map<string, number>())
const recorders = new Map<string, SpanRecorder>()
let loaded: Promise<void> | undefined

const failure = (error: unknown, traceId: string | null): LinkFailure => {
  const e = error as { code?: string, message?: string, traceId?: string }
  return { code: e.code ?? "internal_error", message: e.message ?? String(error), traceId: e.traceId || traceId, host: isHostError(error) }
}

function machineView(base: Omit<MachineView, "lastAnsweredAt">): MachineView {
  return {
    ...base,
    get lastAnsweredAt() { return lastAnswered.get(base.id) ?? null },
  }
}

function update(id: string, patch: Partial<Omit<MachineView, "lastAnsweredAt">>) {
  machines.value = machines.value.map(machine => machine.id === id
    ? machineView({ id: machine.id, label: machine.label, scopes: machine.scopes, status: machine.status, expiresAt: machine.expiresAt, ...patch })
    : machine)
}

/** Follows the browser's permission to reach the machine on a private network, for as long as the page is open. */
async function watchNetworkAccess(endpoints: readonly RouteEndpoint[]) {
  const direct = endpoints.filter(endpoint => !endpoint.needsEnvelope)
  const endpoint = direct.find(({ route }) => route !== "loopback") ?? direct[0]
  const permission = endpoint && await networkPermission(endpoint.httpUrl)
  if (!permission) return
  networkAccess.value = permission.state
  permission.addEventListener("change", () => { networkAccess.value = permission.state })
}

/** Paired machines in this browser, their live connections, and pairing from a link. */
export function useLinkMachines() {
  const traces = useLinkTraces()

  function open(record: PairedMachine, pairedAt?: number) {
    const recorder = recorders.get(record.id) ?? traces.recorder(record.id)
    recorders.set(record.id, recorder)
    lastAnswered.delete(record.id)
    const connection = connect({ credential: record.credential, key: record.key, routes: ROUTES, trace: recorder })
    connections.set(record.id, connection)
    const label = record.credential.label ?? `Machine ${record.credential.machine.thumbprint.slice(0, 8)}`
    let previous = connection.status.state
    connection.onState((status) => {
      if (status.state === "open") lastAnswered.set(record.id, Date.now())
      update(record.id, { status })
      if (status.state === "open" && pairedAt !== undefined && checks.pairToConnectedMs === null)
        checks.pairToConnectedMs = performance.now() - pairedAt
      if (previous === "open" && status.state !== "open" && status.state !== "closed")
        checks.reconnects = [...checks.reconnects, { machine: label, at: Date.now(), cause: status.error?.code ?? "connection_closed" }]
      previous = status.state
    })
    connection.onEndpoints(endpoints => void machineStore.put({ ...record, credential: { ...record.credential, endpoints } }))
    const view = machineView({
      id: record.id,
      label,
      scopes: record.credential.scopes,
      status: connection.status,
      expiresAt: record.credential.expiresAt,
    })
    machines.value = [...machines.value.filter(machine => machine.id !== record.id), view]
    selectedId.value ??= record.id
  }

  async function pair(link: string, at: number, source?: symbol) {
    const payload = readPairingLink(link)
    const steps: PairingStep[] = [{ name: "Choose a route", state: "waiting" }, { name: "Check the machine's identity", state: "waiting" }, { name: "Redeem the link", state: "waiting" }]
    pairing.value = { source, label: payload?.label ?? null, steps, failure: null }
    const step = (index: number, state: PairingStep["state"], detail?: string) => {
      pairing.value = { ...pairing.value!, steps: pairing.value!.steps.map((s, i) => i === index ? { ...s, state, ...(detail && { detail }) } : s) }
    }
    if (!payload) {
      step(0, "failed")
      pairing.value = { ...pairing.value, failure: { code: "invalid_link", message: "This pairing link does not parse.", traceId: null, host: false } }
      return
    }
    void watchNetworkAccess(payload.endpoints)
    let traceId: string | null = null
    let redeemTook = ""
    const recorder = traces.recorder(null)
    const watch: SpanRecorder = {
      record(span) {
        recorder.record(span)
        traceId = span.traceId
        const index = PAIRING_SPANS.indexOf(span.name)
        if (index < 0 || span.code !== "ok") return
        const took = formatMs(span.endMs - span.startMs)
        if (index === 2) redeemTook = took
        else step(index, "done", index === 0 ? `${routeName(String(span.attributes?.route))}, ${took}` : `Thumbprint matches the link, ${took}`)
      },
      byTrace: id => recorder.byTrace(id),
    }
    try {
      const key = await createKeyPair()
      const credential = await redeemPairing({ target: payload, key, routes: ROUTES, label: "Everyplace link page", trace: watch })
      step(2, "done", `${credential.scopes.join(" and ")}, ${redeemTook}`)
      const record: PairedMachine = { id: credential.sessionId, credential, key, pairedAt: Date.now() }
      await machineStore.put(record)
      if (traceId) traces.assign(traceId, record.id)
      open(record, at)
      selectedId.value = record.id
    } catch (error) {
      step(pairing.value.steps.findIndex(s => s.state === "waiting"), "failed")
      pairing.value = { ...pairing.value, failure: failure(error, traceId) }
    }
  }

  function load() {
    loaded ??= (async () => {
      const records = await machineStore.all()
      for (const record of records) open(record)
      ready.value = true
      void watchNetworkAccess(records.flatMap(record => record.credential.endpoints))
      onPairing((held) => {
        if (held.offered) offer.value = { link: held.link, label: readPairingLink(held.link)?.label ?? null }
        else void pair(held.link, held.at, held.source)
      })
    })()
    return loaded
  }

  /** Pairs with the link the page was opened with, or drops it. */
  function answerOffer(accept: boolean) {
    const link = offer.value?.link
    offer.value = null
    if (accept && link) void pair(link, performance.now())
  }

  async function forget(id: string) {
    connections.get(id)?.close()
    connections.delete(id)
    lastAnswered.delete(id)
    machines.value = machines.value.filter(machine => machine.id !== id)
    if (selectedId.value === id) selectedId.value = machines.value[0]?.id ?? null
    await machineStore.remove(id)
  }

  async function reconnect(id: string) {
    const record = (await machineStore.all()).find(machine => machine.id === id)
    if (!machines.value.some(machine => machine.id === id)) return
    connections.get(id)?.close()
    if (record) open(record)
  }

  /**
   * A request under a span of the page's own, so a success still yields the trace id to look up.
   * `started` gets that id before the machine answers, for events that may arrive first.
   */
  async function request<T>(id: string, method: string, params: unknown, options: { name?: string, started?: (traceId: string) => void } = {}) {
    const span = startSpan(recorders.get(id), { hop: "client", name: options.name ?? "page.request", attributes: { method } })
    options.started?.(span.context.traceId)
    try {
      const result = await connections.get(id)!.request<T>(method, params, { trace: span.context })
      span.end("ok")
      lastAnswered.set(id, Date.now())
      return { result, traceId: span.context.traceId }
    } catch (error) {
      span.end((error as { code?: "internal_error" }).code ?? "internal_error")
      throw failure(error, span.context.traceId)
    }
  }

  const answered = (id: string) => { lastAnswered.set(id, Date.now()) }
  const selected = computed(() => machines.value.find(machine => machine.id === selectedId.value) ?? null)

  return {
    machines, ready, selectedId, selected, pairing, offer, answerOffer, networkAccess, checks, load, forget, reconnect, request, answered,
    connection: (id: string | null | undefined) => id ? connections.get(id) : undefined,
  }
}

export interface SessionItem {
  id: string
  tool: string
  title: string | null
  folder: string | null
  lastActivity: number
  t3?: { environmentId?: string, threadId: string, title: string, current?: boolean }
  send?: { via: "t3" | "claude" | "codex", caveat?: "open-elsewhere" } | null
}

const STALE_MS = 60_000

/** The selected machine's agent sessions, listed again whenever the machine says the list changed. */
export function useLinkSessionList() {
  const link = useLinkMachines()
  const sessions = shallowRef<SessionItem[]>([])
  const cachedAt = ref<number | null>(null)
  const loading = ref(false)
  const error = ref<LinkFailure | null>(null)

  async function refresh() {
    const id = link.selectedId.value
    if (!id) return
    loading.value = true
    try {
      const { result } = await link.request<{ sessions: SessionItem[], cachedAt: number }>(id, "sessions.list", { limit: 200 })
      if (id !== link.selectedId.value) return
      sessions.value = result.sessions
      cachedAt.value = result.cachedAt
      error.value = null
    } catch (failure) {
      error.value = failure as LinkFailure
    } finally {
      loading.value = false
    }
  }

  const state = computed(() => link.selected.value?.status.state)
  watch([link.selectedId, () => link.connection(link.selectedId.value)], ([id, connection], _, onCleanup) => {
    sessions.value = []
    cachedAt.value = null
    error.value = null
    if (!id || !connection) return
    onCleanup(connection.subscribe("sessions", (message) => {
      link.answered(id)
      if (message.kind === "event") void refresh()
    }))
    void refresh()
  }, { immediate: true })
  watch(state, (next, previous) => {
    if (next === "open" && previous && previous !== "open") void refresh()
  })

  const stale = (now: number) => cachedAt.value !== null && (state.value !== "open" || now - cachedAt.value > STALE_MS)
  return { sessions, cachedAt, loading, error, stale, refresh }
}
