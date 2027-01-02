<script setup lang="ts">
import { Switch, SwitchThumb } from "@ui-sdk/vue/switch"

const checked = defineModel<boolean>()
</script>

<template>
  <Switch v-model:checked="checked" class="group grid size-10 shrink-0 place-items-center">
    <span class="flex h-5 w-9 rounded-full bg-(--ui-border-accented)/70 p-0.5 transition-colors group-data-checked:bg-inverted">
      <SwitchThumb class="size-4 rounded-full bg-default transition-transform group-data-checked:translate-x-4" />
    </span>
  </Switch>
</template>
