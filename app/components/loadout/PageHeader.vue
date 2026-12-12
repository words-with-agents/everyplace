<script setup lang="ts">
defineProps<{ title: string; intro?: { icon: string; text: string } }>()
</script>

<template>
  <header
    class="flex items-center"
    :class="intro ? 'flex-col gap-3 text-center' : 'flex-wrap justify-between gap-x-4 gap-y-2'"
  >
    <UiIcon v-if="intro" :name="intro.icon" class="mb-1 text-[32px] text-muted" />
    <h1 tabindex="-1" class="min-w-0 text-2xl font-semibold tracking-tight wrap-anywhere text-highlighted">{{ title }}</h1>
    <p v-if="intro" class="max-w-[38ch] text-sm leading-relaxed text-balance text-muted">{{ intro.text }}</p>
    <div v-if="$slots.default" class="flex flex-wrap items-center gap-2" :class="intro && 'mt-3 justify-center'">
      <slot />
    </div>
  </header>
</template>
