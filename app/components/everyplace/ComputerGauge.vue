<script setup lang="ts">
import { bytes } from "../../utils/computer"

const props = defineProps<{ name: string; free: number | null; total?: number }>()
const ratio = computed(() => props.total && props.free != null ? Math.max(0, 1 - props.free / props.total) : null)
const gb = (size: number) => Math.round(size / 1024 ** 3)
</script>

<template>
  <span class="flex flex-col items-center gap-1">
    <span class="text-muted">{{ name }} <span class="hidden @lg:inline">(GB)</span></span>
    <span v-if="total && ratio != null" class="grid size-16 place-content-center rounded-full p-1"
      :style="{ background: 'conic-gradient(' + (ratio >= 0.9 ? 'var(--accent-ink)' : 'var(--ui-text-muted)') + ' ' + ratio * 100 + '%, var(--ui-border) 0)' }">
      <span class="grid size-14 place-content-center rounded-full bg-default">
        <strong>{{ gb(ratio * total) }}<span class="sr-only"> GB used</span></strong>
        <span class="text-muted">/ {{ gb(total) }}</span>
      </span>
    </span>
    <span v-else class="grid h-16 place-content-center">{{ bytes(free) }}<span v-if="free != null"> free</span></span>
  </span>
</template>
