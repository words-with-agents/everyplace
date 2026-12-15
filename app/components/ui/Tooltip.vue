<script setup lang="ts">
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/vue/tooltip"

defineProps<{ text: string }>()
</script>

<template>
  <Tooltip :delay="350">
    <TooltipTrigger>
      <template #render="{ props: { type, ...trigger } }">
        <slot :trigger="trigger" />
      </template>
    </TooltipTrigger>
    <TooltipContent :side-offset="6" class="z-70 max-w-64 wrap-anywhere rounded-md bg-inverted px-2 py-1 text-xs text-inverted">
      {{ text }}
    </TooltipContent>
  </Tooltip>
</template>
