import { listActivity, type LinkedSession } from "../utils/link-activity"
import { useLinkMachines } from "./useLinkMachines"

export function useLinkActivity(machines: () => { id: string }[]) {
  const link = useLinkMachines()
  const rows = shallowRef<LinkedSession[]>()
  const data = computed(() => {
    const ids = new Set(machines().map(machine => machine.id))
    return rows.value && { sessions: rows.value.filter(row => ids.has(row.machineId)) }
  })
  const error = shallowRef<unknown>()
  const status = ref<"idle" | "pending" | "success" | "error">("idle")
  const hosts = computed(() => link.machines.value.filter(machine =>
    machine.status.state === "open" && machine.scopes.includes("read")))
  let generation = 0
  async function refresh() {
    const current = ++generation
    status.value = "pending"
    try {
      await link.load()
      const sessions = await listActivity(link.request, hosts.value)
      if (current !== generation) return
      rows.value = sessions
      error.value = undefined
      status.value = "success"
    } catch (cause) {
      if (current !== generation) return
      rows.value = undefined
      error.value = cause
      status.value = "error"
    }
  }
  onMounted(refresh)
  watch(() => JSON.stringify(hosts.value.map(host => host.id)), refresh)
  return { data, error, status, refresh }
}
