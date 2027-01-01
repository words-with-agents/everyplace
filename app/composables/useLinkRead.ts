import { useDocumentVisibility, useIntervalFn, useLocalStorage } from "@vueuse/core"
import { readLink } from "../utils/link-activity"
import { computerLinks, type LinkAnswer } from "../utils/link-sessions"
import type { LinkFailure, MachineView } from "./useLinkMachines"

interface ReadState {
  answers: Map<string, LinkAnswer>
  /** The read under way for each pairing. One that closes loses its entry, so its late answer is ignored. */
  inFlight: Map<string, Promise<boolean>>
  fetchedAt: Map<string, number>
  errors: Map<string, LinkFailure>
}

// Shared reads and freshness per pairing, under each (method + params) key, so concurrent mounts or visibility returns coalesce.
const reads = new Map<string, ReadState>()

function readStateOf(key: string): ReadState {
  let state = reads.get(key)
  if (!state) {
    state = { answers: shallowReactive(new Map()), inFlight: new Map(), fetchedAt: new Map(), errors: shallowReactive(new Map()) }
    reads.set(key, state)
  }
  return state
}

function readKey(method: string, params: object | undefined) {
  return params === undefined ? method : `${method}\0${JSON.stringify(params)}`
}

function sameComputers(a: readonly string[] | undefined, b: readonly string[]) {
  return a !== undefined && a.length === b.length && a.every((id, index) => id === b[index])
}

function toLinkFailure(error: unknown): LinkFailure {
  if (typeof error === "object" && error !== null && "code" in error && "message" in error && typeof error.code === "string" && typeof error.message === "string") {
    return {
      code: error.code,
      message: error.message,
      traceId: "traceId" in error && typeof error.traceId === "string" ? error.traceId : null,
      host: "host" in error && typeof error.host === "boolean" ? error.host : false,
    }
  }
  return { code: "internal_error", message: error instanceof Error ? error.message : String(error), traceId: null, host: false }
}

/**
 * Reads one link method from every open pairing of this browser with read access, again every `every` ms while
 * the page is visible, and says how each of this workspace's computers is reached. Nothing is kept on the server.
 * With `same`, an answer that repeats the last one of its pairing keeps the old object, so nothing recomputes.
 */
export function useLinkRead<T extends LinkAnswer>(method: string, machineIds: () => string[], options: { every: number; poll?: boolean; params?: () => object; same?: (a: T, b: T) => boolean }) {
  const link = useLinkMachines()
  // Which computers each pairing answered for, so a closed connection still says whose it is.
  const paired = useLocalStorage<Record<string, string[]>>("everyplace:link-computers", {})
  const activeKey = computed(() => readKey(method, options.params?.()))
  const results = computed(() => readStateOf(activeKey.value).answers as Map<string, T>)
  const loaded = ref(false)
  const status = ref<"idle" | "pending" | "success" | "error">("idle")
  const ttl = Math.min(options.every / 2, 2000)
  let generation = 0

  const hosts = computed(() => link.machines.value.filter(m => m.status.state === "open" && m.scopes.includes("read")))
  const openIds = computed<string[]>((previous) => {
    const next = hosts.value.map(m => m.id)
    return sameComputers(previous, next) ? previous! : next
  })
  const failures = computed(() => {
    const { errors } = readStateOf(activeKey.value)
    return openIds.value.flatMap(id => errors.get(id) ?? [])
  })
  /** The answer of each open pairing, by pairing id. */
  const live = computed(() => openIds.value.flatMap((id) => {
    const answer = results.value.get(id)
    return answer ? [{ id, answer }] : []
  }))
  const links = computed(() => computerLinks(machineIds(), link.machines.value.map(m => ({
    computers: results.value.get(m.id)?.computers ?? paired.value[m.id] ?? [],
    open: m.status.state === "open" && results.value.has(m.id),
  }))))

  function startRead(state: ReadState, host: MachineView, params: object | undefined) {
    let accepted = false
    const read: Promise<boolean> = readLink<T>(link.request, [host], method, params, ({ id, result, error }) => {
      if (state.inFlight.get(id) !== read) return
      accepted = true
      state.inFlight.delete(id)
      state.fetchedAt.set(id, Date.now())
      if (result) {
        state.errors.delete(id)
        const known = state.answers.get(id) as T | undefined
        if (!known || !sameComputers(known.computers, result.computers) || !options.same?.(known, result)) state.answers.set(id, result)
        if (!sameComputers(paired.value[id], result.computers)) {
          paired.value = { ...paired.value, [id]: result.computers }
        }
      } else {
        state.answers.delete(id)
        state.errors.set(id, toLinkFailure(error))
      }
    }).then(() => accepted)
    state.inFlight.set(host.id, read)
    return read
  }

  /** Waits for the read under way, whose answer may predate the request, then for one newer read shared by all waiters. */
  async function readAfter(busy: Promise<boolean>, state: ReadState, host: MachineView, params: object | undefined) {
    if (!await busy || !openIds.value.includes(host.id)) return false
    return state.inFlight.get(host.id) ?? startRead(state, host, params)
  }

  /** Reads the open pairings without an answer from the last `maxAge` ms. `force` reads all of them. */
  async function runRefresh(force: boolean, maxAge = ttl): Promise<void> {
    if (!link.ready.value) return
    const current = ++generation
    const params = options.params?.()
    const key = readKey(method, params)
    const state = readStateOf(key)
    const open = openIds.value
    const now = Date.now()
    const waits = hosts.value.flatMap((host) => {
      const busy = state.inFlight.get(host.id)
      if (busy) return [force ? readAfter(busy, state, host, params) : busy]
      const fetchedAt = state.fetchedAt.get(host.id)
      if (!force && fetchedAt !== undefined && now - fetchedAt < maxAge) return []
      return [startRead(state, host, params)]
    })
    if (waits.length) {
      status.value = "pending"
      await Promise.all(waits)
      if (current !== generation || key !== activeKey.value || open !== openIds.value) return
    }
    loaded.value = true
    status.value = failures.value.length ? "error" : "success"
  }

  function refresh(opts?: { force?: boolean }) {
    return runRefresh(opts?.force ?? true)
  }

  onMounted(() => void link.load())
  // A pairing that closes forgets its read, so only the ones that just opened have none and are read here.
  watch([link.ready, openIds], ([, open], [wasReady]) => {
    const isOpen = new Set(open)
    for (const { inFlight, fetchedAt, errors } of reads.values()) {
      for (const known of [inFlight, fetchedAt, errors]) {
        for (const id of known.keys()) if (!isOpen.has(id)) known.delete(id)
      }
    }
    void runRefresh(false, wasReady ? Infinity : ttl)
  }, { immediate: true })
  if (options.poll !== false) {
    const visibility = useDocumentVisibility()
    const interval = useIntervalFn(() => { void runRefresh(false) }, options.every, { immediate: false })
    watch(visibility, (state, prev) => {
      if (state === "visible") {
        if (!import.meta.server) interval?.resume()
        if (prev === "hidden") void runRefresh(false)
      } else {
        interval?.pause()
      }
    }, { immediate: true })
  }

  return { link, hosts, live, links, loaded: computed(() => loaded.value || live.value.length > 0), failures, status, refresh }
}
