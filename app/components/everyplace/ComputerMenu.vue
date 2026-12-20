<script setup lang="ts">
import { MenuGroup, MenuItemIndicator, MenuRadioGroup, MenuRadioItem, MenuSub, MenuSubContent, MenuSubTrigger } from "@ui-sdk/vue/menu"
import type { WorkspaceDetail } from "../../../shared/workspace"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ workspace: WorkspaceDetail; desktop: boolean }>()
const id = useComputerScope()
const selected = computed(() => props.workspace.machines.find(m => m.id === id.value))
</script>

<template>
  <MenuGroup class="p-1">
    <MenuSub>
      <MenuSubTrigger class="everyplace-option">
        <UiIcon name="i-lucide-layers" />
        <span class="truncate">{{ selected?.name ?? "All computers" }}</span>
        <UiIcon :name="desktop ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'" class="ms-auto" />
      </MenuSubTrigger>
      <MenuSubContent :side="desktop ? 'right' : 'bottom'" align="start" :align-offset="0" :side-offset="4" :collision-padding="8" class="everyplace-menu w-58 p-1">
        <MenuRadioGroup v-model:value="id" aria-label="Computer">
          <MenuRadioItem value="" close-on-select class="everyplace-option">
            <UiIcon name="i-lucide-layers" /> All computers
            <MenuItemIndicator class="ms-auto"><UiIcon name="i-mingcute-check-line" /></MenuItemIndicator>
          </MenuRadioItem>
          <MenuRadioItem v-for="m in workspace.machines" :key="m.id" :value="m.id" close-on-select class="everyplace-option">
            <ComputerDevice :icon="m.icon" class="w-7 shrink-0" />
            <span class="truncate">{{ m.name }}</span>
            <MenuItemIndicator class="ms-auto"><UiIcon name="i-mingcute-check-line" /></MenuItemIndicator>
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuSubContent>
    </MenuSub>
  </MenuGroup>
</template>
