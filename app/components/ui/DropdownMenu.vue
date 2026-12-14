<script setup lang="ts">
import {
  DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger,
} from "reka-ui"

interface Item {
  label: string
  type?: "label" | "checkbox"
  icon?: string
  image?: string | null
  checked?: boolean
  color?: "error"
  /** Shows a dot after the label, such as for unread release notes. */
  dot?: boolean
  onSelect?: () => void
}

defineProps<{ items: Item[][]; content: { align: "start" | "end"; side?: "top" | "bottom" } }>()
const trigger = useTemplateRef("trigger")
function select(item: Item) {
  trigger.value?.$el.focus()
  item.onSelect?.()
}
</script>

<template>
  <DropdownMenuRoot :modal="false">
    <DropdownMenuTrigger ref="trigger" as-child><slot /></DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent v-bind="content" :side-offset="6" :collision-padding="8" class="everyplace-menu w-58 divide-y divide-default">
        <slot name="header" />
        <DropdownMenuGroup v-for="(group, index) in items" :key="index" class="p-1">
          <template v-for="(item, key) in group" :key="key">
            <DropdownMenuLabel v-if="item.type === 'label'" class="truncate px-2 py-1.5 text-xs font-medium text-muted">{{ item.label }}</DropdownMenuLabel>
            <component
              :is="item.type === 'checkbox' ? DropdownMenuCheckboxItem : DropdownMenuItem"
              v-else
              :model-value="item.checked"
              class="everyplace-option"
              :class="{ 'text-error': item.color === 'error' }"
              @select="select(item)"
            >
              <img v-if="item.image" :src="item.image" alt="" class="size-5 rounded object-contain" />
              <UiIcon v-else-if="item.icon" :name="item.icon" />
              <span class="truncate">{{ item.label }}</span>
              <span v-if="item.dot" class="ms-auto size-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden="true" />
              <UiIcon v-if="item.checked" name="i-mingcute-check-line" class="ms-auto" />
            </component>
          </template>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
