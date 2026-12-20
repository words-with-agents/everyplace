<script setup lang="ts">
// The one search of the signed-in app: pages, computers, library items and catalog apps of the current profile.
import { Command, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList, createCommandController } from "@ui-sdk/vue/command"
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/vue/dialog"
import { Empty } from "vite-hub/ui"
import LoadError from "./LoadError.vue"
import type { View } from "../../../shared/workspace-routes"
import { skillFields } from "../../../shared/skill-fields"
import { type PaletteEntry, rankEntries, rankMatches } from "../../../shared/command-palette"
import { logoStyle, searchCatalog, type CatalogApp } from "../../utils/connection-catalog"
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
const allowed = (view: View) => props.pages.some(page => page.view === view)
const searchingApps = computed(() => open.value && !!term.value && allowed("connections"))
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

const emptySources = {
  pages: [] as Entry[],
  actions: [] as Entry[],
  computers: [] as Entry[],
  connections: [] as Entry[],
  library: [] as { title: string; entries: Entry[] }[],
  apps: [] as CatalogApp[],
}

const sources = computed(() => {
  if (!open.value) return emptySources
  const items = props.workspace?.items ?? []
  const library = kinds.filter(({ view }) => allowed(view)).map(({ kind, view, title, icon }) => ({
    title,
    entries: items.filter(item => item.kind === kind).map((item): Entry => ({
      id: item.id,
      label: item.name,
      keywords: item.source,
      description: kind === "skill" ? skillFields(item.body).description : undefined,
      detail: item.source || undefined,
      icon,
      target: { view, item: item.id },
    })),
  }))
  const saved = new Set<string>()
  const connections = (allowed("connections") ? props.rows : []).map((row): Entry => {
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
  return {
    pages: props.pages.map((page): Entry => ({ id: page.view, label: page.label, icon: page.icon, target: { view: page.view } })),
    actions: props.actions.map((action): Entry => ({ id: action.label, label: action.label, icon: action.icon, target: action })),
    computers: (allowed("computers") ? props.workspace?.machines ?? [] : []).map((machine): Entry => ({
      id: machine.id, label: machine.name, icon: "i-mingcute-computer-line", target: { view: "computers", item: machine.id },
    })),
    connections,
    library,
    apps: (allowed("connections") ? props.catalog ?? [] : []).filter(app => !saved.has(app.id) && !saved.has(app.name.toLowerCase())),
  }
})

const appLimit = 5
const groups = computed(() => {
  if (!open.value) return []
  const q = term.value
  const { pages, actions, computers, connections, library, apps } = sources.value
  if (!q) return [{ title: "Pages", entries: pages }, { title: "Actions", entries: actions }].filter(group => group.entries.length)
  const matches = searchCatalog(apps, q, "All categories")
  const appEntries = rankMatches(matches.map((app): Entry => ({
    id: app.id, label: app.name, detail: app.url ? "Direct" : "Via Executor", icon: "i-mingcute-plugin-2-line", logo: app.icon, target: { app },
  })), q, appLimit)
  // Connections lists every matching app and adds a custom connection with this name or address.
  if (props.catalogStatus === "success" && allowed("connections")) appEntries.push({ id: "all-apps", label: `Find “${q}” in all apps`, detail: matches.length > appLimit ? `${matches.length.toLocaleString("en-US")} apps` : undefined, icon: "i-lucide-search", target: { apps: q } })
  return [
    { title: "Pages", entries: rankEntries(pages, q, 4) },
    { title: "Actions", entries: rankEntries(actions, q, 5) },
    { title: "Computers", entries: rankEntries(computers, q, 5) },
    { title: "Connections", entries: rankEntries(connections, q, 5) },
    ...library.map(group => ({ title: group.title, entries: rankEntries(group.entries, q, 5) })),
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
    <DialogContent
      class="fixed top-[12dvh] left-1/2 z-50 flex max-h-[min(32rem,76dvh)] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-xl bg-default text-default ring-1 ring-surface"
      initial-focus="input" final-focus="none"
    >
      <DialogTitle class="sr-only">Search</DialogTitle>
      <DialogDescription class="sr-only">Find a page, switch libraries or choose an action.</DialogDescription>
      <Command :controller="command" v-model:query="query" v-model:value="highlighted" :filter="false" class="flex min-h-0 flex-col">
        <div class="flex items-center gap-2 border-b border-default px-4">
          <UiIcon name="i-lucide-search" class="shrink-0 text-dimmed" />
          <CommandInput
            @keydown.esc.capture="!$event.isComposing && (open = false)"
            class="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-dimmed pointer-coarse:text-base"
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
        <p v-else-if="searchingApps && catalogStatus === 'pending'" role="status" class="px-4 py-3 text-sm text-muted">Loading apps…</p>
        <Empty v-else-if="!groups.length" size="sm" title="No matches" description="Try a shorter name or check the spelling.">
          <template #icon><UiIcon name="i-lucide-search-x" /></template>
        </Empty>
        <CommandList v-show="groups.length" class="min-h-0 overflow-y-auto overscroll-contain p-2">
          <CommandGroup v-for="group in groups" :key="group.title">
            <CommandGroupLabel class="px-2 pt-2 pb-1 text-xs font-medium text-dimmed">{{ group.title }}</CommandGroupLabel>
            <CommandItem
              v-for="entry in group.entries" :key="`${group.title}-${entry.id}`" :value="`${group.title}-${entry.id}`"
              class="palette-item" @select="choose(entry)"
            >
              <span v-if="entry.logo !== undefined" class="app-logo" :style="logoStyle(entry.logo)" aria-hidden="true" />
              <UiIcon v-else :name="entry.icon" class="shrink-0 text-muted" />
              <span class="min-w-0 truncate">{{ entry.label }}</span>
              <span v-if="entry.detail" class="ml-auto min-w-0 shrink truncate text-xs text-dimmed">{{ entry.detail }}</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.palette-item {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  min-height: 2.25rem;
  padding: 0 0.5rem;
  border-radius: 0.5rem;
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
