import { useLocalStorage } from "@vueuse/core"
import { claudeModels, modelFamily } from "../../packages/teleproxy/src/claude-fallback"
import { codexPickerFamily } from "../../shared/model-settings"
import type { Machine } from "../../shared/workspace"
import type { ModelUsageSummary } from "../../shared/usage-view"

const versionOrder = new Intl.Collator("en", { numeric: true })

export function useModelChoices(workspaceId: string, machines: () => Machine[]) {
  const versions = useLocalStorage<Record<string, string>>("everyplace:versions:" + workspaceId, {})
  const hidden = useLocalStorage<string[]>("everyplace:hidden-models:" + workspaceId, [])
  const { data: session } = useEveryplaceSession()
  const { data } = useLazyFetch<ModelUsageSummary>(`/api/workspaces/${workspaceId}/usage`, {
    query: { summary: "models" },
    server: false,
    deep: false,
    immediate: session.value?.user?.views.includes("usage") === true,
  })
  const groups = computed(() => {
    const ids = new Set<string>(Object.values(claudeModels))
    for (const machine of machines()) for (const model of machine.modelReport?.models ?? []) ids.add(model.slug)
    for (const name of data.value?.models ?? []) ids.add(name)
    return [
      { name: "Anthropic", icon: "i-simple-icons-claude", provider: "claudeAgent", prefix: "claude-" },
      { name: "OpenAI", icon: "i-simple-icons-openai", provider: "codex", prefix: "gpt-" },
    ].flatMap(group => {
      const byFamily = new Map<string, string[]>()
      for (const id of ids) {
        if (!id.startsWith(group.prefix)) continue
        const family = group.provider === "codex" ? codexPickerFamily(id) : modelFamily(id)
        if (!family) continue
        if (!byFamily.has(family)) byFamily.set(family, [])
        byFamily.get(family)!.push(id)
      }
      const models = [...byFamily].map(([family, options]) => {
        options.sort((a, b) => versionOrder.compare(b, a))
        const key = family === "GPT" ? "gpt" : group.prefix + family
        const pin = versions.value[key]
        const selected = pin && (group.provider !== "codex" || codexPickerFamily(pin) === family) ? pin : undefined
        return { key, name: family[0]!.toUpperCase() + family.slice(1), options, selected, id: selected ?? options[0]!, show: !hidden.value.includes(key) }
      })
      return models.length ? [{ ...group, models }] : []
    })
  })
  function toggle(key: string) {
    hidden.value = hidden.value.includes(key) ? hidden.value.filter(id => id !== key) : [...hidden.value, key]
  }
  return { groups, toggle, versions }
}
