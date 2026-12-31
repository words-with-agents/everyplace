import type { OrganizationAction } from "../../shared/organizations"
import type { SkillAction } from "../../shared/skill-releases"

type Actions = { skills: SkillAction; organizations: OrganizationAction }

export function useSkillActions<K extends keyof Actions = "skills">(workspaceId: string, endpoint?: K) {
  const pending = shallowRef<Actions[K]["action"]>()
  const error = ref("")
  async function run<T = { itemId?: string }>(body: Actions[K]) {
    if (pending.value) return
    pending.value = body.action
    error.value = ""
    try {
      return await $fetch<T>(`/api/workspaces/${workspaceId}/${endpoint ?? "skills"}`, { method: "POST", body })
    } catch (cause) {
      error.value = problemText(cause)
    } finally {
      pending.value = undefined
    }
  }
  return { run, pending, error }
}
