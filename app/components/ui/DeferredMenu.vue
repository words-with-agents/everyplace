<script setup lang="ts">
import type { Item } from "./DropdownMenu.vue"

/** A DropdownMenu that loads on first use. Until then, the slot gets the props of a plain menu button. */
defineProps<{ items: Item[][]; content: { align: "start" | "end"; side?: "top" | "bottom" } }>()
defineSlots<{ default: (props: { trigger: Record<string, unknown> }) => unknown }>()
const openedBy = ref<"pointer" | "keys">()
const load = () => import("./DropdownMenu.vue").catch(() => undefined)
async function open(by: "pointer" | "keys") {
  if (await load()) openedBy.value = by
}
const button = {
  "aria-haspopup": "menu",
  "aria-expanded": "false",
  onPointerenter: load,
  onFocus: load,
  onClick: () => open("pointer"),
  onKeydown(event: KeyboardEvent) {
    if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return
    event.preventDefault()
    void open("keys")
  },
}
</script>

<template>
  <LazyUiDropdownMenu v-if="openedBy" v-slot="{ trigger }" default-open :take-focus="openedBy === 'keys'" :items="items" :content="content">
    <slot :trigger="trigger" />
  </LazyUiDropdownMenu>
  <slot v-else :trigger="button" />
</template>
