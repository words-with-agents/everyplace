<script setup lang="ts">
const checked = defineModel<boolean>()
</script>

<template>
  <input v-model="checked" type="checkbox" class="size-4 shrink-0 cursor-pointer accent-current pointer-coarse:size-6" />
</template>
