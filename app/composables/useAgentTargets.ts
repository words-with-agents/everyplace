import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import type { Agent } from "../../shared/agents"
import { online } from "../utils/computer"
import type { Item, Machine, WorkspaceDetail } from "../../shared/workspace"

interface Change {
  enabled: boolean
  revision?: number
}

function memoizeMachineTargets(
  machines: () => Machine[],
  pick: (machine: Machine) => Machine["exclusions"],
) {
  let prevIds: string[] = []
  let prevLists: Machine["exclusions"][] = []
  let prevMap = new Map<string, Set<string>>()
  const sets = new WeakMap<Machine["exclusions"], Set<string>>()
  return computed(() => {
    const list = machines()
    if (list.length === prevIds.length && list.every((machine, i) => machine.id === prevIds[i] && pick(machine) === prevLists[i])) {
      return prevMap
    }
    const next = new Map<string, Set<string>>()
    const nextIds: string[] = []
    const nextLists: Machine["exclusions"][] = []
    for (let i = 0; i < list.length; i++) {
      const machine = list[i]!
      const entries = pick(machine)
      nextIds.push(machine.id)
      nextLists.push(entries)
      let set = sets.get(entries)
      if (!set) {
        set = new Set(entries.map(e => `${e.itemId}\0${e.agent}`))
        sets.set(entries, set)
      }
      next.set(machine.id, set)
    }
    prevIds = nextIds
    prevLists = nextLists
    prevMap = next
    return next
  })
}

/** Which agents on each computer receive a skill or connection, with changes shown before the computer syncs. */
export function useAgentTargets(workspace: () => WorkspaceDetail, refresh: () => void) {
  const toast = useToast()
  const now = useClock(15_000)
  const changes = reactive(new Map<string, Change>())
  const key = (machine: Machine | undefined, item: Item, agent: Agent) => `${machine?.id ?? "default"}:${item.id}:${agent}`
  const revision = computed(() => workspace().revision)

  const exclusions = memoizeMachineTargets(() => workspace().machines, machine => machine.exclusions)
  const overrides = memoizeMachineTargets(() => workspace().machines, machine => machine.overrides)

  const supported = (machine: Machine, items: Item[]) => items.every(item => item.kind === "connection"
    ? machine.connectionTargets
    : machine.skillTargets && (machine.skillFiles || !(item.filePaths ?? Object.keys(item.files ?? {})).length))
  const value = (machine: Machine | undefined, item: Item, agent: Agent) => {
    const change = changes.get(key(machine, item, agent))
    if (change && (change.revision === undefined || revision.value < change.revision)) return change.enabled
    if (!machine) return (agent === "codex" || agent === "claude" ? item.targetDefaults?.[agent] : undefined) ?? !item.optIn
    return !exclusions.value.get(machine.id)?.has(`${item.id}\0${agent}`)
  }
  const enabled = (machine: Machine | undefined, items: Item[], agent: Agent) => items.every(item => value(machine, item, agent))
  const mixed = (machine: Machine | undefined, items: Item[], agent: Agent) =>
    !enabled(machine, items, agent) && items.some(item => value(machine, item, agent))
  const overridden = (machine: Machine, items: Item[], agent: Agent) => {
    const set = overrides.value.get(machine.id)
    return !!set && items.some(item => set.has(`${item.id}\0${agent}`))
  }
  const saving = (machine: Machine | undefined, items: Item[], agent: Agent) => items.some(item => {
    const change = changes.get(key(machine, item, agent))
    return change && change.revision === undefined
  })

  async function set(machine: Machine | undefined, items: Item[], agent: Agent, next: boolean | null) {
    const path = `/api/workspaces/${workspace().id}`
    const pending = items.map(item => {
      const change = reactive<Change>({ enabled: next ?? value(undefined, item, agent) })
      changes.set(key(machine, item, agent), change)
      return change
    })
    try {
      if (machine) {
        const results = await Promise.allSettled(items.map(async (item, i) => {
          const { revision } = await $fetch<{ revision: number }>(`${path}/machines/${machine.id}/skills`, {
            method: "POST", body: { itemId: item.id, agent, enabled: next },
          })
          pending[i]!.revision = revision
        }))
        const refused = results.find(r => r.status === "rejected")
        if (refused) throw refused.reason
      } else {
        const { revision } = await $fetch<{ revision: number }>(`${path}/targets`, {
          method: "POST", body: { itemIds: items.map(item => item.id), agent, enabled: next },
        })
        for (const change of pending) change.revision = revision
      }
    } catch (error) {
      items.forEach(item => changes.delete(key(machine, item, agent)))
      toast.add({ title: "Couldn't save the computer settings", description: problemText(error), color: "error" })
    }
    refresh()
  }

  watch(revision, current => {
    for (const [id, change] of changes) if (change.revision !== undefined && change.revision <= current) changes.delete(id)
  })

  const behind = computed(() => {
    const { machines, revision: current } = workspace()
    return machines.some(machine => !machine.conflict && machine.revision < current)
  })
  const pending = computed(() => {
    const { machines, revision: current } = workspace()
    return machines.some(machine => !machine.conflict && machine.revision < current && online(machine, now.value))
  })
  const visibility = typeof useDocumentVisibility === "function" ? useDocumentVisibility() : null
  const { pause, resume } = useIntervalFn(refresh, 2500, { immediate: false })
  let pausedWhilePending = false

  watchEffect(() => {
    if (!behind.value) pausedWhilePending = false
    if (!pending.value) {
      pause()
      return
    }
    if (!visibility || visibility.value === "visible") {
      if (!import.meta.server) resume()
    } else {
      pausedWhilePending = true
      pause()
    }
  })

  if (visibility) {
    watch(visibility, (state, prev) => {
      if (state === "visible" && prev === "hidden" && (pausedWhilePending || pending.value || changes.size > 0)) {
        pausedWhilePending = false
        refresh()
      }
    })
  }

  return { supported, enabled, mixed, overridden, saving, set }
}

export type AgentTargets = ReturnType<typeof useAgentTargets>
