<script setup lang="ts">
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from "reka-ui"

const open = defineModel<boolean>("open", { required: true })
defineProps<{ title: string; description: string; hideDescription?: boolean; busy?: boolean; fallbackFocus?: () => void }>()

const emit = defineEmits<{ openAutoFocus: [event: Event] }>()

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
        class="fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-1/2 flex-col overflow-hidden rounded-xl bg-default text-default shadow-xl ring-1 ring-black/10 dark:shadow-none dark:ring-white/10"
        :class="$slots.navigation ? 'h-[min(85dvh,48rem)] max-w-5xl md:flex-row' : 'max-w-lg'"
        @open-auto-focus="emit('openAutoFocus', $event)"
        @close-auto-focus.prevent="opener?.isConnected ? opener.focus() : fallbackFocus?.()"
      >
        <div class="shrink-0" :class="$slots.navigation && 'overflow-auto bg-muted md:w-56'">
          <header class="flex shrink-0 items-start gap-3 p-5">
            <div class="min-w-0 flex-1 wrap-anywhere">
              <DialogTitle class="font-semibold text-highlighted">{{ title }}</DialogTitle>
              <DialogDescription :class="hideDescription || $slots.navigation ? 'sr-only' : 'mt-1 text-sm text-muted'">{{ description }}</DialogDescription>
            </div>
            <DialogClose as-child>
              <UiButton :disabled="busy" class="-m-1" :class="$slots.navigation && 'md:absolute md:top-5 md:right-5'" variant="ghost" icon="i-mingcute-close-line" aria-label="Close" />
            </DialogClose>
          </header>
          <slot name="navigation" />
        </div>
        <div v-if="$slots.body" class="min-w-0 overflow-y-auto overscroll-contain" :class="$slots.navigation ? 'flex-1 p-5 md:px-12 md:py-10' : 'px-5 pt-1 pb-5'">
          <slot name="body" />
        </div>
        <footer v-if="$slots.footer" class="shrink-0 px-5 pb-5">
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
