<script setup lang="ts">
// The one search of the signed-in app: pages, computers, library items and catalog apps of the current profile.
import { Command, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList, createCommandController } from "@ui-sdk/vue/command"
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/vue/dialog"
import { refDebounced } from "@vueuse/core"
import AppLogo from "./AppLogo.vue"
import LoadError from "./LoadError.vue"
import type { View } from "../../../shared/workspace-routes"
import { skillFields } from "../../../shared/skill-fields"
import { type PaletteEntry, rankByLabel, rankEntries } from "../../../shared/command-palette"
import { searchCatalog, type CatalogApp } from "../../utils/connection-catalog"
import { connectionSearchText, type ConnectionRow } from "../../utils/connection-migration"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"

export type PaletteTarget =
  | { view: View; item?: string }
  | { app: CatalogApp }
  | { apps: string }

interface Action {
  label: string
  icon: string
  onSelect: () => void
}

interface Entry extends PaletteEntry {
  id: string
  detail?: string
  icon: string
  logo?: number
  target: PaletteTarget | Action
}

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{
  workspace: WorkspaceDetail | null
  pages: readonly { view: View; label: string; icon: string }[]
  actions: Action[]
  rows: ConnectionRow<Item>[]
  catalog?: CatalogApp[]
  catalogStatus: "idle" | "pending" | "success" | "error"
}>()
const emit = defineEmits<{ select: [target: PaletteTarget]; loadCatalog: []; restoreFocus: [] }>()

const command = createCommandController()
const query = ref("")
let pendingTarget: Entry["target"] | undefined
watch(open, visible => { if (visible) query.value = "" })
const term = computed(() => query.value.trim())
const settledTerm = refDebounced(term, 150)
const typing = computed(() => !!term.value && term.value !== settledTerm.value)
const allowed = (view: View) => props.pages.some(page => page.view === view)
const searchingApps = computed(() => open.value && !!term.value && allowed("connections"))
const loadingApps = computed(() => searchingApps.value && props.catalogStatus === "pending")
watch(searchingApps, active => { if (active && props.catalogStatus === "idle") emit("loadCatalog") })

function retryCatalog() {
  command.focus()
  emit("loadCatalog")
}

const kinds = [
  { kind: "skill", view: "skills", title: "Skills", icon: "i-mingcute-book-6-line" },
  { kind: "script", view: "scripts", title: "Scripts", icon: "i-mingcute-terminal-box-line" },
  { kind: "instruction", view: "instructions", title: "Instructions", icon: "i-mingcute-document-line" },
] as const

const EMPTY_ENTRIES: Entry[] = []
const EMPTY_LIBRARY: { title: string; entries: Entry[] }[] = []
const EMPTY_APPS: CatalogApp[] = []
const EMPTY_ITEMS: Item[] = []
const EMPTY_MACHINES: WorkspaceDetail["machines"] = []
const EMPTY_SAVED = new Set<string>()
const appName = (app: CatalogApp) => app.name

const workspaceItems = computed(() => props.workspace?.items ?? EMPTY_ITEMS)
const workspaceMachines = computed(() => props.workspace?.machines ?? EMPTY_MACHINES)
const allowComputers = computed(() => allowed("computers"))
const allowConnections = computed(() => allowed("connections"))
const allowedLibraryKinds = computed<typeof kinds[number][]>((prev) => {
  const next = kinds.filter(({ view }) => allowed(view))
  return prev && prev.length === next.length && prev.every((entry, i) => entry === next[i]) ? prev : next
})

const pageEntries = computed(() => open.value
  ? props.pages.map((page): Entry => ({ id: page.view, label: page.label, icon: page.icon, target: { view: page.view } }))
  : EMPTY_ENTRIES)

const actionEntries = computed(() => open.value
  ? props.actions.map((action): Entry => ({ id: action.label, label: action.label, icon: action.icon, target: action }))
  : EMPTY_ENTRIES)

const computerEntries = computed<Entry[]>((prev) => {
  if (!open.value || !allowComputers.value) return EMPTY_ENTRIES
  const machines = workspaceMachines.value
  if (prev && prev.length === machines.length && prev.every((entry, i) => entry.id === machines[i]!.id && entry.label === machines[i]!.name)) return prev
  return machines.map((machine): Entry => ({
    id: machine.id, label: machine.name, icon: "i-mingcute-computer-line", target: { view: "computers", item: machine.id },
  }))
})

