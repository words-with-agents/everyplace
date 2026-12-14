<script setup lang="ts">
defineProps<{ title: string; intro?: { icon: string; text: string } }>()
</script>

<template>
  <header class="flex gap-3" :class="intro ? 'flex-col items-start' : 'flex-wrap items-center justify-between'">
    <div class="flex min-w-0 items-center gap-3">
      <UiIcon v-if="intro" :name="intro.icon" class="shrink-0 text-2xl text-action" />
      <h1 tabindex="-1" class="text-2xl font-semibold tracking-tight wrap-anywhere text-highlighted sm:text-3xl">{{ title }}</h1>
    </div>
    <p v-if="intro" class="max-w-[60ch] text-base text-muted">{{ intro.text }}</p>
    <div v-if="$slots.default" class="flex flex-wrap items-center gap-2" :class="intro && 'mt-2'">
      <slot />
    </div>
  </header>
</template>
