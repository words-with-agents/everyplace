import { useIntervalFn } from "@vueuse/core"
import type { Agent } from "../../shared/agents"
import { online } from "../utils/computer"
import type { Item, Machine, WorkspaceDetail } from "../components/Workspace.vue"

interface Change {
  enabled: boolean
  revision?: number
}

/** Which agents on each computer receive a skill or connection, with changes shown before the computer syncs. */
export function useAgentTargets(workspace: () => WorkspaceDetail, refresh: () => void) {
  const toast = useToast()
  const now = useClock(15_000)
  const changes = reactive(new Map<string, Change>())
  const key = (machine: Machine, item: Item, agent: Agent) => `${machine.id}:${item.id}:${agent}`

  const supported = (machine: Machine, items: Item[]) => items.every(item => item.kind === "connection"
    ? machine.connectionTargets
    : machine.skillTargets && (machine.skillFiles || !Object.keys(item.files ?? {}).length))
  const enabled = (machine: Machine, items: Item[], agent: Agent) => items.every(item => {
    const change = changes.get(key(machine, item, agent))
    if (change && (change.revision === undefined || workspace().revision < change.revision)) return change.enabled
    return !machine.exclusions.some(e => e.itemId === item.id && e.agent === agent)
  })
  const saving = (machine: Machine, items: Item[], agent: Agent) => items.some(item => {
    const change = changes.get(key(machine, item, agent))
    return change && change.revision === undefined
  })

  async function set(machine: Machine, items: Item[], agent: Agent, value: boolean) {
    try {
      await Promise.all(items.map(async item => {
        const id = key(machine, item, agent)
        changes.set(id, { enabled: value })
        const { revision } = await $fetch<{ revision: number }>(`/api/workspaces/${workspace().id}/machines/${machine.id}/skills`, {
          method: "POST", body: { itemId: item.id, agent, enabled: value },
        })
        changes.get(id)!.revision = revision
      }))
    } catch {
      items.forEach(item => changes.delete(key(machine, item, agent)))
      toast.add({ title: "Couldn't save the computer settings", description: "Try again in a moment.", color: "error" })
    }
    refresh()
  }

  watch(() => workspace().revision, revision => {
    for (const [id, change] of changes) if (change.revision !== undefined && change.revision <= revision) changes.delete(id)
  })

  const { pause, resume } = useIntervalFn(refresh, 2500, { immediate: false })
  watchEffect(() => {
    const { machines, revision } = workspace()
    if (machines.some(machine => !machine.conflict && machine.revision < revision && online(machine, now.value))) resume()
    else pause()
  })

  return { supported, enabled, saving, set }
}
