<script setup lang="ts">
import { skillSource } from "../../utils/skill-source"
import { availableUpdates } from "../../utils/skill-review"
import { estimateTokens } from "@loadsheet/core"
import { skillFields } from "../../../shared/skill-fields"
import { summarize, type UsageRow } from "../../../shared/usage-view"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import AddSkillForm from "./AddSkillForm.vue"
import AgentMatrix from "./AgentMatrix.vue"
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
  .map(item => ({ ...item, description: skillFields(item.body).description, group: skillSource(item) }))
  .sort((a, b) => a.name.localeCompare(b.name)))
const selection = ref<string | null>()
const selectedId = computed(() => selection.value === undefined ? props.itemId : selection.value)
const selected = computed(() => skills.value.find(skill => skill.id === selectedId.value))
const editor = ref<InstanceType<typeof ItemEditor>>()
const finishEditing = () => editor.value?.finishEditing() ?? Promise.resolve(true)
const tree = useTemplateRef("tree")
watch(selectedId, async id => {
  if (!id) return
  await nextTick()
  const branch = tree.value?.querySelector<HTMLElement>("[aria-current=page]")
  const group = branch?.closest("details")
  if (group) group.open = true
  branch?.scrollIntoView({ block: "nearest" })
})
const file = ref("")
const attachment = computed(() => selected.value?.files?.[file.value])
const paths = computed(() => Object.keys(selected.value?.files ?? {}))
const folders = computed(() => Map.groupBy(paths.value, path => path.slice(0, path.lastIndexOf("/") + 1)))
const detail = useTemplateRef("detail")
watch(file, () => {
  if (detail.value) detail.value.scrollTop = 0
}, { flush: "post" })
const searchInput = useTemplateRef("searchInput")
async function search() {
  await select()
  await nextTick()
  searchInput.value?.focus()
}
defineExpose({ finishEditing, search })
async function select(id?: string) {
  if (!await finishEditing()) return
  file.value = ""
  selection.value = id ?? null
}

const updates = shallowRef(new Map<string, number>())
async function accepted(itemId: string) {
  query.value = ""
  await select(itemId)
  emit("refresh")
}

const groups = computed(() => Array.from(Map.groupBy(skills.value, skill => skill.group.key).values(), items => ({
  ...items[0]!.group, items,
})))
const query = ref("")
const visible = computed(() => {
  const q = query.value.trim().toLowerCase()
  return skills.value.filter(skill => !q || [skill.name, skill.source, skill.description, skill.group.label].some(value => value.toLowerCase().includes(q)))
})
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
  skill, items: [skill], calls: usage.value.get(skill.name)?.calls, errors: usage.value.get(skill.name)?.errors,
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
  file.value = ""
  selection.value = null
  emit("refresh")
}
</script>

