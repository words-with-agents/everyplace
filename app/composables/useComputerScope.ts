import type { WorkspaceDetail } from "../../shared/workspace"
import { computerColors } from "../utils/computer"

type ColorMachine = Pick<WorkspaceDetail["machines"][number], "id" | "icon">

const scopeKey: InjectionKey<Ref<string>> = Symbol("computer scope")
const colorsKey: InjectionKey<Ref<Map<string, string>>> = Symbol("computer colors")

export function provideComputerScope(workspace: Ref<WorkspaceDetail | null>) {
  const id = ref("")
  const colorSpecs = computed<readonly ColorMachine[]>(previous => {
    const machines = workspace.value?.machines ?? []
    if (
      previous
      && previous.length === machines.length
      && previous.every((entry, index) => {
        const machine = machines[index]
        return machine !== undefined && entry.id === machine.id && entry.icon === machine.icon
      })
    ) return previous
    return machines.map(machine => ({ id: machine.id, icon: machine.icon }))
  })
  provide(scopeKey, id)
  provide(colorsKey, computed(() => computerColors(colorSpecs.value)))
  watch(workspace, current => {
    if (id.value && !current?.machines.some(machine => machine.id === id.value)) id.value = ""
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
