<script setup lang="ts">
import type { ProxyAccount } from "../../../shared/teleproxy-quota"

const props = defineProps<{ accounts: ProxyAccount[] }>()
defineEmits<{ select: [id: string] }>()
const metric = ref<"Requests" | "Failures">("Requests")
const rows = computed(() => props.accounts.map(account => {
  const values = account.activity.map(bucket => bucket.failed + (metric.value === "Requests" ? bucket.success : 0))
  return { account, values, total: values.reduce((a, b) => a + b, 0) }
}).sort((a, b) => b.total - a.total))
const total = computed(() => rows.value.reduce((sum, row) => sum + row.total, 0))
const buckets = computed(() => {
  const totals = new Map<string, number>()
  for (const { account, values } of rows.value) {
    account.activity.forEach(({ time }, i) => totals.set(time, (totals.get(time) ?? 0) + values[i]!))
  }
  return Array.from(totals, ([time, value]) => ({ time, value }))
})
const peak = computed(() => Math.max(1, ...buckets.value.map(b => b.value)))
</script>

<template>
  <section class="space-y-4 text-sm tabular-nums">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="font-medium">{{ accounts.length === 1 ? 'Account activity' : 'Account usage' }}</h2>
      <div class="everyplace-segment">
        <button v-for="name in (['Requests', 'Failures'] as const)" :key="name" :aria-pressed="metric === name" @click="metric = name">{{ name }}</button>
      </div>
    </div>
    <p v-if="!buckets.length" class="text-muted">Recent request counts are unavailable for these accounts.</p>
    <template v-else>
      <p><strong class="mr-1 text-2xl font-semibold">{{ total.toLocaleString() }}</strong> {{ metric.toLowerCase() }}</p>
      <div class="flex h-36 items-end gap-1 border-b border-default sm:gap-2">
        <UiTooltip v-slot="{ trigger }" v-for="bucket in buckets" :key="bucket.time" :text="`${bucket.time} · ${bucket.value} ${metric.toLowerCase()}`">
          <div v-bind="trigger" class="flex h-full flex-1 items-end" tabindex="0" :aria-label="`${bucket.time} · ${bucket.value} ${metric.toLowerCase()}`">
            <div class="w-full rounded-t-sm bg-quiet" :style="{ height: bucket.value / peak * 100 + '%' }" />
          </div>
        </UiTooltip>
      </div>
      <div class="flex justify-between gap-2 text-xs text-muted">
        <span>{{ buckets[0]?.time.slice(0, 5) }}</span>
        <span>10 min intervals · proxy time</span>
        <span>{{ buckets.at(-1)?.time.slice(-5) }}</span>
      </div>
      <template v-if="accounts.length > 1">
        <h3 class="pt-3 font-medium">By account</h3>
        <div class="divide-y divide-default">
          <button v-for="row in rows" :key="row.account.id" class="grid w-full grid-cols-[minmax(0,1fr)_1fr_4rem] items-center gap-3 py-3 text-left hover:bg-muted" @click="$emit('select', row.account.id)">
            <span class="truncate">{{ row.account.name }}</span>
            <span class="h-1 overflow-hidden rounded-full bg-accented"><span class="block h-full bg-quiet" :style="{ width: row.total / (total || 1) * 100 + '%' }" /></span>
            <span class="text-right">{{ row.values.length ? row.total.toLocaleString() : '—' }}</span>
          </button>
        </div>
      </template>
    </template>
  </section>
</template>
