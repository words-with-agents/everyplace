<script setup lang="ts">
import { useDocumentVisibility, useIntervalFn, useTimeAgo } from "@vueuse/core"
import type { ComputerSession } from "../../../shared/computer-activity"
import type { TailscalePeer, WorkspaceDetail } from "../Workspace.vue"
import { initialComputerId, online, syncStatus } from "../../utils/computer"
import ComputerActions from "./ComputerActions.vue"
import ComputerActivity from "./ComputerActivity.vue"
import ComputerDevice from "./ComputerDevice.vue"
import ComputerEdit from "./ComputerEdit.vue"
import ComputerList from "./ComputerList.vue"
import ComputerSettings from "./ComputerSettings.vue"
import ComputerStorage from "./ComputerStorage.vue"
import ComputerSync from "./ComputerSync.vue"
import CopyPrompt from "./CopyPrompt.vue"
import FleetJobs from "./FleetJobs.vue"
import JobMap from "./JobMap.vue"
import LoadError from "./LoadError.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void>; machineId?: string; linkedMachineId?: string | null }>()
defineEmits<{ home: [] }>()
const linkedSelection = computed(() => initialComputerId(props.workspace, props.linkedMachineId))
const scope = useComputerScope()
const selected = ref<string | null>(scope.value || null)
watch(scope, id => { if (id !== (selected.value ?? "")) select(id || null) })
const machine = computed(() => props.workspace.machines.find(m => m.id === selected.value) ?? null)
const now = useClock(15_000)
const seen = useTimeAgo(() => machine.value?.lastSeen ?? 0)
const needsInput = ref(false)
const labels = { overview: "Overview", sessions: "Sessions", jobs: "Jobs", actions: "Actions", sync: "Sync", settings: "Settings", capacity: "Capacity", storage: "Storage" }
const hasJobs = computed(() => machine.value?.sharesJobs ?? props.workspace.machines.some(m => m.sharesJobs))
const tabs = computed<(keyof typeof labels)[]>(() => [
  "overview", "sessions", ...(hasJobs.value ? ["jobs" as const] : []), "actions", "sync", ...(machine.value ? ["settings" as const] : ["capacity" as const, "storage" as const]),
])
const tab = ref<keyof typeof labels>("overview")
const content = ref<HTMLElement>()
const editing = ref(false)
const choosing = ref(false)

function select(id: string | null, inbox = false) {
  choosing.value = false
  selected.value = id
  scope.value = id ?? ""
  if (inbox) tab.value = "sessions"
  else if (needsInput.value || !tabs.value.includes(tab.value)) tab.value = "overview"
  needsInput.value = inbox
}
watch(hasJobs, enabled => {
  if (!enabled && tab.value === "jobs") tab.value = "overview"
})
watch(machine, current => {
  if (!current && selected.value) {
    editing.value = false
    select(null)
  }
})
watch([tab, selected, needsInput], () => content.value?.scrollTo(0, 0))
watch([() => props.linkedMachineId, linkedSelection], ([id]) => {
  if (id !== undefined) select(linkedSelection.value)
}, { immediate: true })
// The search opens a computer through ?item=. Clearing it once applied lets the same choice select it again.
const route = useRoute()
const router = useRouter()
function openRequested(id?: string) {
  if (!id) return
  if (props.linkedMachineId !== undefined) return
  select(id)
  void router.replace({ path: route.path, query: { ...route.query, item: undefined } })
}
onMounted(() => openRequested(props.machineId))
watch(() => props.machineId, openRequested)

const pairing = ref(false)
const target = shallowRef<{ peer: TailscalePeer; source: string }>()
function pair(peer?: TailscalePeer, source = "") {
  choosing.value = false
  target.value = peer ? { peer, source } : undefined
  pairing.value = true
}

function showJobs() {
  needsInput.value = false
  tab.value = "jobs"
}
defineExpose({ pair, showJobs })

