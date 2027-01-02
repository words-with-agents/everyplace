<script setup lang="ts">
import { runBlocker } from "../../../shared/computer-runs"
import type { Machine } from "../Workspace.vue"

/** Says at the top of a form what is missing before a run can start, so nobody fills it in for nothing. */
const props = defineProps<{ machines: Machine[]; machineId: string; provider: string; project: string; needsT3?: boolean }>()
const blocker = computed(() => runBlocker(props.machines, props.machineId, !props.provider.trim() || !props.project.trim(), props.provider.trim(), props.needsT3))
</script>

<template>
  <p v-if="blocker" role="status" class="flex items-start gap-2 rounded-lg bg-elevated px-3 py-2">
    <UiIcon name="i-lucide-triangle-alert" class="mt-0.5 shrink-0 text-warning" />
    <span class="wrap-anywhere">{{ blocker.text }}<template v-if="blocker.command">{{ " " }}<code class="select-all">{{ blocker.command }}</code></template></span>
  </p>
</template>
