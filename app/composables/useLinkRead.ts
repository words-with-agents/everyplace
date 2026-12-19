import { useDocumentVisibility, useIntervalFn, useLocalStorage } from "@vueuse/core"
import { computerLinks, type LinkAnswer } from "../utils/link-sessions"
import type { LinkFailure } from "./useLinkMachines"

// The latest answer of each pairing, per method, shared by every component that reads it.
const answers = new Map<string, Map<string, LinkAnswer>>()
function answersOf(method: string) {
  if (!answers.has(method)) answers.set(method, shallowReactive(new Map()))
  return answers.get(method)!
}

/**
 * Reads one link method from every open pairing of this browser, again every `every` ms while the page is visible,
 * and says how each of this workspace's computers is reached. Nothing is kept on the server.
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

  const openIds = computed(() => link.machines.value.filter(m => m.status.state === "open").map(m => m.id))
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
    if (busy || !link.ready.value) return
    busy = true
    status.value = "pending"
    const errors: LinkFailure[] = []
    await Promise.all(openIds.value.map(async (id) => {
      try {
        const { result } = await link.request<T>(id, method, options.params?.() ?? {})
        results.set(id, result)
        paired.value = { ...paired.value, [id]: result.computers }
      } catch (error) {
        errors.push(error as LinkFailure)
      }
    }))
    failures.value = errors
    loaded.value = true
    status.value = errors.length ? "error" : "success"
    busy = false
  }

  onMounted(() => void link.load())
  watch([link.ready, openIds], () => void refresh(), { immediate: true })
  if (options.poll !== false) {
    const visibility = useDocumentVisibility()
    useIntervalFn(() => { if (visibility.value === "visible") void refresh() }, options.every)
    watch(visibility, () => { if (visibility.value === "visible") void refresh() })
  }

  return { link, live, links, loaded, failures, status, refresh }
}
