<script setup lang="ts">
import { Tabs as TabsRoot, TabsList, TabsTab } from "@ui-sdk/vue/tabs"

const model = defineModel<string>()
defineProps<{ items: { label: string; value: string; icon: string }[] }>()
</script>

<template>
  <TabsRoot v-model:value="model" data-slot="tabs">
    <TabsList data-slot="tabs-list" aria-label="Pairing method" class="flex border-b border-default">
      <TabsTab
        v-for="item in items"
        :key="item.value"
        :value="item.value"
        class="-mb-px inline-flex flex-1 items-center justify-center gap-1.5 border-b border-transparent py-2 text-sm font-medium text-muted hover:text-default data-selected:border-current data-selected:text-highlighted"
      >
        <UiIcon :name="item.icon" />
        {{ item.label }}
      </TabsTab>
    </TabsList>
  </TabsRoot>
</template>
