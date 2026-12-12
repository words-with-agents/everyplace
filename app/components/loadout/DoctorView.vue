<script setup lang="ts">
import PageHeader from "./PageHeader.vue"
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
  <div class="flex max-w-[45rem] flex-col gap-9">
    <PageHeader title="Doctor">
      <CopyPrompt action="doctor" :workspace="workspace" />
    </PageHeader>

    <section class="flex flex-col gap-3">
      <h2 class="text-sm font-semibold">Findings</h2>
      <p v-if="!findings.length" class="text-sm text-muted">
        {{ workspace.machines.length ? "No problems in the latest reports." : "Pair a computer to check its disk, memory and sync." }}
      </p>
      <ul v-else>
        <li v-for="finding in findings" :key="finding.title">
          <button type="button" class="loadout-row gap-3 py-3" @click="emit('go', finding.view)">
            <UiIcon :name="finding.icon" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
            <span class="min-w-0 flex-1 wrap-anywhere">
              <span class="block font-medium">{{ finding.title }}</span>
              <span class="mt-0.5 block text-[13px] text-dimmed">{{ finding.detail }}</span>
            </span>
            <span class="sr-only">{{ finding.action }}</span>
            <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
          </button>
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
        <p class="pt-2 text-[13px] text-dimmed">
          Skills cost their name and description until an agent opens one. Instructions load in full every session.
        </p>
      </div>
    </section>
    <LocalReport />
  </div>
</template>
