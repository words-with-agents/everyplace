<script setup lang="ts">
import { PrimitiveRailItem } from "@vite-hub/ui/primitive-rail"

defineProps<{ rail?: boolean }>()
const ready = useState<boolean>("everyplace-update-ready")
const confirmOpen = ref(false)
</script>

<template>
  <span class="sr-only" role="status">{{ ready ? "A new version of Everyplace is available." : "" }}</span>
  <PrimitiveRailItem v-if="ready && rail" label="Update ready" @click="confirmOpen = true">
    <UiIcon name="i-mingcute-refresh-2-line" />
  </PrimitiveRailItem>
  <button v-else-if="ready" class="everyplace-nav mb-1" type="button" @click="confirmOpen = true">
    <UiIcon name="i-mingcute-refresh-2-line" />
    <span class="font-medium text-highlighted">Update ready</span>
    <span class="ml-auto text-xs">Reload</span>
  </button>
  <UiModal
    v-if="ready"
    v-model:open="confirmOpen"
    title="Reload Everyplace?"
    description="Save your edits first. Reloading will discard any unsaved changes."
  >
    <template #footer>
      <div class="flex justify-end gap-2">
        <UiButton variant="ghost" label="Later" @click="confirmOpen = false" />
        <UiButton label="Reload" @click="reloadNuxtApp()" />
      </div>
    </template>
  </UiModal>
</template>
