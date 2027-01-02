<script setup lang="ts">
const checked = defineModel<boolean>()
</script>

<template>
  <button type="button" class="grid size-10 shrink-0 place-items-center disabled:opacity-50" role="switch" :aria-checked="checked" @click="checked = !checked">
    <span class="flex h-5 w-9 rounded-full p-0.5" :class="checked ? 'justify-end bg-inverted' : 'bg-accented'">
      <span class="size-4 rounded-full bg-default" />
    </span>
  </button>
</template>
