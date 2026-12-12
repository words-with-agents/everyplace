<script setup lang="ts">
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui"

const open = defineModel<boolean>("open", { required: true })
defineProps<{ title: string; description: string }>()

// Dialogs are opened externally, so Reka has no DialogTrigger to restore.
let opener: HTMLElement | null
watch(open, (visible) => {
  if (import.meta.client && visible && document.activeElement instanceof HTMLElement) opener = document.activeElement
}, { immediate: true })
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/40" />
      <DialogContent
        data-slot="dialog-content"
        class="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg -translate-1/2 flex-col rounded-xl border border-default bg-default text-default shadow-xl"
        @close-auto-focus.prevent="opener?.focus()"
      >
        <header class="flex shrink-0 items-start gap-3 p-5">
          <div class="min-w-0 flex-1 wrap-anywhere">
            <DialogTitle class="font-semibold text-highlighted">{{ title }}</DialogTitle>
            <DialogDescription class="mt-1 text-sm text-muted">{{ description }}</DialogDescription>
          </div>
          <DialogClose as-child>
            <UiButton class="-m-1" variant="ghost" icon="i-mingcute-close-line" aria-label="Close" />
          </DialogClose>
        </header>
        <div v-if="$slots.body" class="overflow-y-auto overscroll-contain border-t border-default p-5">
          <slot name="body" />
        </div>
        <footer v-if="$slots.footer" class="shrink-0 border-t border-default p-5">
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
