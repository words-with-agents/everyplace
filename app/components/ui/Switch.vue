<script setup lang="ts">
import { Switch, SwitchThumb } from "@ui-sdk/vue/switch"

const checked = defineModel<boolean>()
</script>

<template>
  <Switch v-model:checked="checked" class="group grid size-10 shrink-0 place-items-center outline-hidden disabled:opacity-50 pointer-coarse:size-11">
    <span class="flex h-5 w-9 rounded-full bg-(--ui-border-accented)/70 p-0.5 outline-offset-2 outline-(--ring) transition-colors group-focus-visible:outline-2 group-data-checked:bg-inverted">
      <SwitchThumb class="size-4 rounded-full bg-default transition-transform group-data-checked:translate-x-4" />
    </span>
  </Switch>
</template>
