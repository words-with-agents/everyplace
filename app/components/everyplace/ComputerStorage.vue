<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import { LOW_DISK } from "../../../shared/doctor"
import type { Machine } from "../Workspace.vue"
import { bytes, online } from "../../utils/computer"
import { diskCategoryLabel } from "../../utils/disk"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ machines: Machine[] }>()
const now = useClock(15_000)
const computerColor = useComputerColor()
const sorts = { full: "Most full", free: "Least free", freeable: "Most to free", name: "Name" }
const sort = ref<keyof typeof sorts>("full")
const opened = ref(new Set<string>())

type Space = { total: number; used: number; kept: string; freeable: string }
const baseDisks = computed(() => props.machines.map((machine) => {
  const result = machine.skillsOnly ? undefined : machine.doctor?.result
  const disk = result?.disk
  const free = machine.diskFree
  const freeable = disk?.atLeast ?? null
  let space: Space | null = null
  if (disk?.total && free != null) {
    const total = Math.max(disk.total, free)
    const used = total - free
    // The report may predate the free space, so what can be freed never draws past what is used.
    const freed = Math.min(freeable ?? 0, used)
    space = { total, used, kept: `${((used - freed) / total) * 100}%`, freeable: `${(freed / total) * 100}%` }
  }
  return { machine, free, freeable, space, checked: disk ? result?.completedAt : undefined, categories: disk?.categories }
}))
type Disk = (typeof baseDisks.value)[number] & { online: boolean }
const disks = computed<Disk[]>((previous) => {
  const next = baseDisks.value.map((entry) => ({ ...entry, online: online(entry.machine, now.value) }))
  if (previous && previous.length === next.length && next.every((row, i) => {
    const prev = previous[i]!
    return prev.machine === row.machine && prev.online === row.online && prev.free === row.free && prev.freeable === row.freeable
      && prev.checked === row.checked && prev.categories === row.categories && prev.space === row.space
  })) return previous
  return next
})
const fill = ({ space }: Disk) => space ? space.used / space.total : -1
const order: Record<keyof typeof sorts, (a: Disk, b: Disk) => number> = {
  full: (a, b) => fill(b) - fill(a),
  free: (a, b) => (a.free ?? Infinity) - (b.free ?? Infinity),
  freeable: (a, b) => (b.freeable ?? -1) - (a.freeable ?? -1),
  name: (a, b) => a.machine.name.localeCompare(b.machine.name),
}
const rows = computed(() => disks.value.toSorted((a, b) => order[sort.value](a, b) || a.machine.name.localeCompare(b.machine.name)))
const measured = computed(() => disks.value.filter((disk): disk is Disk & { space: Space } => !!disk.space))
const largest = computed(() => Math.max(...measured.value.map(d => d.space.total)))
const sum = (list: Disk[], value: (disk: Disk) => number | null | undefined) => list.reduce((total, disk) => total + (value(disk) ?? 0), 0)
const summary = computed(() => ({
  used: sum(measured.value, disk => disk.space?.used),
  total: sum(measured.value, disk => disk.space?.total),
  free: disks.value.some(disk => disk.free != null) ? sum(disks.value, disk => disk.free) : null,
  freeable: disks.value.some(disk => disk.freeable != null) ? sum(disks.value, disk => disk.freeable) : null,
}))

const selected = ref<string[]>([])
const checked = computed(() => new Set(selected.value))
function check(id: string, on: boolean) {
  if (!on) selected.value = selected.value.filter(other => other !== id)
  else if (!checked.value.has(id)) selected.value = [...selected.value, id]
}
const cleanup = computed(() => props.machines.flatMap((machine) => {
  const categories = machine.skillsOnly ? undefined : machine.doctor?.result?.disk?.categories
  return (categories ?? []).filter(category => category.atLeast > 0).map(category => ({
    id: machine.id + ":" + category.source, name: machine.name, label: diskCategoryLabel(category.source), size: category.atLeast,
  }))
}).sort((a, b) => b.size - a.size))
const targets = computed(() => cleanup.value.filter(item => checked.value.has(item.id)))
const prompt = computed(() => [
  "Check these cleanup estimates from Everyplace. Show me the files that are safe to remove and wait for confirmation before deleting anything.",
  ...targets.value.map(item => JSON.stringify([item.name, item.label, bytes(item.size)])),
].join("\n"))
watch(cleanup, list => { selected.value = selected.value.filter(id => list.some(item => item.id === id)) })

