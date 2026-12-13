<script setup lang="ts">
import { availableUpdates } from "../../utils/skill-review"
import { estimateTokens } from "@loadsheet/core"
import { skillFields } from "../../../shared/skill-fields"
import { summarize, type UsageRow } from "../../../shared/usage-view"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import AddSkillForm from "./AddSkillForm.vue"
import CopyPrompt from "./CopyPrompt.vue"
import ItemEditor from "./ItemEditor.vue"
import SkillOrganizations from "./SkillOrganizations.vue"
import SkillLibraryControls from "./SkillLibraryControls.vue"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{ workspace: WorkspaceDetail; adding: boolean; itemId?: string }>()
const emit = defineEmits<{ refresh: []; go: [view: "skills" | "add-skill"]; created: [itemId: string] }>()
const intro = { icon: "i-mingcute-book-6-line", text: "Write a skill or import one from GitHub, npm or a skill index." }
const skills = computed(() => props.workspace.items
  .filter(item => item.kind === "skill")
  .map(item => ({ ...item, description: skillFields(item.body).description }))
  .sort((a, b) => a.name.localeCompare(b.name)))
const selection = ref<string | null>()
const selectedId = computed(() => selection.value === undefined ? props.itemId : selection.value)
const selected = computed(() => skills.value.find(skill => skill.id === selectedId.value))
const editor = ref<InstanceType<typeof ItemEditor>>()
const finishEditing = () => editor.value?.finishEditing() ?? Promise.resolve(true)
defineExpose({ finishEditing })
async function select(id?: string) {
  if (!await finishEditing()) return
  selection.value = id ?? null
}

const updates = shallowRef(new Map<string, number>())
async function accepted(itemId: string) {
  query.value = ""
  await select(itemId)
  emit("refresh")
}

const origins = [
  { id: "shared", label: "Shared with me", icon: "i-lucide-users" },
  { id: "written", label: "Written here", icon: "i-lucide-pencil-line" },
  { id: "github", label: "GitHub", icon: "i-simple-icons-github" },
  { id: "npm", label: "npm", icon: "i-simple-icons-npm" },
  { id: "index", label: "Skill index", icon: "i-lucide-globe" },
  { id: "file", label: "Imported files", icon: "i-lucide-files" },
]
function origin(skill: Item) {
  if (skill.shared) return "shared"
  if (!skill.source) return "written"
  const prefix = skill.source.split(":")[0]
  return prefix === "github" || prefix === "npm" || prefix === "index" ? prefix : "file"
}
const query = ref("")
const visible = computed(() => {
  const q = query.value.trim().toLowerCase()
  return skills.value.filter(skill => !q || [skill.name, skill.source, skill.description].some(value => value.toLowerCase().includes(q)))
})
const groups = computed(() => origins.map(group => ({
  ...group, items: visible.value.filter(skill => origin(skill) === group.id),
})).filter(group => group.items.length))

const { data, error } = useLazyFetch<{ rows: UsageRow[] }>(`/api/workspaces/${props.workspace.id}/usage`, { server: false })
const now = useClock(60_000)
const summary = computed(() => summarize(data.value?.rows ?? [], {
  range: 30, now: now.value.getTime(), skillNames: skills.value.map(skill => skill.name),
}))
const usage = computed(() => new Map(summary.value.skills.map(row => [row.name, row])))
const filter = ref("all")
const columns = [
  { key: "name", label: "Skill" },
  { key: "calls", label: "Calls · 30d" },
  { key: "tokens", label: "Est. tokens" },
] as const
type SortKey = typeof columns[number]["key"]
const sort = ref<SortKey>("name")
const descending = ref(false)
function sortBy(key: SortKey) {
  descending.value = key === sort.value ? !descending.value : key !== "name"
  sort.value = key
}
const rows = computed(() => visible.value.map(skill => ({
  skill, calls: usage.value.get(skill.name)?.calls, errors: usage.value.get(skill.name)?.errors,
  tokens: estimateTokens(skill.body.length),
})).filter(row => {
  if (summary.value.empty || filter.value === "all") return true
  return filter.value === "missing" ? row.calls === 0 : row.errors
}).sort((a, b) => {
  const key = sort.value
  const comparison = key === "name" ? a.skill.name.localeCompare(b.skill.name) : (a[key] ?? -1) - (b[key] ?? -1)
  return descending.value ? -comparison : comparison
}))

function created(item: Item) {
  emit("created", item.id)
}
function deleted() {
  selection.value = null
  emit("refresh")
}
</script>