const { data, error, status, refresh: refreshActivity } = useLazyFetch<{ sessions: ComputerSession[] }>(
  `/api/workspaces/${props.workspace.id}/activity`, { server: false, deep: false },
)
const sessions = computed(() => {
  const ids = new Set(props.workspace.machines.map(m => m.id))
  return data.value?.sessions.filter(session => ids.has(session.machineId)) ?? []
})
const visibility = useDocumentVisibility()
function poll() {
  if (visibility.value === "visible" && status.value !== "pending") void refreshActivity()
}
watch(visibility, poll)
useIntervalFn(poll, 5000)
const list = computed(() => ({ workspace: props.workspace, sessions: sessions.value, selected: machine.value?.id ?? null, needsInput: needsInput.value }))
</script>

<template>
  <div class="computers flex h-full min-w-0">
    <aside class="explorer-list hidden w-[182px] shrink-0 flex-col border-r border-default bg-(--sidebar) min-[661px]:flex min-[831px]:w-[208px]">
      <nav class="flex h-[var(--bar)] shrink-0 items-center gap-2.5 border-b border-default px-4 text-sm max-[831px]:gap-1.5 max-[831px]:px-3 max-[831px]:text-xs" aria-label="Breadcrumb">
        <button type="button" class="truncate hover:underline" @click="$emit('home')">{{ workspace.name }}</button>
        <span aria-hidden="true" class="text-dimmed">/</span>
        <span class="font-semibold">Computers</span>
      </nav>
      <ComputerList v-bind="list" class="overflow-y-auto px-2 py-2.5 max-[831px]:px-1.5" @select="select" @inbox="select(null, true)" @add="pair()" />
    </aside>
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="shrink-0 border-b border-default px-6 max-[831px]:px-4 max-[661px]:px-[var(--pad)]">
        <div class="flex items-center min-[661px]:hidden">
          <slot />
          <button type="button" class="flex min-w-0 items-center gap-1.5 text-sm" aria-label="Choose computer" @click="choosing = true">
            <span class="truncate">{{ machine?.name ?? (needsInput ? "Needs input" : "All computers") }}</span>
            <UiIcon name="i-lucide-chevron-down" />
          </button>
          <UiButton class="-mr-3 ml-auto min-h-11 min-w-11" variant="ghost" icon="i-lucide-plus" aria-label="Add computer" @click="pair()" />
        </div>
        <nav v-if="workspace.machines.length" class="flex h-[calc(var(--bar)-1px)] gap-6 max-[831px]:gap-4 max-[661px]:h-auto max-[661px]:justify-between max-[661px]:gap-4 max-[661px]:min-h-[39px] max-[661px]:overflow-x-auto max-[661px]:[scrollbar-width:none]" aria-label="Computer pages">
          <button
            v-for="page in tabs" :key="page" type="button" class="computer-tab" :aria-current="page === tab ? 'page' : undefined"
            @click="tab = page; needsInput = false"
          >{{ labels[page] }}</button>
        </nav>
      </header>

      <div ref="content" class="min-h-0 flex-1 overflow-y-auto px-[var(--pad)] pt-10 pb-12 max-[831px]:py-6">
        <div class="mx-auto max-w-[780px]">
          <p v-if="linkedMachineId !== undefined && !linkedSelection" role="status" class="mb-4 text-sm text-muted">The linked computer is unavailable.</p>
          <div v-if="!workspace.machines.length" class="everyplace-empty">
            <h1 class="computer-heading">Computers</h1>
            <p class="text-sm text-muted">Add your first computer to keep its skills, scripts and instructions in sync.</p>
            <div class="flex flex-wrap gap-2">
              <UiButton icon="i-lucide-plus" label="Add computer" @click="pair()" />
              <CopyPrompt action="pair" :workspace="workspace" />
            </div>
          </div>
          <FleetJobs v-else-if="tab === 'jobs'" :workspace="workspace" :machine-id="machine?.id" />
          <ComputerActions v-else-if="tab === 'actions'" :workspace="workspace" :machine-id="machine?.id" />
          <ComputerStorage v-else-if="tab === 'storage'" :machines="workspace.machines" />
          <ComputerSync v-else-if="tab === 'sync'" :workspace="workspace" :machine="machine" @refresh="refresh()" @machine="select" />
          <template v-else-if="tab === 'settings'">
            <ComputerSettings
              v-if="machine" :key="machine.id" :workspace="workspace" :machine="machine" :refresh="refresh"
              @edit="editing = true" @pair="pair($event, machine.name)"
            />
          </template>
          <template v-else>
            <div v-if="tab === 'overview' && machine" class="mb-10 flex items-center gap-6 max-[831px]:mb-6 max-[831px]:gap-4 max-[661px]:gap-4 max-[376px]:gap-2.5">
              <button type="button" class="shrink-0 transition-transform hover:scale-105" aria-label="Change computer icon" @click="editing = true">
                <ComputerDevice :icon="machine.icon" class="w-[106px] max-[831px]:w-[84px] max-[661px]:w-[70px] max-[376px]:w-[53px]" />
              </button>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <h1 class="computer-heading wrap-anywhere">{{ machine.name }}</h1>
                  <UiButton variant="ghost" icon="i-lucide-pencil" aria-label="Edit computer" title="Edit name and icon" class="text-muted" @click="editing = true" />
                </div>
                <div class="computer-status mt-1 flex flex-wrap items-center text-sm text-muted max-[661px]:mt-0 max-[661px]:text-xs">
                  <span class="inline-flex items-center gap-1.5">
                    <span class="size-[7px] rounded-full" :class="online(machine, now) ? 'bg-inverted' : 'bg-quiet'" />
                    {{ online(machine, now) ? "Online" : `Seen ${seen}` }}
                  </span>
                  <span v-if="workspace.primaryMachineId === machine.id">Primary</span>
                  <button type="button" class="hover:underline" @click="tab = 'sync'">{{ syncStatus(machine, workspace.revision, now).label }}</button>
                </div>
              </div>
            </div>
            <LoadError
              v-if="error && tab !== 'capacity'" title="Computer activity unavailable" label="Retry activity"
              :loading="status === 'pending'" @retry="refreshActivity()"
            />
            <p v-else-if="!data && tab !== 'capacity'" role="status" class="text-sm text-muted">Loading activity…</p>
            <ComputerActivity
              v-else :key="machine?.id" :workspace="workspace" :machine="machine" :sessions="sessions" :tab="tab" :needs-input="needsInput"
              @machine="select" @sessions="tab = 'sessions'; needsInput = false" @capacity="tab = 'capacity'" @refresh="refreshActivity()"
            />
            <JobMap v-if="tab === 'overview'" class="mt-8" :machines="machine ? [machine] : workspace.machines" />
          </template>
        </div>
      </div>
    </div>

    <UiModal v-model:open="choosing" title="Choose a computer" :description="workspace.name">
      <template #body>
        <ComputerList v-bind="list" @select="select" @inbox="select(null, true)" @add="pair()" />
      </template>
    </UiModal>
    <ComputerEdit v-if="editing && machine" :workspace="workspace" :machine="machine" @close="editing = false" @refresh="refresh()" />
    <PairModal v-model:open="pairing" :target="target" :workspace="workspace" @refresh="refresh()" @joined="select($event); tab = 'overview'" />
  </div>
</template>

<style scoped>
.computers { --bar: var(--explorer-bar-height); --pad: 48px; }
.computer-tab {
  position: relative;
  flex-shrink: 0;
  color: var(--ui-text-muted);
  font-size: var(--text-sm);
  font-weight: 500;
}
.computer-tab:hover, .computer-tab[aria-current] { color: var(--ui-text-highlighted); }
.computer-tab[aria-current]::after {
  content: "";
  position: absolute;
  inset: auto 0 -1px;
  height: 2px;
  background: currentColor;
}
.computer-status > * + *::before { content: "·"; margin-inline: 8px; color: var(--ui-text-dimmed); }
@media (max-width: 1020px) { .computers { --pad: 28px; } }
@media (max-width: 830px) { .computers { --bar: 50px; --pad: 20px; } }
@media (max-width: 660px) {
  .computers { --pad: 20px; }
  .computer-status > * + *::before { margin-inline: 4px; }
}
@media (max-width: 375px) {
  .computers { --pad: 12px; }
  .computer-tab { font-size: var(--text-xs); }
}
</style>
