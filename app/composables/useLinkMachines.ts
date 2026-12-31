import type { NetworkPermission, Route, RouteEndpoint } from "fleetlink/routes"
import type { Connection, ConnectionStatus } from "fleetlink/stream"
import { startSpan, type SpanRecorder } from "fleetlink/trace"
import { machineStore, type PairedMachine } from "../utils/link-store"
import { onPairing } from "../utils/link-pairing"
import { routeName } from "../utils/link-status"
import { formatMs } from "../utils/link-trace"
import { useLinkTraces } from "./useLinkTraces"

interface FleetlinkRuntime {
  isHostError: typeof import("fleetlink").isHostError
  createKeyPair: typeof import("fleetlink/identity").createKeyPair
  readPairingLink: typeof import("fleetlink/pairing").readPairingLink
  redeemPairing: typeof import("fleetlink/pairing").redeemPairing
  networkPermission: typeof import("fleetlink/routes").networkPermission
  connect: typeof import("fleetlink/stream").connect
  routes: Route[]
}

let fleetlinkPromise: Promise<FleetlinkRuntime> | undefined
function loadFleetlink(): Promise<FleetlinkRuntime> {
  if (import.meta.server) return Promise.reject(new Error("Browser links run in the browser."))
  fleetlinkPromise ??= Promise.all([
    import("fleetlink"),
    import("fleetlink/identity"),
    import("fleetlink/pairing"),
    import("fleetlink/routes"),
    import("fleetlink/stream"),
  ]).then(([core, identity, pairing, routes, stream]) => ({
    isHostError: core.isHostError,
    createKeyPair: identity.createKeyPair,
    readPairingLink: pairing.readPairingLink,
    redeemPairing: pairing.redeemPairing,
    networkPermission: routes.networkPermission,
    connect: stream.connect,
    routes: [routes.loopbackRoute(), routes.tailscaleRoute(), routes.tunnelRoute("quick-tunnel"), routes.tunnelRoute("managed-tunnel")],
  }), (error) => {
    fleetlinkPromise = undefined
    throw error
  })
  return fleetlinkPromise
}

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

const failure = (error: unknown, traceId: string | null, isHostError: FleetlinkRuntime["isHostError"]): LinkFailure => {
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
async function watchNetworkAccess(endpoints: readonly RouteEndpoint[], networkPermission: FleetlinkRuntime["networkPermission"]) {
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

  function open(fl: FleetlinkRuntime, record: PairedMachine, pairedAt?: number) {
    const recorder = recorders.get(record.id) ?? traces.recorder(record.id)
    recorders.set(record.id, recorder)
    lastAnswered.delete(record.id)
    const connection = fl.connect({ credential: record.credential, key: record.key, routes: fl.routes, trace: recorder })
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
    const fl = await loadFleetlink()
    const payload = fl.readPairingLink(link)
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
    void watchNetworkAccess(payload.endpoints, fl.networkPermission)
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
      const key = await fl.createKeyPair()
      const credential = await fl.redeemPairing({ target: payload, key, routes: fl.routes, label: "Everyplace link page", trace: watch })
      step(2, "done", `${credential.scopes.join(" and ")}, ${redeemTook}`)
      const record: PairedMachine = { id: credential.sessionId, credential, key, pairedAt: Date.now() }
      await machineStore.put(record)
      if (traceId) traces.assign(traceId, record.id)
      open(fl, record, at)
      selectedId.value = record.id
    } catch (error) {
      step(pairing.value.steps.findIndex(s => s.state === "waiting"), "failed")
      pairing.value = { ...pairing.value, failure: failure(error, traceId, fl.isHostError) }
    }
  }

  function load() {
    loaded ??= (async () => {
      const [fl, records] = await Promise.all([loadFleetlink(), machineStore.all()])
      for (const record of records) open(fl, record)
      ready.value = true
      void watchNetworkAccess(records.flatMap(record => record.credential.endpoints), fl.networkPermission)
      onPairing((held) => {
        if (held.offered) offer.value = { link: held.link, label: fl.readPairingLink(held.link)?.label ?? null }
        else void pair(held.link, held.at, held.source)
      })
    })().catch((error) => {
      loaded = undefined
      throw error
    })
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
    const [fl, records] = await Promise.all([loadFleetlink(), machineStore.all()])
    const record = records.find(machine => machine.id === id)
    if (!machines.value.some(machine => machine.id === id)) return
    connections.get(id)?.close()
    if (record) open(fl, record)
  }

  /**
   * A request under a span of the page's own, so a success still yields the trace id to look up.
   * `started` gets that id before the machine answers, for events that may arrive first.
   */
  async function request<T>(id: string, method: string, params: unknown, options: { name?: string, started?: (traceId: string) => void } = {}) {
    const fl = await loadFleetlink()
    const span = startSpan(recorders.get(id), { hop: "client", name: options.name ?? "page.request", attributes: { method } })
    options.started?.(span.context.traceId)
    try {
      const result = await connections.get(id)!.request<T>(method, params, { trace: span.context })
      span.end("ok")
      lastAnswered.set(id, Date.now())
      return { result, traceId: span.context.traceId }
    } catch (error) {
      span.end((error as { code?: "internal_error" }).code ?? "internal_error")
      throw failure(error, span.context.traceId, fl.isHostError)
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
  // Each question's number. An answer older than the one shown, or from another machine, is dropped.
  let asked = 0
  let shown = 0

  async function refresh() {
    const id = link.selectedId.value
    if (!id) return
    const turn = ++asked
    const late = () => id !== link.selectedId.value || turn < shown
    loading.value = true
    try {
      const { result } = await link.request<{ sessions: SessionItem[], cachedAt: number }>(id, "sessions.list", { limit: 200 })
      if (late()) return
      shown = turn
      sessions.value = result.sessions
      cachedAt.value = result.cachedAt
      error.value = null
    } catch (failure) {
      if (late()) return
      shown = turn
      error.value = failure as LinkFailure
    } finally {
      if (turn === asked) loading.value = false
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
