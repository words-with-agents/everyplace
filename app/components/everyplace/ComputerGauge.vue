<script setup lang="ts">
import { bytes } from "../../utils/computer"

const props = defineProps<{ name: string; free?: number | null; total?: number; cpu?: number | null; cores?: number; peak?: number | null }>()
const isCpu = computed(() => props.cpu !== undefined)
const used = (free?: number | null) => props.total && free != null ? Math.max(0, 1 - free / props.total) : null
const ratio = computed(() => isCpu.value ? props.cpu == null ? null : props.cpu / 100 : used(props.free))
/** `peak` is a CPU percentage, or the least free memory. */
const peak = computed(() => isCpu.value ? props.peak == null ? null : props.peak / 100 : used(props.peak))
const peakLabel = computed(() => peak.value == null ? undefined : `Peak in the last 24 hours: ${Math.round(peak.value * 100)}%`)
const gb = (size: number) => Math.round(size / 1024 ** 3)
</script>

<template>
  <span class="flex flex-col items-center gap-1">
    <span class="text-muted">{{ name }} <span v-if="!isCpu || cores" class="hidden @lg:inline">({{ isCpu ? `${cores} cores` : 'GB' }})</span></span>
    <span v-if="ratio != null" class="relative grid size-16 place-content-center rounded-full p-1" :title="peakLabel"
      :style="{ background: 'conic-gradient(' + (!isCpu && ratio >= 0.9 ? 'var(--accent-ink)' : 'var(--ui-text-muted)') + ' ' + ratio * 100 + '%, var(--ui-border) 0)' }">
      <span v-if="peak != null" class="absolute inset-0 flex justify-center" :style="{ transform: `rotate(${peak}turn)` }" aria-hidden="true">
        <i class="h-1 w-0.5 bg-inverted" />
      </span>
      <span class="grid size-14 place-content-center rounded-full bg-default">
        <strong v-if="isCpu">{{ cpu }}%</strong>
        <template v-else-if="total">
          <strong>{{ gb(ratio * total) }}<span class="sr-only"> GB used</span></strong>
          <span class="text-muted">/ {{ gb(total) }}</span>
        </template>
        <span v-if="peakLabel" class="sr-only">{{ peakLabel }}</span>
      </span>
    </span>
    <span v-else-if="isCpu" class="grid h-16 place-content-center text-xl font-semibold text-muted">–</span>
    <span v-else class="grid h-16 place-content-center">{{ bytes(free ?? null) }}<span v-if="free != null"> free</span></span>
  </span>
</template>