<template>
  <AddSkillForm v-if="adding" :workspace="workspace" @cancel="emit('go', 'skills')" @created="created" @refresh="emit('refresh')" />
  <div v-else-if="!skills.length" class="my-auto py-8 lg:px-10">
    <PageHeader title="Skills" :intro="intro">
      <CopyPrompt action="skill" :workspace="workspace" />
      <SkillOrganizations :workspace="workspace" @installed="accepted" @refresh="emit('refresh')" />
      <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
      <UiButton icon="i-lucide-plus" label="Add skill" @click="emit('go', 'add-skill')" />
    </PageHeader>
  </div>
  <div v-else class="explorer">
    <aside class="explorer-list" :class="selected && 'max-lg:hidden'" aria-label="Skill list">
      <div class="explorer-bar">
        <span class="truncate text-muted max-lg:hidden" :title="workspace.name">{{ workspace.name }}</span>
        <span aria-hidden="true" class="text-dimmed max-lg:hidden">/</span>
        <h1 tabindex="-1" class="font-semibold">Skills</h1>
        <UiTooltip text="Add skill">
          <UiButton class="ml-auto shrink-0" icon="i-lucide-plus" size="sm" variant="outline" aria-label="Add skill" @click="emit('go', 'add-skill')" />
        </UiTooltip>
      </div>
      <nav ref="tree" class="explorer-tree" aria-label="Skills">
        <button type="button" class="everyplace-nav" :aria-current="!selected ? 'page' : undefined" @click="select()">
          <UiIcon name="i-lucide-list" />All skills<span class="everyplace-count">{{ skills.length }}</span>
        </button>
        <details v-for="{ key, label, title, items } in groups" :key="key" open>
          <summary>
            <UiIcon name="i-lucide-chevron-right" /><span class="truncate" :title="title ?? label">{{ label }}</span>
            <span class="everyplace-count">{{ items.length }}</span>
          </summary>
          <div class="explorer-branch">
            <template v-for="skill in items" :key="skill.id">
              <button
                type="button" class="everyplace-nav" :class="{ 'font-semibold': selectedId === skill.id }"
                @click="select(skill.id)"
              >
                <span class="truncate">{{ skill.name }}</span>
                <span v-if="updates.has(skill.id)" class="shrink-0 text-xs text-muted">v{{ updates.get(skill.id) }} available</span>
              </button>
              <div v-if="selectedId === skill.id" class="explorer-branch text-xs">
                <button type="button" class="everyplace-nav" :aria-current="attachment === undefined ? 'page' : undefined" @click="file = ''">SKILL.md</button>
                <div v-for="[folder, paths] in folders" :key="folder">
                  <div v-if="folder" class="flex items-center gap-1 px-2 py-1 text-muted">
                    <UiIcon name="i-lucide-folder" /><span class="truncate">{{ folder.slice(0, -1) }}</span>
                  </div>
                  <div :class="folder && 'explorer-branch'">
                    <button
                      v-for="path in paths" :key="path" type="button" class="everyplace-nav"
                      :aria-current="file === path ? 'page' : undefined" @click="file = path"
                    >
                      <span class="truncate" :title="path">{{ path.slice(folder.length) }}</span>
                    </button>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </details>
      </nav>
      <div class="flex gap-1 max-lg:flex-wrap lg:flex-col lg:border-t lg:border-default lg:p-2">
        <SkillOrganizations :workspace="workspace" @installed="accepted" @refresh="emit('refresh')" />
        <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
      </div>
    </aside>
    <div v-if="selected" :key="selected.id" ref="detail" class="explorer-panel">
      <UiButton class="lg:hidden" variant="ghost" icon="i-lucide-arrow-left" label="All skills" @click="select()" />
      <label v-if="paths.length" class="mb-3 block text-sm lg:hidden">
        <span class="font-medium">Skill file</span>
        <select v-model="file" class="mt-1 block w-full rounded-md border border-default bg-default px-2 py-2">
          <option value="">SKILL.md</option>
          <option v-for="path in paths" :key="path" :value="path">{{ path }}</option>
        </select>
      </label>
      <template v-if="attachment !== undefined">
        <div class="explorer-bar"><button type="button" @click="file = ''">{{ selected.name }}</button> / <span class="truncate">{{ file }}</span></div>
        <pre class="mt-4 text-[13px] whitespace-pre-wrap wrap-anywhere">{{ attachment }}</pre>
      </template>
      <ItemEditor v-show="attachment === undefined" ref="editor" :item="selected" :update-version="updates.get(selected.id)" :workspace="workspace" @saved="emit('refresh')" @deleted="deleted" @refresh="emit('refresh')" />
    </div>
    <section v-else class="explorer-panel">
      <div class="explorer-bar">
        <h2 class="mr-auto font-semibold">All skills</h2>
        <CopyPrompt action="skill" :workspace="workspace" />
      </div>
      <div class="my-4 flex flex-wrap items-center gap-2">
        <UiInput ref="searchInput" v-model="query" type="search" size="sm" icon="i-lucide-search" placeholder="Filter skills or sources" aria-label="Search skills" />
        <span class="ml-auto text-xs text-muted">{{ rows.length }} {{ rows.length === 1 ? 'skill' : 'skills' }}</span>
        <select v-if="!summary.empty" v-model="filter" aria-label="Filter by activity in the last 30 days" aria-describedby="skill-usage-scope" class="rounded-md border border-default bg-default px-2 py-1 text-sm">
          <option value="all">All activity</option>
          <option value="missing">No reported calls</option>
          <option value="errors">With reported skill errors</option>
        </select>
      </div>
      <AgentMatrix :rows="rows" :workspace="workspace" :row-key="row => row.skill.id" :row-name="row => row.skill.name" noun="skill" row-label="Skill" :sort="sort === 'name' ? (descending ? 'descending' : 'ascending') : undefined" @refresh="emit('refresh')">
        <template #corner>
          <button type="button" class="cursor-pointer hover:text-default" @click="sortBy('name')">
            Skill<UiIcon v-if="sort === 'name'" :name="descending ? 'i-lucide-arrow-down' : 'i-lucide-arrow-up'" />
          </button>
        </template>
        <template #lead-head>
          <th
            v-for="col in columns.slice(1)" :key="col.key" scope="col" rowspan="2" class="w-28 px-2 pb-2 text-right align-bottom text-xs font-medium whitespace-nowrap text-muted"
            :aria-sort="sort === col.key ? (descending ? 'descending' : 'ascending') : undefined"
          >
            <button type="button" class="cursor-pointer hover:text-default" @click="sortBy(col.key)">
              {{ col.label }}<UiIcon v-if="sort === col.key" :name="descending ? 'i-lucide-arrow-down' : 'i-lucide-arrow-up'" />
            </button>
          </th>
        </template>
        <template #row-head="{ row }">
          <button type="button" :title="row.skill.description" class="block w-full cursor-pointer py-2 text-left" @click="select(row.skill.id)">
            <span class="block truncate font-medium">{{ row.skill.name }}</span>
            <span v-if="updates.has(row.skill.id)" class="block text-xs text-success">v{{ updates.get(row.skill.id) }} available</span>
            <span class="block truncate text-xs text-muted" :title="row.skill.group.title">{{ row.skill.group.label }}</span>
          </button>
        </template>
        <template #lead="{ row }">
          <td class="px-2 text-right tabular-nums">
            {{ row.calls ?? "—" }}
            <span v-if="row.errors" class="block text-xs text-error">{{ row.errors }} reported {{ row.errors === 1 ? "error" : "errors" }}</span>
          </td>
          <td class="px-2 text-right tabular-nums">{{ row.tokens }}</td>
        </template>
      </AgentMatrix>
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