<template>
  <AddSkillForm v-if="adding" :workspace="workspace" @cancel="emit('go', 'skills')" @created="created" @refresh="emit('refresh')" />
  <div v-else-if="!skills.length" class="my-auto py-8">
    <PageHeader title="Skills" :intro="intro">
      <CopyPrompt action="skill" :workspace="workspace" />
      <SkillOrganizations :workspace="workspace" @installed="accepted" @refresh="emit('refresh')" />
      <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
      <UiButton icon="i-lucide-plus" label="Add skill" @click="emit('go', 'add-skill')" />
    </PageHeader>
  </div>
  <div v-else class="grid min-w-0 flex-1 items-start gap-5 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-8">
    <aside class="flex min-w-0 flex-col gap-3 lg:sticky lg:top-5 lg:max-h-[calc(100dvh-3rem)]" :class="selected && 'max-lg:hidden'" aria-label="Skill list">
      <div class="flex items-center gap-1">
        <h1 tabindex="-1" class="mr-auto text-lg font-semibold">Skills</h1>
        <CopyPrompt action="skill" :workspace="workspace" />
        <UiButton icon="i-lucide-plus" size="sm" variant="ghost" aria-label="Add skill" @click="emit('go', 'add-skill')" />
      </div>
      <UiInput v-model="query" icon="i-lucide-search" placeholder="Search skills or sources" aria-label="Search skills" />
      <SkillOrganizations :workspace="workspace" @installed="accepted" @refresh="emit('refresh')" />
      <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
      <nav class="hidden min-h-0 overflow-y-auto lg:block" aria-label="Skills">
        <button type="button" class="everyplace-nav" :aria-current="!selected ? 'page' : undefined" @click="select()">
          <UiIcon name="i-lucide-layout-grid" />All skills<span class="everyplace-count">{{ visible.length }}</span>
        </button>
        <section v-for="group in groups" :key="group.id">
          <h2 class="everyplace-section flex items-center gap-2"><UiIcon :name="group.icon" />{{ group.label }}</h2>
          <button
            v-for="skill in group.items" :key="skill.id" type="button" class="everyplace-nav"
            :aria-current="selectedId === skill.id ? 'page' : undefined" @click="select(skill.id)"
          >
            <span class="truncate font-mono text-[13px]">{{ skill.name }}</span>
            <span v-if="updates.has(skill.id)" class="shrink-0 text-xs text-muted">v{{ updates.get(skill.id) }} available</span>
          </button>
        </section>
        <p v-if="!visible.length" class="px-2 py-4 text-sm text-muted">No matching skills.</p>
      </nav>
    </aside>
    <div v-if="selected" class="min-w-0">
      <UiButton class="lg:hidden" variant="ghost" icon="i-lucide-arrow-left" label="All skills" @click="select()" />
      <ItemEditor ref="editor" :key="selected.id" :item="selected" :update-version="updates.get(selected.id)" :workspace="workspace" @saved="emit('refresh')" @deleted="deleted" @refresh="emit('refresh')" />
    </div>
    <section v-else class="min-w-0">
      <div class="mb-5 flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-lg font-semibold">Skills <span class="text-sm font-normal text-muted">{{ rows.length }}</span></h2>
        <select v-if="!summary.empty" v-model="filter" aria-label="Filter by activity in the last 30 days" aria-describedby="skill-usage-scope" class="rounded-md border border-default bg-default px-2 py-1 text-sm">
          <option value="all">All activity</option>
          <option value="missing">No reported calls</option>
          <option value="errors">With reported skill errors</option>
        </select>
      </div>
      <table class="w-full table-fixed text-left text-sm">
        <thead>
          <tr>
            <th
              v-for="col in columns" :key="col.key" scope="col" class="pb-2 text-xs font-medium text-muted"
              :class="col.key !== 'name' && 'w-20 text-right sm:w-28'"
              :aria-sort="sort === col.key ? (descending ? 'descending' : 'ascending') : undefined"
            >
              <button type="button" class="cursor-pointer hover:text-default" @click="sortBy(col.key)">
                {{ col.label }}<UiIcon v-if="sort === col.key" :name="descending ? 'i-lucide-arrow-down' : 'i-lucide-arrow-up'" />
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.skill.id" class="border-t border-default hover:bg-muted">
            <th scope="row" class="pr-3 text-left font-normal">
              <button type="button" class="block w-full cursor-pointer py-3 text-left" @click="select(row.skill.id)">
                <span class="block truncate font-mono text-[13px] font-medium">{{ row.skill.name }}</span>
                <span v-if="updates.has(row.skill.id)" class="block text-xs text-success">v{{ updates.get(row.skill.id) }} available</span>
                <span class="block truncate text-xs text-muted">{{ row.skill.description || row.skill.source }}</span>
              </button>
            </th>
            <td class="text-right tabular-nums">
              {{ row.calls ?? "—" }}
              <span v-if="row.errors" class="block text-xs text-error">{{ row.errors }} reported {{ row.errors === 1 ? "error" : "errors" }}</span>
            </td>
            <td class="text-right tabular-nums">{{ row.tokens }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!rows.length" class="py-4 text-sm text-muted">No matching skills. <button class="underline" @click="query = ''; filter = 'all'">Clear filters</button></p>
      <p id="skill-usage-scope" class="mt-4 text-xs text-muted" role="status">
        <template v-if="error">Usage unavailable.</template>
        <template v-else-if="!data">Loading usage…</template>
        <template v-else-if="summary.empty">No shared activity in the last 30 days. Open Usage to set up sharing.</template>
        <template v-else>Counts include only computers sharing activity in the last 30 days. A reference to a skill file can count as a call.</template>
        <template v-if="!error && data && !summary.empty"> For Codex file references, failures are reported under the tool that made the reference, not the skill.</template>
      </p>
    </section>
  </div>
</template>
