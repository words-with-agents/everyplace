<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import type { TailscalePeer, WorkspaceDetail } from "../Workspace.vue"
import { initialComputerId, online, syncStatus } from "../../utils/computer"
import ComputerDevice from "./ComputerDevice.vue"
import ComputerOverview from "./ComputerOverview.vue"
import CopyPrompt from "./CopyPrompt.vue"

const ComputerActions = defineAsyncComponent(() => import("./ComputerActions.vue"))
const ComputerActivity = defineAsyncComponent(() => import("./ComputerActivity.vue"))
const ComputerEdit = defineAsyncComponent(() => import("./ComputerEdit.vue"))
const ComputerList = defineAsyncComponent(() => import("./ComputerList.vue"))
const ComputerSettings = defineAsyncComponent(() => import("./ComputerSettings.vue"))
const ComputerStorage = defineAsyncComponent(() => import("./ComputerStorage.vue"))
const ComputerSync = defineAsyncComponent(() => import("./ComputerSync.vue"))
const FleetJobs = defineAsyncComponent(() => import("./FleetJobs.vue"))
const JobMap = defineAsyncComponent(() => import("./JobMap.vue"))
const PairModal = defineAsyncComponent(() => import("./PairModal.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void>; machineId?: string; linkedMachineId?: string | null }>()
defineEmits<{ home: [] }>()
const linkedSelection = computed(() => initialComputerId(props.workspace, props.linkedMachineId))
const scope = useComputerScope()
const computerColor = useComputerColor()
const selected = ref<string | null>(scope.value || null)
watch(scope, id => { if (id !== (selected.value ?? "")) select(id || null) })
const machine = computed(() => props.workspace.machines.find(m => m.id === selected.value) ?? null)
const now = useClock(15_000)
const seen = computed(() => formatTimeAgo(new Date(machine.value?.lastSeen ?? 0), {}, now.value))
const needsInput = ref(false)
const labels = { overview: "Overview", sessions: "Sessions", jobs: "Jobs", actions: "Actions", sync: "Sync", settings: "Settings", capacity: "Capacity", storage: "Storage" }
const icons = { overview: "i-lucide-layout-grid", sessions: "i-lucide-activity", actions: "i-lucide-zap", sync: "i-lucide-refresh-cw", storage: "i-lucide-hard-drive", settings: "i-lucide-settings", jobs: "i-lucide-list-video", capacity: "i-lucide-gauge" }
const filter = ref(new Set<string>())
watch(() => props.workspace.machines, machines => {
  for (const id of filter.value) if (!machines.some(m => m.id === id)) filter.value.delete(id)
})
const filtered = computed(() => {
  if (machine.value || tab.value === "overview" || !filter.value.size) return props.workspace
  const machines = props.workspace.machines.filter(m => filter.value.has(m.id))
  return machines.length ? { ...props.workspace, machines } : props.workspace
})
function toggle(id: string) {
  if (!filter.value.delete(id)) filter.value.add(id)
  if (filter.value.size === props.workspace.machines.length) filter.value.clear()
}
const jobs = useComputerJobs(() => machine.value ? [machine.value.id] : props.workspace.machines.map(m => m.id), { poll: false })
// Shown while a computer runs fleetjobs, or could once this browser reaches it.
const hasJobs = computed(() => jobs.reports.value.length > 0 || [...jobs.links.value.values()].some(state => state !== "live"))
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
  filter.value.clear()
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

function showSessions() {
  needsInput.value = false
  tab.value = "sessions"
}
defineExpose({ pair, showSessions, showActions: () => { tab.value = "actions" } })

const { sessions, links, loaded, answer, canSend } = useComputerSessions(() => props.workspace.machines.map(m => m.id))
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
      <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto px-2 py-3" aria-label="Computer pages">
        <button v-for="page in tabs" :key="page" type="button" class="everyplace-nav" :aria-current="page === tab && !needsInput ? 'page' : undefined"
          @click="tab = page; needsInput = false"><UiIcon :name="icons[page]" />{{ labels[page] }}</button>
        <button v-if="sessions.some(s => s.status === 'waiting')" type="button" class="everyplace-nav text-action" @click="select(null, true)">
          <UiIcon name="i-lucide-inbox" />Needs input
        </button>
        <button v-if="machine" type="button" class="everyplace-nav mt-2" @click="select(null); tab = 'overview'">
          <UiIcon name="i-lucide-arrow-left" />All computers
        </button>
        <button type="button" class="everyplace-nav mt-auto" @click="pair()"><UiIcon name="i-lucide-plus" />Add computer</button>
      </nav>
    </aside>
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="min-[661px]:hidden shrink-0 border-b border-default px-6 max-[831px]:px-4 max-[661px]:px-[var(--pad)]">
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

      <div ref="content" class="min-h-0 flex-1 overflow-y-auto px-[var(--pad)] pt-8 pb-12 max-[831px]:py-6">
        <div class="mx-auto max-w-[1040px]">
          <button v-if="machine && tab !== 'overview'" type="button" class="mb-5 flex max-w-full items-center gap-2 rounded-full border border-default px-3 py-1 text-xs hover:bg-muted max-[661px]:hidden" @click="select(null)">
            <ComputerDevice :icon="machine.icon" class="w-7 shrink-0" />
            <span class="truncate">{{ machine.name }}</span><UiIcon name="i-lucide-x" /><span class="sr-only">Show all computers</span>
          </button>
          <div v-if="!machine && tab !== 'overview' && workspace.machines.length > 1" role="group" aria-label="Filter by computer" class="mb-5 flex flex-wrap gap-1.5">
            <button v-for="m in workspace.machines" :key="m.id" type="button" :aria-pressed="filter.has(m.id)" class="flex min-h-8 max-w-full items-center gap-1.5 rounded-full border border-default px-2.5 text-xs hover:bg-muted aria-pressed:bg-elevated pointer-coarse:min-h-11" :class="filter.size > 0 && !filter.has(m.id) && 'text-muted'" @click="toggle(m.id)">
              <span class="size-1.5 shrink-0 rounded-full" :style="{ background: computerColor(m.id) }" /><span class="truncate">{{ m.name }}</span>
            </button>
          </div>
          <p v-if="linkedMachineId !== undefined && !linkedSelection" role="status" class="mb-4 text-sm text-muted">The linked computer is unavailable.</p>
          <div v-if="!workspace.machines.length" class="everyplace-empty">
            <h1 class="computer-heading">Computers</h1>
            <p class="text-sm text-muted">Add your first computer to keep its skills, scripts and instructions in sync.</p>
            <div class="flex flex-wrap gap-2">
              <UiButton icon="i-lucide-plus" label="Add computer" @click="pair()" />
              <CopyPrompt action="pair" :workspace="workspace" />
            </div>
          </div>
          <ComputerOverview v-else-if="tab === 'overview' && !machine" :workspace="workspace" :sessions="sessions" :links="links" @select="select" />
          <FleetJobs v-else-if="tab === 'jobs'" :workspace="filtered" :machine-id="machine?.id" />
          <ComputerActions v-else-if="tab === 'actions'" :workspace="filtered" :machine-id="machine?.id" />
          <ComputerStorage v-else-if="tab === 'storage'" :machines="filtered.machines" />
          <ComputerSync v-else-if="tab === 'sync'" :workspace="filtered" :machine="machine" @refresh="refresh()" @machine="select" />
          <template v-else-if="tab === 'settings'">
            <ComputerSettings
              :links="links"
              v-if="machine" :key="machine.id" :workspace="filtered" :machine="machine" :refresh="refresh"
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
            <p v-if="!loaded && tab !== 'capacity'" role="status" class="text-sm text-muted">Loading activity…</p>
            <ComputerActivity
              v-else :key="machine?.id" :workspace="filtered" :machine="machine" :sessions="sessions" :links="links" :answer="answer" :can-send="canSend"
              :tab="tab" :needs-input="needsInput" @machine="select" @sessions="tab = 'sessions'; needsInput = false" @capacity="tab = 'capacity'"
            />
            <JobMap v-if="tab === 'overview'" class="mt-8" :machines="machine ? [machine] : workspace.machines" />
          </template>
        </div>
      </div>
    </div>

    <LazyUiModal v-if="choosing" v-model:open="choosing" title="Choose a computer" :description="workspace.name">
      <template #body>
        <ComputerList v-if="choosing" v-bind="list" @select="select" @inbox="select(null, true)" @add="pair()" />
      </template>
    </LazyUiModal>
    <ComputerEdit v-if="editing && machine" :workspace="workspace" :machine="machine" @close="editing = false" @refresh="refresh()" />
    <PairModal v-if="pairing" v-model:open="pairing" :target="target" :workspace="workspace" @refresh="refresh()" @joined="select($event); tab = 'overview'" />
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
