<script setup lang="ts">
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/vue/dialog"

const open = defineModel<boolean>("open", { required: true })
defineProps<{ title: string; description: string; hideDescription?: boolean; busy?: boolean; initialFocus?: string; fallbackFocus?: () => HTMLElement | null | undefined }>()

let opener: HTMLElement | null
watch(open, (visible) => {
  if (import.meta.client && visible && document.activeElement instanceof HTMLElement) opener = document.activeElement
}, { immediate: true })
</script>

<template>
  <Dialog v-model:open="open" :dismissible="!busy">
    <DialogBackdrop class="fixed inset-0 z-50 bg-inverted/40 dark:bg-default/75" />
    <DialogContent
      data-slot="dialog-content"
      class="fixed inset-0 z-50 m-auto flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-xl bg-default p-0 text-default ring-1 ring-surface"
      :class="$slots.navigation ? 'h-[min(85dvh,48rem)] max-w-5xl md:flex-row' : 'h-fit max-w-lg'"
      :initial-focus="initialFocus"
      :final-focus="() => opener?.isConnected ? opener : fallbackFocus?.()"
    >
      <div class="shrink-0" :class="$slots.navigation && 'overflow-auto border-default bg-(--sidebar) max-md:border-b md:w-56 md:border-r'">
        <header class="flex shrink-0 items-start gap-3 p-5">
          <div class="min-w-0 flex-1 wrap-anywhere">
            <DialogTitle class="font-semibold text-highlighted">{{ title }}</DialogTitle>
            <DialogDescription :class="hideDescription || $slots.navigation ? 'sr-only' : 'mt-1 text-sm text-muted'">{{ description }}</DialogDescription>
          </div>
          <DialogClose :disabled="busy">
            <template #render="{ props }">
              <UiButton v-bind="props" data-slot="button" class="-m-1" :class="$slots.navigation && 'md:absolute md:top-5 md:right-5'" variant="ghost" icon="i-mingcute-close-line" aria-label="Close" />
            </template>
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
  </Dialog>
</template>
