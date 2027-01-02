<script setup lang="ts">
import { createToaster, Toast, ToastClose, ToastDescription, ToastRegion, ToastTitle } from "@ui-sdk/vue/toast"

const toaster = createToaster()
const { connect } = useToastHost()

let disconnect: (() => void) | undefined
onMounted(() => {
  disconnect = connect(({ title, description, color, icon }) => {
    toaster(title, { description, type: color, data: icon, duration: description ? 8000 : 5000 })
  })
})
onBeforeUnmount(() => {
  disconnect?.()
  disconnect = undefined
})
</script>

<template>
  <ToastRegion
    v-slot="{ toast }" :toaster="toaster" expanded
    class="pointer-events-none fixed end-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-80 w-[calc(100%-2rem)] max-w-sm [&>ol]:flex [&>ol]:flex-col-reverse [&>ol]:gap-2"
  >
    <Toast class="pointer-events-auto flex items-start gap-3 rounded-xl border border-default bg-default p-4 text-sm">
      <UiIcon
        v-if="toast.data || toast.type === 'error' || toast.type === 'warning'"
        :name="typeof toast.data === 'string' ? toast.data : 'i-mingcute-warning-line'"
        class="mt-0.5"
        :class="{ 'text-error': toast.type === 'error', 'text-warning': toast.type === 'warning' }"
      />
      <div class="min-w-0 flex-1 wrap-anywhere">
        <ToastTitle class="font-medium" />
        <ToastDescription v-if="toast.description" class="mt-1 text-muted" />
      </div>
      <ToastClose>
        <template #render="{ props }">
          <UiButton v-bind="props" data-slot="button" class="-m-1" size="sm" variant="ghost" icon="i-mingcute-close-line" aria-label="Dismiss" />
        </template>
      </ToastClose>
    </Toast>
  </ToastRegion>
</template>
