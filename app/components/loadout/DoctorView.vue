<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
// Doctor reads only what the workspace already knows, what computers last reported and what the library holds, and
// ranks what needs a person first. Context cost estimates tokens as characters / 4.
import { diagnose, startupCost } from "../../../shared/doctor"
import LocalReport from "./LocalReport.vue"
import type { View, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ go: [view: View] }>()
const now = useClock(30_000)

const findings = computed(() => diagnose(props.workspace, now.value.getTime()))
const startup = computed(() => startupCost(props.workspace))
</script>

<template>
  <div class="flex flex-col gap-8">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0 flex-1 basis-72">
        <h1 class="text-3xl font-semibold tracking-tight">Doctor</h1>
        <p class="mt-1.5 text-sm text-muted">Checks this workspace's computers and library, from what each computer last reported.</p>
      </div>
      <CopyPrompt action="doctor" :workspace="workspace" />
    </div>

    <section class="flex flex-col gap-3">
      <h2 class="text-sm font-semibold">Findings</h2>
      <p v-if="!findings.length" class="text-sm text-muted">
        {{ workspace.machines.length ? "No problems in the latest reports." : "Pair a computer to check its disk, memory and sync." }}
      </p>
      <ul v-else class="divide-y divide-default border-t border-default">
        <li v-for="finding in findings" :key="finding.title" class="flex flex-wrap items-start gap-x-4 gap-y-2 py-4">
          <UiIcon :name="finding.icon" class="mt-0.5 shrink-0" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
          <div class="min-w-0 flex-1 basis-60">
            <p class="text-sm font-medium">{{ finding.title }}</p>
            <p class="text-sm text-muted">{{ finding.detail }}</p>
          </div>
          <UiButton class="rounded-full" variant="outline" size="sm" :label="finding.action" @click="emit('go', finding.view)" />
        </li>
      </ul>
    </section>

    <section v-if="startup.rows.length" class="flex flex-col gap-3">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-sm font-semibold">Context at startup</h2>
        <p class="text-xs text-muted tabular-nums">About {{ startup.total.toLocaleString("en") }} tokens before the first message</p>
      </div>
      <div class="flex flex-col gap-2.5">
        <div v-for="row in startup.rows" :key="row.kind + row.name" class="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3 text-sm">
          <span class="truncate" :class="row.kind === 'skill' && 'font-mono text-[13px]'">{{ row.name }}</span>
          <span class="h-2 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
            <span class="block h-full rounded-full bg-inverted/70" :style="{ width: `${Math.max(2, (row.tokens / startup.max) * 100)}%` }" />
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ row.tokens.toLocaleString("en") }}</span>
        </div>
        <p v-if="startup.more" class="text-xs text-dimmed">and {{ startup.more }} more</p>
        <p class="border-t border-default pt-3 text-xs text-muted">
          Skills cost their name and description until an agent opens one. Instructions load in full every session.
        </p>
      </div>
    </section>
    <LocalReport />
  </div>
</template>
