<script setup lang="ts">
import LoadError from "./LoadError.vue"
import { PROVIDERS } from "../../../shared/usage-cost"
import type { UsageProvider } from "../../../shared/usage-cost"
import type { WorkspaceDetail } from "../Workspace.vue"
import TeleproxyLimits from "./TeleproxyLimits.vue"

const props = defineProps<{ workspace: WorkspaceDetail; hidden: UsageProvider[]; refreshKey: number }>()
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const { data, error, status, refresh } = useFetch(`/api/workspaces/${props.workspace.id}/teleproxy` as const, { server: false, watch: [() => primary.value?.id, () => props.refreshKey] })
const clock = useClock(10_000)
const now = computed(() => clock.value.getTime())
const accounts = computed(() => data.value?.report?.machineId === primary.value?.id ? data.value?.report?.accounts ?? [] : [])
const groups = computed(() => (Object.keys(PROVIDERS) as UsageProvider[])
  .filter(provider => !props.hidden.includes(provider))
  .map(provider => ({ provider, ...PROVIDERS[provider], accounts: accounts.value.filter(a => a.provider === provider) }))
  .filter(group => group.accounts.length))
</script>

<template>
  <div class="flex flex-col gap-8">
    <p v-if="primary" class="text-sm text-muted">Limits from {{ primary.name }} (primary computer)</p>
    <p v-if="!primary" class="text-sm text-muted">Pair a computer to see limits.</p>
    <p v-else-if="status === 'pending' && !data" class="text-sm text-muted" role="status">Loading limits…</p>
    <LoadError v-else-if="error" title="Account limits unavailable" label="Retry limits" :loading="status === 'pending'" @retry="refresh()" />
    <p v-else-if="!groups.length" class="text-sm text-muted">No limits reported yet. Run Teleproxy on {{ primary.name }} to see account limits.</p>
    <section v-for="group in groups" :key="group.provider" class="flex flex-col gap-3">
      <h2 class="flex items-center gap-2 text-sm font-medium text-highlighted"><UiIcon :name="group.icon" class="size-4" />{{ group.label }}</h2>
      <div v-for="a in group.accounts" :key="a.id" class="flex flex-col gap-2 rounded-md border border-default p-3">
        <p class="truncate text-sm text-highlighted">{{ a.name }}</p>
        <TeleproxyLimits :account="a" :now="now" />
      </div>
    </section>
  </div>
</template>
