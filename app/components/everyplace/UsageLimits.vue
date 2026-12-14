<script setup lang="ts">
import { remainingTime } from "../../../shared/teleproxy"
import type { ProxyAccount } from "../../../shared/teleproxy"
import { PROVIDERS } from "../../../shared/usage-cost"
import type { UsageProvider } from "../../../shared/usage-cost"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; hidden: UsageProvider[]; refreshKey: number }>()
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const { data, error, status } = useFetch(`/api/workspaces/${props.workspace.id}/teleproxy` as const, { server: false, watch: [() => primary.value?.id, () => props.refreshKey] })
const clock = useClock(10_000)
const now = computed(() => clock.value.getTime())
const accounts = computed(() => data.value?.report?.machineId === primary.value?.id ? data.value?.report?.accounts ?? [] : [])
const groups = computed(() => (Object.keys(PROVIDERS) as UsageProvider[])
  .filter(provider => !props.hidden.includes(provider))
  .map(provider => ({ provider, ...PROVIDERS[provider], accounts: accounts.value.filter(a => a.provider === provider) }))
  .filter(group => group.accounts.length))
const windows = (a: ProxyAccount) => [
  { label: "5-hour", quota: a.session },
  { label: "Weekly", quota: a.week },
  ...a.models.map(model => ({ label: model.name, quota: model })),
].filter(w => w.quota)
const tone = (left: number) => (left <= 10 ? "bg-error" : left <= 30 ? "bg-warning" : "bg-success")
</script>

<template>
  <div class="flex flex-col gap-8">
    <p v-if="!primary" class="text-sm text-muted">Pair a computer to see limits.</p>
    <p v-else-if="status === 'pending' && !data" class="text-sm text-muted" role="status">Loading limits…</p>
    <p v-else-if="error" role="alert" class="text-sm text-error">Couldn't load limits. Try again.</p>
    <p v-else-if="!groups.length" class="text-sm text-muted">No limits reported yet. Run Teleproxy on {{ primary.name }} to see account limits.</p>
    <section v-for="group in groups" :key="group.provider" class="flex flex-col gap-3">
      <h2 class="flex items-center gap-2 text-sm font-medium text-highlighted"><UiIcon :name="group.icon" class="size-4" />{{ group.label }}</h2>
      <div v-for="a in group.accounts" :key="a.id" class="flex flex-col gap-2 rounded-md border border-default p-3">
        <p class="truncate text-sm text-highlighted">{{ a.name }}</p>
        <p v-if="!windows(a).length" class="text-xs text-muted">No quota data.</p>
        <div v-for="w in windows(a)" :key="w.label" class="flex flex-col gap-1">
          <p class="flex items-baseline gap-2 text-xs">
            <span class="truncate text-muted">{{ w.label }}</span>
            <span class="ms-auto shrink-0 font-medium tabular-nums text-highlighted">{{ w.quota!.left }}% left</span>
          </p>
          <div class="h-1.5 overflow-hidden rounded-full bg-accented" role="img" :aria-label="`${w.label}: ${w.quota!.left}% left`">
            <div class="h-full rounded-full" :class="tone(w.quota!.left)" :style="{ width: `${w.quota!.left}%` }" />
          </div>
          <p v-if="w.quota!.renews" class="text-xs text-dimmed tabular-nums">{{ w.quota!.renews > now ? `Resets in ${remainingTime(w.quota!.renews, now)}` : "Awaiting an update" }}</p>
        </div>
      </div>
    </section>
  </div>
</template>
