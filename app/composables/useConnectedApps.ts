import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import type { ConnectedApp } from "../utils/connected-apps"
import { failureWords } from "../utils/link-status"
import type { LinkFailure, MachineView } from "./useLinkMachines"

type Setting = "enabled" | "starts"
const REFRESH_MS = 30_000

/**
 * The apps one paired computer is connected to, read and changed over its link. The settings live on that computer:
 * nothing here goes to the Everyplace server. The last list read stays while the computer is offline.
 */
export function useConnectedApps(machine: () => MachineView) {
  const { request } = useLinkMachines()
  const apps = shallowRef<ConnectedApp[] | null>(null)
  const failure = ref<LinkFailure | null>(null)
  const errors = ref<Record<string, string>>({})
  const allowed = computed(() => machine().scopes.includes("drop"))
  const online = computed(() => machine().status.state === "open")
  // The newest change per app. An older answer that lands after it is dropped.
  const latest = new Map<string, number>()
  // Counted when a change starts and ends. A list asked before either is dropped.
  let changes = 0
  let pendingSettings = 0
  let asked = 0
  let shown = 0
  let lastRefreshedAt = 0

  async function refresh() {
    if (!allowed.value || !online.value) return
    lastRefreshedAt = Date.now()
    const seen = changes
    const turn = ++asked
    const late = () => pendingSettings > 0 || seen !== changes || turn < shown
    try {
      const { result } = await request<{ apps: ConnectedApp[] }>(machine().id, "connect.status", {})
      if (late()) return
      shown = turn
      apps.value = result.apps
      failure.value = null
    } catch (error) {
      if (late()) return
      shown = turn
      failure.value = error as LinkFailure
    }
  }

  const find = (origin: string) => apps.value?.find(app => app.origin === origin)
  const replace = (next: ConnectedApp) => { apps.value = apps.value?.map(app => app.origin === next.origin ? next : app) ?? null }
  const note = (origin: string, words: string) => { errors.value = { ...errors.value, [origin]: words } }
  const why = (error: unknown) => failureWords((error as LinkFailure).code ?? "internal_error", (error as LinkFailure).message)

  /** Moves the switch at once, and back if the computer refuses or does not answer. */
  async function set(origin: string, setting: Setting, value: boolean) {
    const before = find(origin)
    if (!before) return
    changes++
    pendingSettings++
    const turn = (latest.get(origin) ?? 0) + 1
    latest.set(origin, turn)
    note(origin, "")
    replace({ ...before, [setting]: value })
    try {
      const { result } = await request<ConnectedApp>(machine().id, "connect.set", { origin, [setting]: value })
      if (latest.get(origin) === turn) replace(result)
    } catch (error) {
      const now = find(origin)
      if (now && latest.get(origin) === turn) replace({ ...now, [setting]: before[setting] })
      note(origin, `Couldn't update that setting. ${why(error)}`)
    } finally {
      pendingSettings--
      changes++
    }
  }

  async function disconnect(origin: string) {
    changes++
    note(origin, "")
    try {
      await request(machine().id, "connect.disconnect", { origin })
      apps.value = apps.value?.filter(app => app.origin !== origin) ?? null
    } catch (error) {
      note(origin, `Couldn't disconnect. ${why(error)}`)
    } finally {
      changes++
    }
  }

  const visibility = typeof useDocumentVisibility === "function" ? useDocumentVisibility() : null
  const interval = useIntervalFn(refresh, REFRESH_MS, { immediate: false })
  const active = computed(() => allowed.value && online.value && (!visibility || visibility.value === "visible"))

  watch([online, allowed], () => {
    if (!allowed.value || !online.value) return
    if (!visibility || visibility.value === "visible") void refresh()
    else lastRefreshedAt = 0
  }, { immediate: true })

  watch(active, (shouldPoll) => {
    if (shouldPoll && !import.meta.server) interval?.resume()
    else interval?.pause()
  }, { immediate: true })

  if (visibility) {
    watch(visibility, (state, prev) => {
      if (state === "visible" && prev === "hidden" && allowed.value && online.value && Date.now() - lastRefreshedAt >= REFRESH_MS) {
        void refresh()
      }
    })
  }
  return { apps, failure, errors, allowed, online, refresh, set, disconnect }
}
