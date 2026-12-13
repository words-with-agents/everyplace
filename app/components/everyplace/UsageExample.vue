<script setup lang="ts">
const calls = [14, 18, 24, 9, 6, 12, 21, 20, 32, 27, 21, 12, 15, 11, 24, 29, 34, 30, 21, 8, 13, 16, 20, 26, 19, 8, 14, 28, 36, 30]
const peak = Math.max(...calls)
const period = ref(7)
const days = computed(() => calls.slice(-period.value))
const total = computed(() => days.value.reduce((sum, n) => sum + n, 0))
</script>

<template>
  <figure aria-label="Example activity" class="rounded-xl bg-muted p-3 sm:p-5">
    <div class="rounded-lg border border-default bg-default p-3 shadow-sm sm:p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-muted">Daily activity · Example</span>
        <div role="group" aria-label="Example period" class="flex rounded-md border border-default p-0.5">
          <button
            v-for="n in [7, 30]"
            :key="n"
            type="button"
            class="rounded px-2 py-1.5 text-xs text-muted aria-pressed:bg-elevated aria-pressed:text-highlighted"
            :aria-pressed="period === n"
            @click="period = n"
          >
            {{ n }} days
          </button>
        </div>
      </div>
      <p class="my-2 text-lg font-semibold tabular-nums text-highlighted" aria-live="polite">
        {{ total }} calls<span class="sr-only"> in {{ period }} days</span>
      </p>
      <div :key="period" aria-hidden="true" class="flex h-16 items-end gap-1">
        <span
          v-for="(n, i) in days"
          :key="i"
          class="bar flex-1 origin-bottom rounded-t-sm bg-inverted/70"
          :style="{ height: `${100 * n / peak}%`, animationDelay: `${i * 6}ms` }"
        />
      </div>
    </div>
  </figure>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .bar { animation: rise 220ms ease-out backwards; }
}
@keyframes rise {
  from { transform: scaleY(0); }
}
</style>
