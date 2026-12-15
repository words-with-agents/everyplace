import type { WorkspaceDetail } from "../components/Workspace.vue"

const scopeKey: InjectionKey<Ref<string>> = Symbol("computer scope")

export function provideComputerScope(workspace: Ref<WorkspaceDetail | null>) {
  const id = ref("")
  provide(scopeKey, id)
  watch(workspace, current => {
    if (!current?.machines.some(machine => machine.id === id.value)) id.value = ""
  })
  return id
}

export function useComputerScope() {
  return inject(scopeKey)!
}

export function useScopedMachines(workspace: () => WorkspaceDetail) {
  const scope = useComputerScope()
  return computed(() => workspace().machines.filter(m => !scope.value || m.id === scope.value))
}
