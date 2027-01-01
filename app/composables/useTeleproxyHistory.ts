import { getCurrentInstance, getCurrentScope, onMounted, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue"
import type { LinkFailure } from "./useLinkMachines"
import { onPrimaryLinkClosed, usePrimaryMachine, type HistoryRead } from "./usePrimaryMachine"

export interface HistoryRow {
  account: string
  at: number
  session: number | null
  week: number | null
  limit: number | null
  credits: number | null
  creditKind: string | null
}

export interface HistoryEvent {
  id: number
  at: number
  account: string
  kind: "credit_granted" | "credit_spent" | "credit_expired" | "window_reset" | "state_changed" | "plan_changed"
  window: "session" | "week" | null
  delta: number | null
  creditKind: string | null
  expiresAt: number | null
  source: "everyplace" | "observed"
}

export interface TeleproxyHistoryOptions {
  events?: boolean
}

/** One account's readings at `from + i * step`, null where there is none. */
interface HistorySeries {
  account: string
  from: number
  step: number
  week: (number | null)[]
  limit?: (number | null)[]
}

interface HistoryCursor {
  after: number
  afterAccount: string
}

type HistoryReadFn = <T = unknown>(reader: string, params?: Record<string, unknown>) => Promise<HistoryRead<T>>

interface CacheEntry<T> {
  value: T
  at: number
  linkId: string
}

interface InFlightEntry<T> {
  promise: Promise<T>
  linkId: string
  readers: Map<symbol, HistoryReadFn>
  aborted: boolean
}

const DAY = 86_400_000
const CACHE_TTL_MS = 60_000
const CACHE_MAX_ENTRIES = 32
const SLICE_CONCURRENCY = 4

function createTtlCache<T>(ttlMs = CACHE_TTL_MS, maxEntries = CACHE_MAX_ENTRIES) {
  const entries = new Map<string, CacheEntry<T>>()

  function get(key: string, now = Date.now()): T | undefined {
    const entry = entries.get(key)
    if (!entry) return undefined
    if (now - entry.at >= ttlMs) {
      entries.delete(key)
      return undefined
    }
    entries.delete(key)
    entries.set(key, entry)
    return entry.value
  }

  function set(key: string, value: T, linkId: string, at = Date.now()) {
    const now = Date.now()
    for (const [k, entry] of entries) {
      if (now - entry.at >= ttlMs) entries.delete(k)
    }
    const previous = entries.get(key)
    if (previous && previous.at > at) return
    entries.delete(key)
    entries.set(key, { value, at, linkId })
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  function invalidateLink(linkId: string) {
    for (const [key, entry] of entries) {
      if (entry.linkId === linkId) entries.delete(key)
    }
  }

  function clear() {
    entries.clear()
  }

  return { get, set, invalidateLink, clear }
}

const rowsCache = createTtlCache<HistoryRow[]>()
const eventsCache = createTtlCache<HistoryEvent[]>()
const inFlightRows = new Map<string, InFlightEntry<HistoryRow[]>>()
const inFlightEvents = new Map<string, InFlightEntry<HistoryEvent[]>>()

function abortInFlightForLink<T>(map: Map<string, InFlightEntry<T>>, linkId: string) {
  for (const [key, entry] of map) {
    if (entry.linkId !== linkId) continue
    entry.aborted = true
    map.delete(key)
  }
}

function invalidateLinkCache(linkId: string) {
  rowsCache.invalidateLink(linkId)
  eventsCache.invalidateLink(linkId)
  abortInFlightForLink(inFlightRows, linkId)
  abortInFlightForLink(inFlightEvents, linkId)
}

onPrimaryLinkClosed(invalidateLinkCache)

export function clearTeleproxyHistoryCache() {
  rowsCache.clear()
  eventsCache.clear()
  for (const entry of inFlightRows.values()) entry.aborted = true
  for (const entry of inFlightEvents.values()) entry.aborted = true
  inFlightRows.clear()
  inFlightEvents.clear()
}

/** Splits an inclusive integer-ms range `[from, to]` into disjoint slices of at most `span` ms. */
export function sliceTimeRange(from: number, to: number, span = DAY): Array<{ from: number, to: number }> {
  if (to <= from || span <= 0 || to - from <= span) return [{ from, to }]
  const slices: Array<{ from: number, to: number }> = []
  let start = from
  while (start < to) {
    const next = start + span
    if (next >= to) {
      slices.push({ from: start, to })
      break
    }
    slices.push({ from: start, to: next - 1 })
    start = next
  }
  return slices
}

function parseCursor(value: unknown): HistoryCursor | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const after = "after" in value ? value.after : undefined
  const afterAccount = "afterAccount" in value ? value.afterAccount : undefined
  if (typeof after === "number" && typeof afterAccount === "string") return { after, afterAccount }
  return undefined
}

function toLinkFailure(failure: unknown): LinkFailure {
  if (typeof failure === "object" && failure !== null) {
    const code = "code" in failure && typeof failure.code === "string" ? failure.code : "internal_error"
    const message = "message" in failure && typeof failure.message === "string" ? failure.message : String(failure)
    const traceId = "traceId" in failure && (typeof failure.traceId === "string" || failure.traceId === null) ? failure.traceId : null
    const host = "host" in failure && typeof failure.host === "boolean" ? failure.host : false
    return { code, message, traceId, host }
  }
  return { code: "internal_error", message: String(failure), traceId: null, host: false }
}

function activeReader<T>(entry: InFlightEntry<T>): HistoryReadFn | undefined {
  if (entry.aborted) return undefined
  return entry.readers.values().next().value
}

async function readSlicePages(
  query: { account: string | undefined, from: number, to: number, resolution: "hour" | "day" },
  entry: InFlightEntry<HistoryRow[]>,
): Promise<HistoryRow[]> {
  const all: HistoryRow[] = []
  let cursor: HistoryCursor | undefined
  do {
    const read = activeReader(entry)
    if (!read) return all
    const page = await read<HistoryRow>("teleproxy.history", { ...query, ...cursor })
    if (entry.aborted) return all
    all.push(...page.rows)
    cursor = parseCursor(page.nextCursor)
  } while (cursor)
  return all
}

/** Every account's weekly and credit-limit readings as chart rows. They carry no session or credits. */
async function readSeriesRows(
  query: { from: number, to: number, resolution: "hour" | "day" },
  entry: InFlightEntry<HistoryRow[]>,
): Promise<HistoryRow[]> {
  const rows: HistoryRow[] = []
  let cursor: object | undefined
  do {
    const read = activeReader(entry)
    if (!read) return rows
    const page = await read<HistorySeries>("teleproxy.series", { ...query, ...cursor })
    for (const { account, from, step, week, limit } of page.rows) {
      for (let i = 0; i < week.length; i++) {
        const row = { account, at: from + i * step, session: null, week: week[i]!, limit: limit?.[i] ?? null, credits: null, creditKind: null }
        // The first slot is always a saved reading. Even without a value, it says when the history starts.
        if (i === 0 || row.week !== null || row.limit !== null) rows.push(row)
      }
    }
    cursor = typeof page.nextCursor === "object" && page.nextCursor ? page.nextCursor : undefined
  } while (cursor)
  // Accounts arrive in order, so equal times keep the account order of `teleproxy.history`.
  return rows.sort((a, b) => a.at - b.at)
}

async function readHistoryRows(
  params: { account: string | undefined, from: number, to: number, days: number, resolution: "hour" | "day", series: boolean },
  entry: InFlightEntry<HistoryRow[]>,
): Promise<HistoryRow[]> {
  if (params.series) {
    try {
      return await readSeriesRows({ from: params.from, to: params.to, resolution: params.resolution }, entry)
    } catch (failure) {
      // An older CLI that did not list its readers.
      if (toLinkFailure(failure).code !== "host:unknown_reader") throw failure
    }
  }

  // Single-account hourly queries hold at most 24 rows/day, so 8-day slices (<=192 rows) fit in one page each.
  const span = params.account ? 8 * DAY : DAY
  const slices = params.resolution === "hour" && params.days >= 2 && params.to - params.from > span
    ? sliceTimeRange(params.from, params.to, span)
    : [{ from: params.from, to: params.to }]

  if (slices.length === 1) {
    const slice = slices[0]!
    return readSlicePages({ account: params.account, from: slice.from, to: slice.to, resolution: params.resolution }, entry)
  }

  const results: HistoryRow[][] = Array.from({ length: slices.length }, () => [])
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(SLICE_CONCURRENCY, slices.length) }, async () => {
    while (!entry.aborted) {
      const index = nextIndex++
      if (index >= slices.length) return
      const slice = slices[index]!
      try {
        results[index] = await readSlicePages(
          { account: params.account, from: slice.from, to: slice.to, resolution: params.resolution },
          entry,
        )
      } catch (failure) {
        entry.aborted = true
        throw failure
      }
    }
  })

  await Promise.all(workers)
  return results.flat()
}

