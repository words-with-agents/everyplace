<script setup lang="ts">
import { quotaStale, remainingTime, type ProxyAccount } from "../../../shared/teleproxy"
import { quotaWindow } from "../../utils/quota-window"

const props = defineProps<{ accounts: ProxyAccount[]; now: number; compact?: boolean; primary?: string | null }>()
defineEmits<{ select: [id: string] }>()
const { rows } = useTeleproxyHistory(computed(() => props.primary), ref(7), ref())
const day = 86_400_000
const start = computed(() => Math.floor(props.now / day) * day - 7 * day)
const x = (at: number) => (at - start.value) / (day * 15) * 100
const dates = computed(() => Array.from({ length: 15 }, (_, i) => new Date(start.value + day * i).toLocaleDateString("en", { weekday: "short", day: "numeric", timeZone: "UTC" })))
const providers = {
  claude: ["Claude", "i-simple-icons-claude"], codex: ["Codex", "i-simple-icons-openai"],
  anthropic: ["Anthropic API", "i-simple-icons-anthropic"], antigravity: ["Antigravity", "i-simple-icons-google"],
} as const
const groups = computed(() => Object.values(providers).flatMap(([name, icon]) => {
  const accounts = props.accounts.filter(a => providers[a.provider][0] === name)
  if (!accounts.length) return []
  const ids = new Set(accounts.map(a => a.id))
  const samples = new Map<number, Map<string, number>>()
  for (const row of rows.value) {
    if (!ids.has(row.account) || row.week == null || row.at < start.value) continue
    const hour = Math.floor(row.at / 3600000) * 3600000
    if (!samples.has(hour)) samples.set(hour, new Map())
    samples.get(hour)!.set(row.account, row.week)
  }
  const points = [...samples].sort(([a], [b]) => a - b).map(([at, values]) =>
    x(at) + "," + (100 - [...values.values()].reduce((a, b) => a + b, 0) / values.size)).join(" ")
  const list = accounts.map(a => {
    const stale = quotaStale(a, props.now)
    const limit = a.state === "ready" && !stale ? a.week : null
    const period = limit && quotaWindow(limit, props.now)
    const message = a.state !== "ready" ? a.state : stale ? "Out of date" : !limit ? "No weekly limit"
      : limit.renews && limit.renews <= props.now ? "Updating" : Math.round(limit.left) + "% left"
    return { a, limit, period, message }
  })
  const values = list.flatMap(({ limit }) => limit && (!limit.renews || limit.renews > props.now) ? [limit.left] : [])
  const average = values.length ? Math.round(values.reduce((a, b) => a + b) / values.length) : null
  return [{ name, icon, list, average, points }]
}))
function center(el: Element) {
  el.scrollLeft = el.scrollWidth * x(props.now) / 100 - el.clientWidth * (props.compact ? .2 : .48)
}
</script>

<template>
  <div class="space-y-8 text-xs tabular-nums">
    <section v-for="group in groups" :key="group.name">
      <h3 class="mb-3 flex items-center gap-2 text-sm font-medium"><UiIcon :name="group.icon" class="size-5" />{{ group.name }} <span v-if="!compact" class="text-muted">{{ group.list.length }}</span></h3>
      <div class="grid grid-cols-[7rem_minmax(0,1fr)]" :style="{ '--row': compact ? '2rem' : '2.75rem' }">
        <div class="pt-6">
          <div v-if="group.list.length > 1" class="flex h-11 flex-col justify-center border-t border-default">
            <span>All accounts</span><span class="text-muted">{{ group.average == null ? 'No data' : group.average + '% average' }}</span>
          </div>
          <button v-for="{ a } in group.list" :key="a.id" class="flex h-(--row) w-full flex-col justify-center border-t border-default pr-2 text-left hover:underline" @click="$emit('select', a.id)">
            <span class="w-full truncate font-medium">{{ a.name }}</span><span v-if="!compact" class="text-muted">{{ a.plan }} {{ a.state }}</span>
          </button>
        </div>
        <div class="overflow-x-auto" @vue:mounted="center($event.el)">
          <div class="relative" :style="{ width: compact ? '214.29%' : '107.15%', minWidth: '54rem' }">
            <div class="grid h-6 grid-cols-15 text-muted">
              <span v-for="(date, i) in dates" :key="date" class="pl-1" :class="i === 7 && 'font-medium text-highlighted'">{{ i === 7 ? 'Today' : date }}</span>
            </div>
            <div class="timeline relative">
              <div v-if="group.list.length > 1" class="h-11 border-t border-default">
                <svg class="h-full w-full text-muted" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <polyline :points="group.points" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" />
                </svg>
              </div>
              <button v-for="{ a, period, message, limit } in group.list" :key="a.id" class="relative block h-(--row) w-full overflow-hidden border-t border-default text-left hover:bg-muted"
                :aria-label="a.name + ', ' + message" :title="period ? message + ' · Renews in ' + remainingTime(period.end, now) : message" @click="$emit('select', a.id)">
                <span v-if="period && limit" class="absolute inset-y-1 rounded ring-1 ring-inset ring-default" :style="{ left: x(period.start) + '%', width: '46.6667%' }">
                  <span class="block h-full rounded bg-current opacity-65" :style="{ width: limit.left + '%', color: a.provider === 'claude' ? '#dc8d51' : '#ac82c4' }" />
                </span>
                <span class="absolute top-1/2 -translate-y-1/2 rounded bg-default/80 px-1" :style="{ left: x(now) + .4 + '%' }">{{ message }}</span>
                <span v-if="period?.out" class="absolute inset-y-0 border-l border-dashed border-action" :style="{ left: x(period.out) + '%' }" :title="'Projected to run out in ' + remainingTime(period.out, now)" />
              </button>
              <i class="pointer-events-none absolute inset-y-0 w-px bg-inverted opacity-40" :style="{ left: x(now) + '%' }" />
            </div>
          </div>
        </div>
      </div>
    </section>
    <p v-if="!compact" class="text-muted">Weekly windows in UTC. The dashed line estimates when quota runs out at the current pace.</p>
  </div>
</template>

<style scoped>
.timeline { background: repeating-linear-gradient(90deg, var(--ui-border) 0 1px, transparent 1px calc(100% / 15)); }
</style>
