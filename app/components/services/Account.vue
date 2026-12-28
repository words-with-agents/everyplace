<script setup lang="ts">
import { visibleText } from "~/utils/services"

defineProps<{ service: { name: string; account: string | null } }>()
</script>

<template>
  <dl class="space-y-3 rounded-lg bg-muted p-4">
    <div>
      <dt class="text-xs text-muted">Service</dt>
      <dd class="font-medium">{{ service.name }}</dd>
    </div>
    <div>
      <dt class="text-xs text-muted">Account</dt>
      <dd v-if="service.account" class="font-medium">{{ visibleText(service.account) }}</dd>
      <dd v-else>This service did not say which account you signed in to.</dd>
    </div>
    <slot />
  </dl>
</template>
