import type { WorkspaceDetail } from "../../shared/workspace"
import { computerColors } from "../utils/computer"

const scopeKey: InjectionKey<Ref<string>> = Symbol("computer scope")
const colorsKey: InjectionKey<Ref<Map<string, string>>> = Symbol("computer colors")

export function provideComputerScope(workspace: Ref<WorkspaceDetail | null>) {
  const id = ref("")
  provide(scopeKey, id)
  provide(colorsKey, computed(() => computerColors(workspace.value?.machines ?? [])))
  watch(workspace, current => {
    if (!current?.machines.some(machine => machine.id === id.value)) id.value = ""
  })
  return id
}

export function useComputerScope() {
  return inject(scopeKey)!
}

/** Colors come from the whole workspace, so a filtered list keeps them. */
export function useComputerColor() {
  const colors = inject(colorsKey)!
  return (id: string) => colors.value.get(id)
}

export function useScopedMachines(workspace: () => WorkspaceDetail) {
  const scope = useComputerScope()
  return computed(() => workspace().machines.filter(m => !scope.value || m.id === scope.value))
}
