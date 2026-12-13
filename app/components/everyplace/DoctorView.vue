<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import { diagnose, startupCost } from "../../../shared/doctor"
import type { Machine, View, WorkspaceDetail } from "../Workspace.vue"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const emit = defineEmits<{ go: [view: View] }>()
const toast = useToast()
const now = useClock(5000)
const pairing = ref(false)
const sending = ref(false)
const intro = { icon: "i-mingcute-stethoscope-line", text: "Pair a computer to check its disk space, memory and synced files from here." }
const findings = computed(() => diagnose(props.workspace, now.value.getTime()))
const startup = computed(() => startupCost(props.workspace))
const empty = computed(() => !props.workspace.machines.length && !findings.value.length && !startup.value.rows.length)
const waiting = (m: Machine) => m.doctor && !m.doctor.result && now.value.getTime() - m.doctor.requestedAt < 90_000
const running = computed(() => props.workspace.machines.some(m => waiting(m) && now.value.getTime() - m.lastSeen < 120_000))

function status(m: Machine) {
  const check = m.doctor
  if (check?.result) return "Checked " + formatTimeAgo(new Date(check.result.completedAt), {}, now.value)
  if (now.value.getTime() - m.lastSeen >= 120_000) return check ? "Queued until next sync" : "Offline"
  if (!check) return "Ready"
  return waiting(m) ? "Waiting for next sync…" : "Restart sync with the latest Everyplace CLI"
}

async function run() {
  sending.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/doctor`, { method: "POST" })
    await props.refresh()
  } catch {
    toast.add({ title: "Couldn't start the check", description: "Check your connection and try again.", color: "error" })
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-8" :class="empty ? 'my-auto py-8' : 'max-w-[45rem]'">
    <PageHeader title="Doctor" :intro="empty ? intro : undefined">
      <template v-if="workspace.machines.length">
        <CopyPrompt action="doctor" :workspace="workspace" />
        <UiButton icon="i-mingcute-stethoscope-line" :label="running ? 'Checking…' : 'Run checks'" :loading="sending || running" @click="run" />
      </template>
      <template v-else>
        <CopyPrompt action="pair" :workspace="workspace" />
        <UiButton icon="i-lucide-plus" label="Pair computer" @click="pairing = true" />
      </template>
    </PageHeader>

    <section v-if="workspace.machines.length" class="space-y-4 text-sm">
      <p class="text-muted">Checks disk space, memory and synced files. Your files stay on each computer.</p>
      <ul class="space-y-3" aria-live="polite">
        <li v-for="machine in workspace.machines" :key="machine.id" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <span class="flex min-w-0 items-center gap-2">
            <UiIcon name="i-mingcute-computer-line" class="text-muted" />
            <span class="truncate font-medium">{{ machine.name }}</span>
          </span>
          <span class="text-muted">{{ status(machine) }}</span>
        </li>
      </ul>
    </section>

    <ul v-if="findings.length">
      <li v-for="(finding, index) in findings" :key="index">
        <button type="button" class="everyplace-row gap-3 py-3" @click="emit('go', finding.view)">
          <UiIcon :name="finding.icon" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
          <span class="min-w-0 flex-1 wrap-anywhere">
            <span class="block font-medium">{{ finding.title }}</span>
            <span class="mt-0.5 block text-[13px] text-muted">{{ finding.detail }}</span>
          </span>
          <span class="sr-only">{{ finding.action }}</span>
          <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
        </button>
      </li>
    </ul>
    <p v-else-if="workspace.machines.length && workspace.machines.every(m => m.doctor?.result)" role="status" class="text-sm text-muted">
      {{ workspace.machines.some(m => m.diskFree == null || m.memoryFree == null) ? "No issues found in available checks. Some resource readings were unavailable." : "No issues found." }}
    </p>

    <details v-if="startup.rows.length" class="text-sm">
      <summary class="cursor-pointer text-muted">Startup context · about {{ startup.total.toLocaleString("en") }} tokens</summary>
      <div class="mt-4 flex flex-col gap-2.5">
        <div v-for="row in startup.rows" :key="row.kind + row.name" class="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3">
          <span class="truncate" :class="row.kind === 'skill' && 'font-mono text-[13px]'">{{ row.name }}</span>
          <span class="h-2 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
            <span class="block h-full rounded-full bg-inverted/70" :style="{ width: `${Math.max(2, (row.tokens / startup.max) * 100)}%` }" />
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ row.tokens.toLocaleString("en") }}</span>
        </div>
        <p v-if="startup.more" class="text-xs text-dimmed">and {{ startup.more }} more</p>
        <p class="text-[13px] text-muted">Includes skill names and descriptions, plus the full text of instructions.</p>
      </div>
    </details>
    <PairModal v-model:open="pairing" :workspace="workspace" @refresh="refresh()" />
  </div>
</template>
