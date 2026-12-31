import { useDocumentVisibility, useIntervalFn, useLocalStorage } from "@vueuse/core"
import { readLink } from "../utils/link-activity"
import { computerLinks, type LinkAnswer } from "../utils/link-sessions"
import type { LinkFailure } from "./useLinkMachines"

interface ReadState {
  answers: Map<string, LinkAnswer>
  inFlight?: Promise<void>
  inFlightId: number
  inFlightHostKey?: string
  fetchedAt: number
  hostKey: string
  errors: LinkFailure[]
}

let nextRunId = 0

// Shared in-flight promise and freshness per (method + params) key so concurrent mounts or visibility returns coalesce.
const reads = new Map<string, ReadState>()

function readStateOf(key: string): ReadState {
  let state = reads.get(key)
  if (!state) {
    state = { answers: shallowReactive(new Map()), inFlightId: 0, fetchedAt: 0, hostKey: "", errors: [] }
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
  const failures = ref<LinkFailure[]>([])
  const status = ref<"idle" | "pending" | "success" | "error">("idle")
  const ttl = Math.min(options.every / 2, 2000)

  const hosts = computed(() => link.machines.value.filter(m => m.status.state === "open" && m.scopes.includes("read")))
  const openIds = computed(() => hosts.value.map(m => m.id))
  const openKey = computed(() => JSON.stringify(openIds.value))
  /** The answer of each open pairing, by pairing id. */
  const live = computed(() => openIds.value.flatMap((id) => {
    const answer = results.value.get(id)
    return answer ? [{ id, answer }] : []
  }))
  const links = computed(() => computerLinks(machineIds(), link.machines.value.map(m => ({
    computers: results.value.get(m.id)?.computers ?? paired.value[m.id] ?? [],
    open: m.status.state === "open" && results.value.has(m.id),
  }))))

  async function runRefresh(force: boolean): Promise<void> {
    if (!link.ready.value) return
    const params = options.params?.()
    const key = readKey(method, params)
    const state = readStateOf(key)
    const currentHosts = hosts.value
    const currentHostKey = openKey.value

    if (force) {
      state.fetchedAt = 0
    } else if (state.hostKey === currentHostKey && state.fetchedAt > 0 && Date.now() - state.fetchedAt < ttl) {
      failures.value = state.errors
      loaded.value = true
      status.value = state.errors.length ? "error" : "success"
      return
    }

    if (state.inFlight && state.inFlightHostKey === currentHostKey) {
      status.value = "pending"
      const joinedId = state.inFlightId
      await state.inFlight
      if (key !== activeKey.value || currentHostKey !== openKey.value) return
      // Only the first forced waiter starts a trailing read. Others join that newer run.
      if (force || joinedId !== state.inFlightId) return runRefresh(force && joinedId === state.inFlightId)
      failures.value = state.errors
      loaded.value = true
      status.value = state.errors.length ? "error" : "success"
      return
    }

    status.value = "pending"
    const runId = ++nextRunId
    state.inFlightId = runId
    state.inFlightHostKey = currentHostKey
    const run = (async () => {
      const errors: LinkFailure[] = []
      try {
        await readLink<T>(link.request, currentHosts, method, params, ({ id, result, error }) => {
          if (state.inFlightId !== runId) return
          if (result) {
            const known = state.answers.get(id) as T | undefined
            if (!known || !sameComputers(known.computers, result.computers) || !options.same?.(known, result)) state.answers.set(id, result)
            if (!sameComputers(paired.value[id], result.computers)) {
              paired.value = { ...paired.value, [id]: result.computers }
            }
          } else {
            state.answers.delete(id)
            errors.push(toLinkFailure(error))
          }
        })
        if (state.inFlightId === runId) {
          state.errors = errors
          state.fetchedAt = Date.now()
          state.hostKey = currentHostKey
        }
      } finally {
        if (state.inFlightId === runId) {
          state.inFlight = undefined
          state.inFlightHostKey = undefined
        }
      }
    })()

    state.inFlight = run
    await run
    if (state.inFlightId !== runId || key !== activeKey.value || currentHostKey !== openKey.value) return
    failures.value = state.errors
    loaded.value = true
    status.value = state.errors.length ? "error" : "success"
  }

  function refresh(opts?: { force?: boolean }) {
    return runRefresh(opts?.force ?? true)
  }

  onMounted(() => void link.load())
  // Only changes in open IDs need a new read.
  watch([link.ready, openKey], ([, nextHostKey], prev) => {
    if (prev?.[1] !== undefined && prev[1] !== nextHostKey) {
      readStateOf(readKey(method, options.params?.())).fetchedAt = 0
    }
    void runRefresh(false)
  }, { immediate: true })
  if (options.poll !== false) {
    const visibility = useDocumentVisibility()
    const interval = useIntervalFn(() => { void runRefresh(false) }, options.every, { immediate: false })
    watch(visibility, (state, prev) => {
      if (state === "visible") {
        interval?.resume()
        if (prev === "hidden") void runRefresh(false)
      } else {
        interval?.pause()
      }
    }, { immediate: true })
  }

  return { link, hosts, live, links, loaded: computed(() => loaded.value || live.value.length > 0), failures, status, refresh }
}
