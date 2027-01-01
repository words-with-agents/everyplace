<script setup lang="ts">
import { errorRate, formatDuration, formatPercent, shortDay, totalTime } from "../../../shared/usage-view"
import type { Ranked, UsageSummary } from "../../../shared/usage-view"

const props = defineProps<{ summary: UsageSummary }>()
const expanded = ref<string[]>([])
const n = (value: number) => value.toLocaleString("en")
const calls = (value: number) => `${n(value)} ${value === 1 ? "call" : "calls"}`
const peak = computed(() => Math.max(0, ...props.summary.days.map(d => d.calls)))
const stats = computed(() => {
  const { totals } = props.summary
  const rate = errorRate(totals.activity)
  return [
    { label: "Sessions", value: n(totals.sessions) },
    { label: "Tool and skill calls", value: n(totals.activity.calls) },
    { label: "Errors", value: formatPercent(rate), note: rate == null ? "" : `${n(totals.activity.errors)} failed` },
    { label: "MCP time", value: formatDuration(totalTime(totals.mcp)), note: totals.mcp.calls && totals.mcp.timed < totals.mcp.calls ? `${n(totals.mcp.timed)} of ${n(totals.mcp.calls)} timed` : "" },
  ]
})
const sections = computed(() => [
  { title: "Servers reported by agents", rows: props.summary.mcpServers },
  { title: "MCP tools", rows: props.summary.mcpTools },
  { title: "Built-in tools", rows: props.summary.builtins },
  { title: "Skills", rows: props.summary.skills },
])
const timing = (r: Ranked) => (r.avgMs == null ? "–" : formatDuration(r.avgMs))
</script>

<template>
  <section class="flex flex-col gap-6" aria-labelledby="usage-activity">
    <h2 id="usage-activity" class="text-sm font-medium text-highlighted">Tool activity</h2>
        <dl class="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4">
          <div v-for="stat in stats" :key="stat.label">
            <dt class="text-xs text-muted">{{ stat.label }}</dt>
            <dd class="text-xl font-semibold tabular-nums text-highlighted">{{ stat.value }}</dd>
            <dd v-if="stat.note" class="text-xs text-dimmed">{{ stat.note }}</dd>
          </div>
        </dl>

        <section class="space-y-2" aria-labelledby="usage-trend">
          <h2 id="usage-trend" class="text-sm font-medium">Daily activity</h2>
          <ol class="flex h-24 items-end gap-px" aria-label="Tool and skill calls per day">
            <li v-for="day in summary.days" :key="day.day" class="flex h-full min-w-0 flex-1 items-end" :title="`${shortDay(day.day)}: ${calls(day.calls)}, ${day.errors} failed, ${day.sessions} sessions`">
              <span class="block w-full rounded-t-sm" :class="day.calls ? 'bg-quiet' : 'bg-elevated'" :style="{ height: day.calls ? `${Math.max(4, (day.calls / peak) * 100)}%` : '2px' }" />
              <span class="sr-only">{{ shortDay(day.day) }}: {{ calls(day.calls) }}, {{ day.errors }} failed, {{ day.sessions }} sessions</span>
            </li>
          </ol>
          <div class="flex justify-between text-xs text-dimmed tabular-nums">
            <span>{{ shortDay(summary.days[0]!.day) }}</span>
            <span>Peak {{ calls(peak) }}</span>
            <span>{{ shortDay(summary.days.at(-1)!.day) }}</span>
          </div>
        </section>

        <section v-if="summary.sessions.length" class="space-y-2" aria-labelledby="usage-sessions">
          <h2 id="usage-sessions" class="text-sm font-medium">Sessions</h2>
          <ul class="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <li v-for="s in summary.sessions" :key="s.key" class="flex items-baseline gap-1.5">
              <span class="font-medium capitalize">{{ s.name }}</span>
              <span class="text-muted tabular-nums">{{ n(s.calls) }}</span>
              <span class="text-xs text-dimmed">{{ s.timed ? `${formatDuration(s.durationMs)} total` : "time unknown" }}</span>
            </li>
          </ul>
        </section>

        <template v-for="(section, index) in sections" :key="section.title" v-memo="[section, expanded.includes(section.title)]">
          <section v-if="section.rows.length" class="space-y-2" :aria-labelledby="`usage-${index}`">
            <h2 :id="`usage-${index}`" class="text-sm font-medium">{{ section.title }}</h2>
            <ul class="divide-y divide-default text-sm">
              <li v-for="r in expanded.includes(section.title) ? section.rows : section.rows.slice(0, 8)" :key="r.key" class="py-2">
                <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <span class="min-w-0 wrap-anywhere">
                    <span class="font-medium">{{ r.name }}</span>
                    <span v-if="section.title === 'MCP tools'" class="ml-1.5 text-xs text-muted">{{ r.server || "unknown server" }}</span>
                  </span>
                  <span class="flex flex-wrap gap-x-3 text-xs text-muted tabular-nums">
                    <span>{{ calls(r.calls) }}</span>
                    <span :class="r.errors > 0 && 'text-error'">{{ r.errors ? `${n(r.errors)} failed (${formatPercent(errorRate(r))})` : "no errors" }}</span>
                    <span>avg {{ timing(r) }}{{ r.timed && r.timed < r.calls ? ` (${n(r.timed)} timed)` : "" }}</span>
                  </span>
                </div>
                <span class="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
                  <span class="block h-full rounded-full bg-quiet" :style="{ width: `${Math.max(2, (r.calls / section.rows[0]!.calls) * 100)}%` }" />
                </span>
              </li>
            </ul>
            <button
              v-if="section.rows.length > 8"
              type="button"
              class="text-xs text-muted hover:underline"
              :aria-expanded="expanded.includes(section.title)"
              @click="expanded = expanded.includes(section.title) ? expanded.filter(t => t !== section.title) : [...expanded, section.title]"
            >
              {{ expanded.includes(section.title) ? "Show fewer" : `Show all ${section.rows.length}` }}
            </button>
          </section>
        </template>

        <p class="text-xs text-muted">Sessions span the first and last observed events, including idle time. Codex skill reads count alongside the tool that opened the file. A dash means the time was unavailable.</p>
  </section>
</template>
