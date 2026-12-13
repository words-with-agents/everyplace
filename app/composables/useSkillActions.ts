import type { SkillAction } from "../../shared/skill-releases"

export function useSkillActions(workspaceId: string) {
  const pending = ref<SkillAction["action"]>()
  const error = ref("")
  async function run<T = { itemId?: string }>(body: SkillAction) {
    if (pending.value) return
    pending.value = body.action
    error.value = ""
    try {
      return await $fetch<T>(`/api/workspaces/${workspaceId}/skills`, { method: "POST", body })
    } catch (cause) {
      const message = (cause as { data?: { message?: string } }).data?.message
      error.value = message || "Couldn’t complete that request. Try again."
    } finally {
      pending.value = undefined
    }
  }
  return { run, pending, error }
}
