<script setup lang="ts">
const props = defineProps<{ tokens: number[]; color?: string }>()
const points = computed(() => {
  const peak = Math.max(...props.tokens, 1)
  return props.tokens.map((value, i) => `${i},${1 - value / peak}`).join(" ")
})
</script>

<template>
  <svg :viewBox="`0 0 ${Math.max(1, tokens.length - 1)} 1`" preserveAspectRatio="none" class="overflow-visible" aria-hidden="true">
    <polyline :points="points" fill="none" :stroke="color" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
  </svg>
</template>
