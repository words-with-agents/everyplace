<script setup lang="ts">
// Which project each computer is building right now, from the jobs it reported. Shown only when one reports a job.
import type { Machine } from "../Workspace.vue"

const props = defineProps<{ machines: Machine[] }>()
const busy = computed(() => props.machines.filter((machine) => machine.jobs.length))
</script>

<template>
  <section v-if="busy.length" class="loadout-card p-5">
    <div class="mb-4 flex items-baseline justify-between gap-4">
      <h2 class="text-sm font-semibold">Running jobs</h2>
      <p class="text-xs text-muted">From each computer's last report</p>
    </div>
    <div class="loadout-jobs">
      <template v-for="machine in busy" :key="machine.id">
        <div class="flex min-w-0 items-center gap-2 rounded-full border border-default px-3 py-1.5 text-sm">
          <UIcon name="i-lucide-monitor" class="size-4 shrink-0 text-muted" />
          <span class="truncate font-medium">{{ machine.name }}</span>
        </div>
        <div class="loadout-jobs-wire" aria-hidden="true" />
        <ul class="flex flex-wrap gap-2" :aria-label="`Jobs on ${machine.name}`">
          <li
            v-for="job in machine.jobs"
            :key="job"
            class="inline-flex items-center gap-1.5 rounded-full bg-elevated px-3 py-1.5 font-mono text-xs"
          >
            <UIcon name="i-lucide-loader-circle" class="size-3.5 animate-spin text-muted motion-reduce:animate-none" />
            {{ job }}
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>
