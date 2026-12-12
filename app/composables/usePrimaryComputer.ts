import type { WorkspaceDetail } from "../components/Workspace.vue"

export function usePrimaryComputer(props: { workspace: WorkspaceDetail; refresh: () => Promise<void> }) {
  const toast = useToast()
  const busy = ref(false)
  async function changePrimary(machineId: string | null) {
    if (busy.value) return
    const previous = props.workspace.primaryMachineId
    busy.value = true
    try {
      await $fetch(`/api/workspaces/${props.workspace.id}/primary`, {
        method: "POST",
        body: { previous, machineId },
      })
    } catch {
      toast.add({ title: "Couldn't change the primary computer", description: "Review the current selection and try again.", color: "error" })
    } finally {
      try {
        await props.refresh()
      } finally {
        busy.value = false
      }
    }
  }
  return { busy, changePrimary }
}