function describe(disk: Disk) {
  const parts = disk.space ? [`${bytes(disk.space.used)} of ${bytes(disk.space.total)} used`] : []
  if (disk.freeable) parts.push(`${bytes(disk.freeable)} can be freed`)
  return `${disk.machine.name}: ${[...parts, `${bytes(disk.free)} free`].join(", ")}`
}
const share = (disk: Disk) => `${disk.machine.name}: ${bytes(disk.space?.used ?? null)} used`
function toggle(id: string) {
  const next = new Set(opened.value)
  if (!next.delete(id)) next.add(id)
  opened.value = next
}
</script>

<template>
  <section class="@container">
    <h1 class="text-2xl font-semibold tracking-tight text-highlighted">Storage</h1>
    <p v-if="machines.some(machine => !machine.skillsOnly)" class="mt-2 text-sm text-muted">
      Free space updates on sync. In Doctor, select Run checks to get or refresh cleanup estimates on computers that sync a full profile.
    </p>
    <dl class="mt-6 flex flex-wrap gap-x-14 gap-y-5 max-[661px]:gap-x-8">
      <div v-if="summary.total" class="flex flex-col-reverse gap-1">
        <dt class="text-sm text-muted">used<span v-if="measured.length < machines.length"> on {{ measured.length }} of {{ machines.length }} computers</span></dt>
        <dd class="stat">{{ bytes(summary.used) }}<span class="text-dimmed"> / {{ bytes(summary.total) }}</span></dd>
      </div>
      <div class="flex flex-col-reverse gap-1">
        <dt class="text-sm text-muted">free</dt>
        <dd class="stat">{{ bytes(summary.free) }}</dd>
      </div>
      <div v-if="summary.freeable != null" class="flex flex-col-reverse gap-1">
        <dt class="text-sm text-muted">can be freed</dt>
        <dd class="stat">{{ bytes(summary.freeable) }}</dd>
      </div>
    </dl>

    <div v-if="measured.length > 1" role="img" :aria-label="'Used by computer. ' + measured.map(share).join(', ')" class="meter mt-6 h-3 gap-px rounded-full">
      <UiTooltip v-for="disk in measured" :key="disk.machine.id" v-slot="{ trigger }" :text="share(disk)">
        <i v-bind="trigger" :style="{ width: disk.space.used / summary.total * 100 + '%', background: computerColor(disk.machine.id) }" />
      </UiTooltip>
    </div>

    <div v-if="measured.length" class="mt-8 grid gap-4">
      <UiTooltip v-for="disk in measured" :key="disk.machine.id" v-slot="{ trigger }" :text="describe(disk)">
        <div class="grid grid-cols-[minmax(5rem,24%)_1fr] items-center gap-3 text-xs">
          <span class="flex items-center gap-2"><ComputerDevice :icon="disk.machine.icon" class="w-9 shrink-0" /><span class="truncate">{{ disk.machine.name }}</span></span>
          <div>
            <span
              v-bind="trigger" tabindex="0" role="img" :aria-label="describe(disk)" class="meter h-7 rounded-md"
              :class="{ 'opacity-50': !disk.online }" :style="{ '--fill': computerColor(disk.machine.id), width: disk.space.total / largest * 100 + '%' }"
            >
              <i :style="{ width: disk.space.kept }" />
              <i class="hatch" :style="{ width: disk.space.freeable }" />
            </span>
            <span class="mt-1 block" :class="disk.space.used / disk.space.total >= 0.9 ? 'text-action' : 'text-muted'">{{ bytes(disk.free) }} free of {{ bytes(disk.space.total) }}</span>
          </div>
        </div>
      </UiTooltip>
      <p class="text-xs text-muted">Bar length shows disk capacity. Stripes show space you can free.</p>
    </div>

    <details class="mt-6" :open="!measured.length">
      <summary class="cursor-pointer text-sm">Table</summary>
      <div class="mt-2 flex justify-end">
        <select v-model="sort" data-slot="select-trigger" aria-label="Sort computers" class="w-auto text-sm pointer-coarse:min-h-11">
          <option v-for="(label, key) in sorts" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <ul class="mt-2">
        <li v-for="disk in rows" :key="disk.machine.id" class="border-b border-default last:border-b-0">
          <div class="row py-3">
            <component
              :is="disk.categories?.length ? 'button' : 'div'" class="flex min-w-0 items-center gap-2 text-left"
              v-bind="disk.categories?.length ? { type: 'button', 'aria-expanded': opened.has(disk.machine.id), onClick: () => toggle(disk.machine.id) } : {}"
            >
              <UiIcon
                name="i-lucide-chevron-right" class="shrink-0 text-muted transition-transform motion-reduce:transition-none"
                :class="[opened.has(disk.machine.id) && 'rotate-90', !disk.categories?.length && 'invisible']"
              />
              <ComputerDevice :icon="disk.machine.icon" class="w-9 shrink-0" />
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium" :class="disk.online ? 'text-highlighted' : 'text-muted'">{{ disk.machine.name }}</span>
                <span v-if="!disk.online" class="block truncate text-xs text-muted">Seen {{ formatTimeAgo(new Date(disk.machine.lastSeen), {}, now) }}</span>
              </span>
            </component>
            <span v-if="disk.space" class="meter bar h-1.5 rounded-full" :class="{ 'opacity-50': !disk.online }">
              <i :class="{ low: disk.space.used / disk.space.total >= 0.9 }" :style="{ width: disk.space.kept }" />
              <i class="hatch" :style="{ width: disk.space.freeable }" />
            </span>
            <span class="free text-right text-sm tabular-nums" :class="disk.free != null && disk.free < LOW_DISK ? 'text-warning' : 'text-muted'">
              {{ bytes(disk.free) }} free
            </span>
          </div>
          <p class="pb-3 pl-6 text-xs text-muted">
            <template v-if="disk.machine.skillsOnly">Skills only · No disk scan</template>
            <template v-else-if="disk.checked != null">
              Checked {{ formatTimeAgo(new Date(disk.checked), {}, now) }}
              <span v-if="!disk.categories"> · No category data reported</span>
              <span v-else-if="!disk.categories.length"> · No cleanup categories found</span>
            </template>
            <template v-else>No disk report yet</template>
          </p>
          <div v-if="disk.categories?.length && opened.has(disk.machine.id)" class="pb-4 pl-6">
            <h3 class="mb-2 text-xs font-medium text-muted">Can be freed</h3>
            <ul class="max-w-md">
              <li v-for="category in disk.categories" :key="category.source" class="flex justify-between gap-4 py-1 text-sm">
                <span class="min-w-0 truncate">{{ diskCategoryLabel(category.source) }}</span>
                <span class="text-muted tabular-nums">
                  {{ category.atLeast || category.atMost === 0 ? bytes(category.atLeast) : category.atMost ? `up to ${bytes(category.atMost)}` : "Not measured" }}
                </span>
              </li>
            </ul>
          </div>
        </li>
      </ul>
    </details>
    <section v-if="cleanup.length" class="mt-9">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 class="text-base font-semibold">Biggest things to clean up</h2>
        <UiCopyButton v-if="targets.length" :value="prompt" :label="'Copy cleanup prompt · ' + bytes(targets.reduce((sum, item) => sum + item.size, 0))" variant="outline" />
      </div>
      <p class="my-2 text-xs text-muted">Select categories to ask your agent to check before removing files.</p>
      <label
        v-for="item in cleanup" :key="item.id" v-memo="[item.id, item.name, item.label, item.size, checked.has(item.id)]"
        class="grid cursor-pointer grid-cols-[auto_1fr_2fr_auto] items-center gap-3 border-b border-default py-3 text-sm"
      >
        <input type="checkbox" :checked="checked.has(item.id)" :value="item.id" @change="check(item.id, ($event.target as HTMLInputElement).checked)">
        <span class="truncate">{{ item.name }}</span>
        <span>{{ item.label }}</span>
        <span class="tabular-nums">{{ bytes(item.size) }}</span>
      </label>
    </section>
  </section>
</template>

<style scoped>
.stat {
  font-size: var(--text-3xl);
  font-weight: 600;
  letter-spacing: -0.025em;
  font-variant-numeric: tabular-nums;
}
.meter {
  display: flex;
  overflow: hidden;
  min-width: 0;
  background: var(--ui-bg-elevated);
}
.meter > i { background: var(--fill, var(--ui-text-muted)); }
.meter > i.low { background: var(--accent-ink); }
.meter > i.hatch { background: repeating-linear-gradient(135deg, var(--fill, var(--ui-text-muted)) 0 2px, transparent 2px 5px); }
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) 6.5rem;
  gap: 16px;
  align-items: center;
}
.free { grid-column: -2; }
@container (width < 520px) {
  .row { grid-template-columns: minmax(0, 1fr) auto; row-gap: 8px; }
  .bar { grid-column: 1 / -1; grid-row: 2; }
  .free { grid-column: 2; grid-row: 1; }
}
</style>