function attachReader<T>(
  inFlight: Map<string, InFlightEntry<T>>,
  key: string,
  entry: InFlightEntry<T>,
  read: HistoryReadFn,
  onCancel: (fn: () => void) => void,
): Promise<T> {
  const token = Symbol()
  entry.readers.set(token, read)
  let released = false
  const release = () => {
    if (released) return
    released = true
    entry.readers.delete(token)
    if (entry.readers.size === 0) {
      entry.aborted = true
      if (inFlight.get(key) === entry) inFlight.delete(key)
    }
  }
  onCancel(release)
  return entry.promise.finally(release)
}

function fetchOrCoalesce<T>(
  cache: ReturnType<typeof createTtlCache<T>>,
  inFlight: Map<string, InFlightEntry<T>>,
  key: string,
  linkId: string,
  bypassCache: boolean,
  read: HistoryReadFn,
  onCancel: (fn: () => void) => void,
  loader: (entry: InFlightEntry<T>) => Promise<T>,
): Promise<T> {
  const existing = !bypassCache ? inFlight.get(key) : undefined
  if (existing && !existing.aborted) return attachReader(inFlight, key, existing, read, onCancel)

  const startedAt = Date.now()
  const entry: InFlightEntry<T> = {
    promise: Promise.resolve().then(() => loader(entry)),
    linkId,
    readers: new Map(),
    aborted: false,
  }
  entry.promise = entry.promise.then(
    (value) => {
      if (inFlight.get(key) === entry) inFlight.delete(key)
      if (!entry.aborted) cache.set(key, value, linkId, startedAt)
      return value
    },
    (failure) => {
      if (inFlight.get(key) === entry) inFlight.delete(key)
      throw failure
    },
  )
  inFlight.set(key, entry)
  return attachReader(inFlight, key, entry, read, onCancel)
}

