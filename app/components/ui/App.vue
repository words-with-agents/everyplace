<script setup lang="ts">
const { active } = useToastHost()
</script>

<template>
  <slot />
  <LazyUiToastHost v-if="active" />
</template>
