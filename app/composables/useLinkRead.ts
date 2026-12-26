import { useDocumentVisibility, useIntervalFn, useLocalStorage } from "@vueuse/core"
import { readLink } from "../utils/link-activity"
import { computerLinks, type LinkAnswer } from "../utils/link-sessions"
import type { LinkFailure } from "./useLinkMachines"

// The latest answer of each pairing, per method, shared by every component that reads it.
const answers = new Map<string, Map<string, LinkAnswer>>()
function answersOf(method: string) {
  if (!answers.has(method)) answers.set(method, shallowReactive(new Map()))
  return answers.get(method)!
}

function sameComputers(a: readonly string[] | undefined, b: readonly string[]) {
  return a !== undefined && a.length === b.length && a.every((id, index) => id === b[index])
}

/**
 * Reads one link method from every open pairing of this browser with read access, again every `every` ms while
 * the page is visible, and says how each of this workspace's computers is reached. Nothing is kept on the server.
 */
export function useLinkRead<T extends LinkAnswer>(method: string, machineIds: () => string[], options: { every: number; poll?: boolean; params?: () => object }) {
  const link = useLinkMachines()
  // Which computers each pairing answered for, so a closed connection still says whose it is.
  const paired = useLocalStorage<Record<string, string[]>>("everyplace:link-computers", {})
  const results = answersOf(method) as Map<string, T>
  const loaded = ref(false)
  const failures = ref<LinkFailure[]>([])
  const status = ref<"idle" | "pending" | "success" | "error">("idle")
  let busy = false
  let queued = false

  const hosts = computed(() => link.machines.value.filter(m => m.status.state === "open" && m.scopes.includes("read")))
  const openIds = computed(() => hosts.value.map(m => m.id))
  /** The answer of each open pairing, by pairing id. */
  const live = computed(() => openIds.value.flatMap((id) => {
    const answer = results.get(id)
    return answer ? [{ id, answer }] : []
  }))
  const links = computed(() => computerLinks(machineIds(), link.machines.value.map(m => ({
    computers: results.get(m.id)?.computers ?? paired.value[m.id] ?? [],
    open: m.status.state === "open" && results.has(m.id),
  }))))

  async function refresh() {
    if (!link.ready.value) return
    if (busy) {
      queued = true
      return
    }
    busy = true
    status.value = "pending"
    const errors: LinkFailure[] = []
    await readLink<T>(link.request, hosts.value, method, options.params?.(), ({ id, result, error }) => {
      if (result) {
        results.set(id, result)
        if (!sameComputers(paired.value[id], result.computers)) {
          paired.value = { ...paired.value, [id]: result.computers }
        }
      } else {
        results.delete(id)
        errors.push(error as LinkFailure)
      }
    })
    failures.value = errors
    loaded.value = true
    status.value = errors.length ? "error" : "success"
    busy = false
    if (queued) {
      queued = false
      void refresh()
    }
  }

  onMounted(() => void link.load())
  // Only changes in open IDs need a new read.
  watch([link.ready, () => JSON.stringify(openIds.value)], () => void refresh(), { immediate: true })
  if (options.poll !== false) {
    const visibility = useDocumentVisibility()
    useIntervalFn(() => { if (visibility.value === "visible") void refresh() }, options.every)
    watch(visibility, () => { if (visibility.value === "visible") void refresh() })
  }

  return { link, hosts, live, links, loaded: computed(() => loaded.value || live.value.length > 0), failures, status, refresh }
}
