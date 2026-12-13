<script setup lang="ts">
import type { ConnectionInventoryApp } from "~/utils/connection-migration"

const props = defineProps<{ app: ConnectionInventoryApp; saved: boolean }>()
const states = {
  direct: { label: "Direct read verified", color: "success" },
  executor: { label: "Via Executor", color: "neutral" },
  pending: { label: "Pending setup", color: "neutral" },
  attention: { label: "Action needed", color: "warning" },
} as const
const status = computed(() => states[props.app.status])
const accountLabels = new Map([
  ["saved", "Saved in Executor"],
  ["reconnect", "Sign in again"],
  ["unavailable", "Account unavailable"],
  ["credentials_rejected", "Sign-in rejected"],
  ["forbidden", "Check permissions"],
  ["upstream_unavailable", "Service unavailable"],
  ["check_failed", "Check failed"],
])
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
    <h3 class="text-sm font-medium wrap-anywhere">{{ app.name }}</h3>
    <UiBadge :label="status.label" :color="status.color" :variant="app.status === 'pending' ? 'outline' : 'subtle'" size="sm" class="rounded-full" />
  </div>
  <div class="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-muted">
    <details v-if="app.accounts.length > 1">
      <summary class="cursor-pointer">{{ app.accounts.length }} accounts</summary>
      <ol class="mt-1 list-inside list-decimal">
        <li v-for="(state, index) in app.accounts" :key="index">{{ accountLabels.get(state) ?? 'Check account' }}</li>
      </ol>
    </details>
    <span v-else-if="app.accounts[0] === 'saved'">1 account</span>
    <span v-else-if="app.accounts[0]">Executor · {{ accountLabels.get(app.accounts[0]) ?? 'Check account' }}</span>
    <span v-else>No linked account</span>
    <span v-if="!saved">· No address saved</span>
  </div>
</template>
