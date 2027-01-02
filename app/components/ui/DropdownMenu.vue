<script setup lang="ts">
import { createMenuController, Menu, MenuCheckboxItem, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuTrigger } from "@ui-sdk/vue/menu"

export interface Item {
  label: string
  type?: "label" | "checkbox"
  icon?: string
  image?: string | null
  checked?: boolean
  color?: "error"
  /** Shows a dot after the label, such as for unread release notes. */
  dot?: boolean
  onUpdateChecked?: (checked: boolean) => void
  onSelect?: () => void
}

const props = defineProps<{ items: Item[][]; content: { align: "start" | "end"; side?: "top" | "bottom" }; defaultOpen?: boolean; takeFocus?: boolean }>()
defineEmits<{ "update:open": [open: boolean] }>()
const menu = createMenuController()
// A menu that mounts already open replaced the button the person pressed, so the keys have to be moved into it:
// to the first item after a key, and to the menu itself after a click, as when it opens again later.
onMounted(() => { if (props.defaultOpen) void menu.open({ focus: props.takeFocus ? "first" : "popup" }) })

function select(item: Item) {
  // A dialog opened by this action needs a trigger to return to after the menu unmounts.
  menu.focus()
  item.onSelect?.()
}
</script>

<template>
  <Menu :controller="menu" :modal="false" :default-open="defaultOpen" @update:open="$emit('update:open', $event)">
    <MenuTrigger>
      <template #render="{ props }"><slot :trigger="props" /></template>
    </MenuTrigger>
    <MenuContent v-bind="content" :side-offset="6" :collision-padding="8" class="everyplace-menu w-58 divide-y divide-default p-0">
      <slot name="header" />
      <MenuGroup v-for="(group, index) in items" :key="index" class="p-1">
        <template v-for="(item, key) in group" :key="key">
          <MenuGroupLabel v-if="item.type === 'label'" class="truncate px-2 py-1.5 text-xs font-medium text-muted">{{ item.label }}</MenuGroupLabel>
          <component
            :is="item.type === 'checkbox' ? MenuCheckboxItem : MenuItem"
            v-else
            :value="`${index}-${key}`"
            :label="item.label"
            v-bind="item.type === 'checkbox'
              ? { checked: item.checked, closeOnSelect: true, 'onUpdate:checked': item.onUpdateChecked }
              : { onSelect: () => select(item) }"
            class="everyplace-option"
            :class="{ 'text-error': item.color === 'error' }"
          >
            <img v-if="item.image" :src="item.image" alt="" class="size-5 rounded object-contain" />
            <UiIcon v-else-if="item.icon" :name="item.icon" />
            <span class="truncate">{{ item.label }}</span>
            <span v-if="item.dot" class="ms-auto size-1.5 shrink-0 rounded-full bg-action" aria-hidden="true" />
            <UiIcon v-if="item.checked" name="i-mingcute-check-line" class="ms-auto" />
          </component>
        </template>
      </MenuGroup>
      <slot name="footer" />
    </MenuContent>
  </Menu>
</template>
