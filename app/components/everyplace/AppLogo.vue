<script setup lang="ts">
import { logoStyle } from "~/utils/connection-catalog"

/** An app's logo. With `wait`, its image loads later, and an image already on screen stays. */
const props = defineProps<{ icon: number; wait?: boolean }>()
const shown = ref(!props.wait)
watch(() => props.wait, wait => { if (!wait) shown.value = true })
</script>

<template>
  <span class="app-logo" :style="shown ? logoStyle(icon) : undefined" aria-hidden="true" />
</template>