const libraryEntries = computed(() => {
  if (!open.value) return EMPTY_LIBRARY
  const activeKinds = allowedLibraryKinds.value
  if (!activeKinds.length) return EMPTY_LIBRARY
  const byKind = new Map<Item["kind"], { title: string; view: View; icon: string; entries: Entry[] }>()
  for (const entry of activeKinds) {
    byKind.set(entry.kind, { title: entry.title, view: entry.view, icon: entry.icon, entries: [] })
  }
  for (const item of workspaceItems.value) {
    const group = byKind.get(item.kind)
    if (!group) continue
    group.entries.push({
      id: item.id,
      label: item.name,
      keywords: item.source,
      description: item.kind === "skill" ? skillFields(item.body).description : undefined,
      detail: item.source || undefined,
      icon: group.icon,
      target: { view: group.view, item: item.id },
    })
  }
  return activeKinds.map(({ kind }) => {
    const group = byKind.get(kind)!
    return { title: group.title, entries: group.entries }
  })
})

const connectionSlice = computed(() => {
  if (!open.value || !allowConnections.value) return { entries: EMPTY_ENTRIES, saved: EMPTY_SAVED }
  const saved = new Set<string>()
  const entries = props.rows.map((row): Entry => {
    const name = row.app?.name ?? row.items[0]!.name
    saved.add(name.toLowerCase())
    if (row.app) saved.add(row.app.slug)
    return {
      id: row.app?.slug ?? row.items[0]!.id,
      label: name,
      keywords: connectionSearchText(row),
      detail: row.items.length ? row.items[0]!.body.replace(/^https?:\/\//, "").split("/")[0] : "No address saved",
      icon: "i-mingcute-plugin-2-line",
      logo: row.icon,
      target: { view: "connections", item: row.items[0]?.id },
    }
  })
  return { entries, saved }
})

const catalogApps = computed(() => {
  if (!open.value || !allowConnections.value || !props.catalog?.length) return EMPTY_APPS
  const { saved } = connectionSlice.value
  if (!saved.size) return props.catalog
  return props.catalog.filter(app => !saved.has(app.id) && !saved.has(app.name.toLowerCase()))
})

const appLimit = 5
const groups = computed(() => {
  if (!open.value) return []
  const q = term.value
  if (!q) return [{ title: "Pages", entries: pageEntries.value }, { title: "Actions", entries: actionEntries.value }].filter(group => group.entries.length)
  const matches = searchCatalog(catalogApps.value, q, "All categories")
  const appEntries = rankByLabel(matches, appName, q, appLimit).map((app): Entry => ({
    id: app.id, label: app.name, detail: app.url ? "Direct" : "Via Executor", icon: "i-mingcute-plugin-2-line", logo: app.icon, target: { app },
  }))
  // Connections lists every matching app and adds a custom connection with this name or address.
  if (props.catalogStatus === "success" && allowConnections.value) appEntries.push({ id: "all-apps", label: `Find “${q}” in all apps`, detail: matches.length > appLimit ? `${matches.length.toLocaleString("en-US")} apps` : undefined, icon: "i-lucide-search", target: { apps: q } })
  return [
    { title: "Pages", entries: rankEntries(pageEntries.value, q, 4) },
    { title: "Actions", entries: rankEntries(actionEntries.value, q, 5) },
    { title: "Computers", entries: rankEntries(computerEntries.value, q, 5) },
    { title: "Connections", entries: rankEntries(connectionSlice.value.entries, q, 5) },
    ...libraryEntries.value.map(group => ({ title: group.title, entries: rankEntries(group.entries, q, 5) })),
    { title: "Add a connection", entries: appEntries },
  ].filter(group => group.entries.length)
})

// Apps arrive after the first keystroke, so the best match moves to the top once they load.
const highlighted = ref<string | null>(null)
const firstMatch = computed(() => {
  const group = groups.value[0]
  const entry = group?.entries[0]
  return group && entry ? `${group.title}-${entry.id}` : null
})
watch([open, term, firstMatch], () => { highlighted.value = firstMatch.value }, { immediate: true, flush: "post" })

function choose(entry: Entry) {
  if (!open.value) return
  pendingTarget = entry.target
  open.value = false
}

async function restoreFocusAndSelect() {
  const target = pendingTarget
  pendingTarget = undefined
  await nextTick()
  if (open.value) return
  emit("restoreFocus")
  if (!target) return
  if ("onSelect" in target) target.onSelect()
  else emit("select", target)
}
</script>

<template>
  <Dialog v-model:open="open" @open-change-complete="!$event && restoreFocusAndSelect()">
    <DialogBackdrop class="fixed inset-0 z-50 bg-inverted/40 dark:bg-default/75" />
    <!-- ViteHub Kit pads, boxes and sizes dialog and command parts by default, so the resets below keep this one surface. -->
    <DialogContent
      class="fixed inset-x-0 top-[12dvh] bottom-auto z-50 mx-auto my-0 flex max-h-[min(32rem,76dvh)] w-[calc(100%-2rem)] max-w-xl flex-col gap-0 overflow-hidden rounded-xl bg-default p-0 text-default ring-1 ring-surface"
      initial-focus="input" final-focus="none"
    >
      <DialogTitle class="sr-only">Search</DialogTitle>
      <DialogDescription class="sr-only">Find a page, switch libraries or choose an action.</DialogDescription>
      <Command :controller="command" v-model:query="query" v-model:value="highlighted" :filter="false" class="flex min-h-0 w-full flex-col rounded-none border-0 bg-transparent [--icon-size:1.125rem]">
        <div class="flex shrink-0 items-center gap-3 border-b border-default px-4">
          <UiIcon name="i-lucide-search" class="shrink-0 text-dimmed" />
          <CommandInput
            @keydown.esc.capture="!$event.isComposing && (open = false)"
            class="h-13 min-w-0 flex-1 border-0 bg-transparent px-0 text-base outline-none placeholder:text-dimmed"
            :placeholder="workspace ? 'Search pages, actions, skills and computers' : 'Search organizations and actions'"
            aria-label="Search"
          />
          <kbd class="hidden rounded border border-default px-1.5 font-mono text-xs text-dimmed sm:block">Esc</kbd>
        </div>
        <LoadError
          v-if="searchingApps && catalogStatus === 'error'"
          title="App catalog unavailable"
          :description="groups.length ? 'You can still use the profile results below.' : 'You can still search your profile.'"
          label="Retry apps"
          @retry="retryCatalog"
        />
        <UiEmpty v-else-if="!groups.length && !loadingApps" size="sm" title="No matches" description="Try a shorter name or check the spelling.">
          <template #icon><UiIcon name="i-lucide-search-x" /></template>
        </UiEmpty>
        <CommandList v-show="groups.length" class="max-h-none min-h-0 overflow-y-auto overscroll-contain p-1.5">
          <CommandGroup v-for="group in groups" :key="group.title">
            <CommandGroupLabel class="px-2.5 pt-2 pb-1 text-xs font-medium text-dimmed">{{ group.title }}</CommandGroupLabel>
            <CommandItem
              v-for="entry in group.entries" :key="`${group.title}-${entry.id}`" :value="`${group.title}-${entry.id}`"
              class="palette-item" @select="choose(entry)"
            >
              <AppLogo v-if="entry.logo !== undefined" :icon="entry.logo" :wait="typing" />
              <UiIcon v-else :name="entry.icon" class="shrink-0 text-muted" />
              <span class="min-w-0 truncate">{{ entry.label }}</span>
              <span v-if="entry.detail" class="ml-auto min-w-0 shrink truncate text-xs text-dimmed">{{ entry.detail }}</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
        <p v-if="loadingApps" role="status" class="shrink-0 px-4 py-3 text-sm text-muted">Loading apps…</p>
      </Command>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.palette-item {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-height: 2.5rem;
  padding: 0 0.625rem;
  border-radius: 0.375rem;
  font-size: 0.875rem;
  cursor: pointer;
  outline: none;
}
.palette-item[data-highlighted] {
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
}
@media (pointer: coarse) {
  .palette-item { min-height: 2.75rem; }
}
</style>
