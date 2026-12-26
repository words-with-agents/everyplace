<script setup lang="ts">
import type { ComputerAction } from "../../utils/link-sessions"

const props = defineProps<{ rows: ComputerAction[]; now?: number; partial: boolean }>()
const clock = props.now === undefined ? useClock(30_000) : null
const currentNow = computed(() => props.now ?? clock?.value.getTime() ?? Date.now())
const hour = 3600000
const chart = computed(() => {
  const now = currentNow.value
  const bins = Array.from({ length: 24 }, () => ({ total: 0, failed: 0, ok: 0 }))
  for (const row of props.rows) {
    const bin = bins[23 - Math.floor((now - row.at) / hour)]
    if (!bin) continue
    bin.total++
    if (row.outcome === "failed") bin.failed++
    if (row.outcome === "ok") bin.ok++
  }
  const failed = bins.reduce((n, b) => n + b.failed, 0)
  const done = bins.reduce((n, b) => n + b.ok, 0) + failed
  return { bins, peak: Math.max(1, ...bins.map(b => b.total)), failed, done }
})
</script>

<template>
  <div class="space-y-1 text-xs text-muted tabular-nums">
    <div class="flex h-20 items-end gap-1">
      <span v-for="(b, index) in chart.bins" :key="index" class="min-h-px flex-1 overflow-hidden rounded-xs bg-success/65"
        :style="{ height: b.total / chart.peak * 100 + '%' }" :title="(24 - index) + 'h ago · ' + b.total + ' actions · ' + b.failed + ' failed'">
        <span class="block bg-action" :style="{ height: b.failed / (b.total || 1) * 100 + '%' }" />
      </span>
    </div>
    <div class="flex justify-between"><span>24h ago</span><span>now</span></div>
    <p>{{ chart.done ? Math.round((1 - chart.failed / chart.done) * 100) + '% succeeded · ' + chart.failed + ' failed' : 'No completed actions' }}{{ partial ? ' · partial data' : '' }}</p>
  </div>
</template>
