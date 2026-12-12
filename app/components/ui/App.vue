<script setup lang="ts">
import { ToastClose, ToastDescription, ToastProvider, ToastRoot, ToastTitle, ToastViewport, TooltipProvider } from "reka-ui"

const { messages, dismiss } = useToast()
</script>

<template>
  <TooltipProvider :delay-duration="350">
    <slot />
  </TooltipProvider>
  <ToastProvider>
    <ToastRoot
      v-for="message in messages"
      :key="message.id"
      :duration="message.description ? 8000 : 5000"
      class="pointer-events-auto flex items-start gap-3 rounded-xl border border-default bg-default p-4 text-sm shadow-lg"
      @update:open="visible => !visible && dismiss(message.id)"
    >
      <UiIcon
        v-if="message.icon || message.color"
        :name="message.icon ?? 'i-mingcute-warning-line'"
        class="mt-0.5"
        :class="{ 'text-error': message.color === 'error', 'text-warning': message.color === 'warning' }"
      />
      <div class="min-w-0 flex-1 wrap-anywhere">
        <ToastTitle class="font-medium">{{ message.title }}</ToastTitle>
        <ToastDescription v-if="message.description" class="mt-1 text-muted">{{ message.description }}</ToastDescription>
      </div>
      <ToastClose as-child>
        <UiButton class="-m-1" size="sm" variant="ghost" icon="i-mingcute-close-line" aria-label="Dismiss" />
      </ToastClose>
    </ToastRoot>
    <ToastViewport class="pointer-events-none fixed end-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-80 flex w-[calc(100%-2rem)] max-w-sm flex-col gap-2" />
  </ToastProvider>
</template>
