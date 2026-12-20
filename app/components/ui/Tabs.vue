<script setup lang="ts">
import { Tabs as TabsRoot, TabsList, TabsTab } from "@ui-sdk/vue/tabs"

const model = defineModel<string>()
const { label = "Pairing method" } = defineProps<{
  items: { label: string; value: string; icon: string; hint?: string }[]
  label?: string
  disabled?: boolean
}>()
</script>

<template>
  <TabsRoot v-model:value="model" data-slot="tabs">
    <TabsList data-slot="tabs-list" :aria-label="label" class="flex flex-wrap border-b border-default">
      <TabsTab
        v-for="item in items"
        :key="item.value"
        :value="item.value"
        :disabled="disabled"
        class="-mb-px inline-flex flex-1 items-center justify-center gap-1.5 border-b border-transparent px-2.5 py-2 text-sm font-medium whitespace-nowrap text-muted hover:text-default disabled:opacity-50 data-selected:border-current data-selected:text-highlighted"
      >
        <UiIcon :name="item.icon" />
        <span>{{ item.label }}</span>
        <span v-if="item.hint" class="text-xs font-normal text-muted tabular-nums">{{ item.hint }}</span>
      </TabsTab>
    </TabsList>
  </TabsRoot>
</template>
