<script setup lang="ts">
// Fills until the next automatic refresh. Pressing it refreshes now.
const props = defineProps<{ status: "idle" | "pending" | "success" | "error"; seconds: number }>()
defineEmits<{ refresh: [] }>()
const reads = ref(0)
watch(() => props.status, status => { if (status === "success") reads.value++ })
</script>

<template>
  <button type="button" class="live-ring" :data-status="status" aria-label="Refresh now" :title="`Refreshes every ${seconds} seconds`" @click="$emit('refresh')">
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="16" cy="16" r="13" />
      <circle :key="reads" cx="16" cy="16" r="13" pathLength="1" :style="{ animationDuration: seconds + 's' }" />
    </svg>
    <UiIcon name="i-lucide-refresh-cw" class="size-3.5" />
  </button>
</template>

<style scoped>
.live-ring { position: relative; display: grid; width: 2rem; height: 2rem; place-items: center; border-radius: 999px; color: var(--quiet); }
.live-ring:hover { color: var(--ink); }
.live-ring svg:first-child { position: absolute; inset: 0; rotate: -90deg; fill: none; stroke: var(--line); stroke-width: 1.5; }
.live-ring circle + circle { stroke: var(--ink); stroke-dasharray: 1; stroke-dashoffset: 1; animation: live-ring linear; }
.live-ring[data-status="error"] { color: var(--accent-ink); }
.live-ring[data-status="error"] circle + circle { animation: none; }
@keyframes live-ring { to { stroke-dashoffset: 0; } }
</style>
