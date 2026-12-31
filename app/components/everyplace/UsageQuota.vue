<script setup lang="ts">
import { remainingTime, type ProxyAccount } from "../../../shared/teleproxy-quota"
import { PROVIDER_ORDER, PROVIDERS, type UsageProvider } from "../../../shared/usage-cost"
import type { WorkspaceDetail } from "../../../shared/workspace"
import { visibleLimit, weeklyQuota } from "../../utils/quota-window"
import LoadError from "./LoadError.vue"
import TeleproxyLimits from "./TeleproxyLimits.vue"

type Account = ProxyAccount & { provider: UsageProvider }
const props = defineProps<{ workspace: WorkspaceDetail; hidden: UsageProvider[]; refreshKey: number }>()
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const { data, error, status, refresh } = useLazyFetch(`/api/workspaces/${props.workspace.id}/teleproxy` as const, { server: false, deep: false, watch: [() => primary.value?.id, () => props.refreshKey] })
const clock = useClock(10_000)
const now = computed(() => clock.value.getTime())
const order = (a: Account) => PROVIDER_ORDER.indexOf(a.provider)
const reported = computed(() => (data.value?.report?.machineId === primary.value?.id ? data.value?.report?.accounts ?? [] : [])
  .filter((a): a is Account => PROVIDER_ORDER.includes(a.provider as UsageProvider)))
const accounts = computed(() => reported.value.filter(account => !props.hidden.includes(account.provider))
  .toSorted((a, b) => order(a) - order(b))
  .map(account => {
    const { message } = weeklyQuota(account, now.value)
    const limit = visibleLimit(account, account.week, now.value) ? account.week : null
    return { account, limit, message: account.state === "paused" ? "Unavailable" : message }
  }))
// Accounts with no weekly quota left share one row until it is opened.
const spent = computed(() => accounts.value.filter(({ limit }) => limit?.left === 0))
const grouped = computed(() => spent.value.length > 1)
const expanded = ref(false)
const items = computed(() => (grouped.value ? [...accounts.value.filter(({ limit }) => limit?.left !== 0), "spent" as const, ...(expanded.value ? spent.value : [])] : accounts.value))
const firstRenewal = computed(() => Math.min(...spent.value.map(({ limit }) => limit?.renews ?? Infinity)))
const renewal = (renews?: number | null) => (renews != null && Number.isFinite(renews) ? remainingTime(renews, now.value) : "–")
const detailId = ref<string>()
const detail = computed(() => reported.value.find(account => account.id === detailId.value))
const row = "grid w-full grid-cols-[minmax(0,1fr)_4rem_2.75rem_4.5rem] items-center gap-3 py-2.5 text-left text-sm tabular-nums hover:bg-elevated sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_3rem_5rem]"
</script>

<template>
  <section class="flex flex-col gap-2" aria-labelledby="usage-quota">
    <h2 id="usage-quota" class="flex items-baseline gap-2 text-lg font-semibold">
      Weekly quota<span v-if="primary" class="text-xs font-normal text-muted">from {{ primary.name }}</span>
    </h2>
    <p v-if="!primary" class="text-sm text-muted">Pair a computer to see limits.</p>
    <LoadError v-else-if="error" title="Account limits unavailable" label="Retry limits" :loading="status === 'pending'" @retry="refresh()" />
    <UiSkeleton v-else-if="!data" class="h-20 w-full max-w-3xl" aria-label="Loading limits" />
    <p v-else-if="!reported.length" class="text-sm text-muted">No limits reported yet. Run Teleproxy on {{ primary.name }} to see account limits.</p>
    <p v-else-if="!accounts.length" class="text-sm text-muted">No accounts match your filters. Select All providers to see reported limits.</p>
    <ul v-else class="max-w-3xl divide-y divide-default">
      <li v-for="item in items" :key="item === 'spent' ? item : item.account.id">
        <button v-if="item === 'spent'" type="button" :class="row" :aria-expanded="expanded" @click="expanded = !expanded">
          <span class="flex min-w-0 items-center gap-2 text-highlighted"><UiIcon name="i-lucide-chevron-right" class="size-3.5 shrink-0 transition-transform" :class="expanded && 'rotate-90'" /><span class="truncate">{{ spent.length }} accounts out of quota</span></span>
          <span class="h-1 rounded-full bg-accented" aria-hidden="true" />
          <span class="text-right">0%</span>
          <span class="inline-flex items-center gap-1.5 text-xs text-muted"><UiIcon name="i-lucide-rotate-cw" class="size-3" /><span class="sr-only">First renews in</span>{{ renewal(firstRenewal) }}</span>
        </button>
        <button v-else type="button" :class="row" aria-haspopup="dialog" @click="detailId = item.account.id">
          <span class="flex min-w-0 items-center gap-2 text-highlighted"><UiIcon :name="PROVIDERS[item.account.provider].icon" class="size-3.5 shrink-0" /><span class="truncate">{{ item.account.name }}</span></span>
          <span class="h-1 overflow-hidden rounded-full bg-accented" aria-hidden="true"><span class="block h-full bg-inverted" :style="{ width: `${item.limit?.left ?? 0}%` }" /></span>
          <template v-if="item.limit">
            <span class="text-right">{{ item.limit.left }}%</span>
            <span class="inline-flex items-center gap-1.5 text-xs text-muted"><UiIcon name="i-lucide-rotate-cw" class="size-3" /><span class="sr-only">Renews in</span>{{ renewal(item.limit.renews) }}</span>
          </template>
          <span v-else class="col-span-2 text-right text-xs text-muted">{{ item.message }}</span>
        </button>
      </li>
    </ul>
    <LazyUiModal v-if="detail" :open="!!detail" :title="detail.name" :description="PROVIDERS[detail.provider].label" @update:open="detailId = undefined">
      <template #body><TeleproxyLimits :account="detail" :now="now" /></template>
    </LazyUiModal>
  </section>
</template>