export function useTeleproxyHistory(
  primaryMachineId: Ref<string | null | undefined>,
  days: Ref<7 | 30>,
  account: Ref<string | undefined>,
  options?: TeleproxyHistoryOptions,
) {
  const includeEvents = options?.events ?? true
  const { status: state, linkId, hasReader, read, load } = usePrimaryMachine(primaryMachineId)
  const rows = shallowRef<HistoryRow[]>([])
  const events = shallowRef<HistoryEvent[]>([])
  const error = ref<LinkFailure | null>(null)

  let generation = 0
  let lastLinkId: string | null = null
  let cancels: Array<() => void> = []

  function cancelActive() {
    const pending = cancels
    cancels = []
    for (const cancel of pending) cancel()
  }

  async function loadHistory(bypassCache: boolean) {
    const current = ++generation
    cancelActive()

    if (state.value !== "ready" || !linkId.value) {
      if (lastLinkId && state.value !== "ready") {
        invalidateLinkCache(lastLinkId)
        lastLinkId = null
      }
      rows.value = []
      events.value = []
      error.value = null
      return
    }

    const id = linkId.value
    lastLinkId = id
    const queryDays = days.value
    const queryAccount = account.value
    // Daily closing balances hide same-day changes in the single-account reset chart.
    const resolution: "hour" | "day" = !queryAccount && queryDays >= 30 ? "day" : "hour"
    const rowsKey = `${id}\0${queryDays}\0${queryAccount ?? ""}\0${resolution}`
    const eventsKey = `${id}\0${queryAccount ?? ""}`

    const cachedRows = bypassCache ? undefined : rowsCache.get(rowsKey)
    const cachedEvents = !includeEvents ? [] : (bypassCache ? undefined : eventsCache.get(eventsKey))

    if (cachedRows !== undefined && cachedEvents !== undefined) {
      rows.value = cachedRows
      events.value = cachedEvents
      error.value = null
      return
    }

    rows.value = cachedRows ?? []
    events.value = cachedEvents ?? []
    error.value = null

    const registerCancel = (fn: () => void) => {
      if (current !== generation) {
        fn()
        return
      }
      cancels.push(fn)
    }

    const to = Date.now()
    const from = to - queryDays * DAY
    const series = !queryAccount && hasReader("teleproxy.series")

    const rowsPromise = cachedRows !== undefined
      ? Promise.resolve(cachedRows)
      : fetchOrCoalesce(rowsCache, inFlightRows, rowsKey, id, bypassCache, read, registerCancel, entry =>
          readHistoryRows({ account: queryAccount, from, to, days: queryDays, resolution, series }, entry))

    const eventsPromise = cachedEvents !== undefined
      ? Promise.resolve(cachedEvents)
      : fetchOrCoalesce(eventsCache, inFlightEvents, eventsKey, id, bypassCache, read, registerCancel, async (entry) => {
          const active = activeReader(entry)
          if (!active) return []
          return (await active<HistoryEvent>("teleproxy.events", { account: queryAccount, limit: 100 })).rows
        })

    try {
      const [history, recent] = await Promise.all([rowsPromise, eventsPromise])
      if (current !== generation) return
      rows.value = history
      events.value = recent
      error.value = null
    } catch (failure) {
      if (current !== generation) return
      error.value = toLinkFailure(failure)
    }
  }

  function refresh() {
    return loadHistory(true)
  }

  if (getCurrentInstance()) onMounted(() => void load())
  if (getCurrentScope()) {
    onScopeDispose(() => {
      generation++
      cancelActive()
    })
  }
  watch([primaryMachineId, linkId, state, days, account], () => void loadHistory(false), { immediate: true })
  return { state, rows, events, error, refresh }
}
