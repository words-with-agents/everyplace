<script lang="ts">
const collator = new Intl.Collator()
const rowKey = (row: { skill: { id: string } }) => row.skill.id
const rowName = (row: { skill: { name: string } }) => row.skill.name
</script>

<script setup lang="ts">
import { defineAsyncComponent } from "vue"
import LoadError from "./LoadError.vue"
import { skillSource } from "../../utils/skill-source"
import { availableUpdates } from "../../utils/skill-review"
import { isDesign } from "../../utils/design-sheet"
import { DESIGN_SHEET } from "../../../shared/design-sheet"
import { estimateTokens, itemBodyLength } from "../../../shared/doctor"
import { skillFields } from "../../../shared/skill-fields"
import type { SkillUsageSummary } from "../../../shared/usage-view"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import type ItemEditorType from "./ItemEditor.vue"
import AgentMatrix from "./AgentMatrix.vue"
import CopyPrompt from "./CopyPrompt.vue"
import SkillLibraryControls from "./SkillLibraryControls.vue"
import PageHeader from "./PageHeader.vue"
import type SkillFileType from "./SkillFile.vue"

const SkillFile = defineAsyncComponent(() => import("./SkillFile.vue"))
const AddSkillForm = defineAsyncComponent(() => import("./AddSkillForm.vue"))
const DesignSheet = defineAsyncComponent(() => import("./DesignSheet.vue"))
const ItemEditor = defineAsyncComponent(() => import("./ItemEditor.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; adding: boolean; itemId?: string; hydrateItem?: (itemId: string) => Promise<Item | null> }>()
const emit = defineEmits<{ refresh: []; go: [view: "skills" | "add-skill"]; created: [itemId: string]; hydrated: [itemId: string, version: number, files: Record<string, string> | undefined, body: string] }>()
const intro = { icon: "i-mingcute-book-6-line", text: "Write a skill or import one from GitHub, npm or a skill index." }

type HydratedItem = Pick<Item, "body" | "files">
type Skill = Item & { description: string; design: boolean; group: ReturnType<typeof skillSource> }
const hydratedItems = shallowRef(new Map<string, HydratedItem>())
const loadingItemKey = ref<string | null>(null)
const loadItemError = ref<string | null>(null)
const inFlightItems = new Map<string, Promise<void>>()

const itemCacheKey = (item: Pick<Item, "id" | "version">) => `${item.id}:${item.version}`
const itemFilePaths = (item: Pick<Item, "files" | "filePaths"> | undefined) =>
  item ? (item.filePaths ?? Object.keys(item.files ?? {})) : []
const hasDesignFile = (item: Pick<Item, "files" | "filePaths">) =>
  item.files ? isDesign(item.files) : (item.filePaths ?? []).some(path => path === DESIGN_SHEET || path.toLowerCase() === "design.md")
const needsItemHydration = (item: Pick<Item, "bodyDeferred" | "files" | "filePaths"> | undefined) => Boolean(
  item && (item.bodyDeferred || (item.files === undefined && item.filePaths?.length)),
)

const items = computed(() => props.workspace.items)
watch(items, current => {
  if (!hydratedItems.value.size) return
  const keys = new Set(current.map(itemCacheKey))
  hydratedItems.value = new Map([...hydratedItems.value].filter(([key]) => keys.has(key)))
})
// A poll replaces only the items that changed, so the others keep their skill and row objects.
const enriched = new WeakMap<Item, { cached?: HydratedItem; skill: Skill }>()
function enrich(item: Item, cached?: HydratedItem): Skill {
  const known = enriched.get(item)
  if (known && known.cached === cached) return known.skill
  const files = item.files ?? cached?.files
  const hasBody = !item.bodyDeferred || cached !== undefined
  const body = !item.bodyDeferred ? item.body : (cached?.body ?? item.body)
  const skill = {
    ...item,
    body,
    ...(hasBody ? { bodyDeferred: false } : {}),
    ...(files !== undefined && { files }),
    description: skillFields(body).description,
    design: hasDesignFile(files ? { files } : item),
    group: skillSource(item),
  }
  enriched.set(item, { cached, skill })
  return skill
}
const skills = computed(() => items.value
  .filter(item => item.kind === "skill")
  .map(item => enrich(item, hydratedItems.value.get(itemCacheKey(item))))
  .sort((a, b) => collator.compare(a.name, b.name)))
const selection = ref<string | null>()
const fileEditor = ref<InstanceType<typeof SkillFileType>>()
const selectedId = computed<string | null | undefined>(previous => {
  if (selection.value !== undefined) return selection.value
  // A poll can invalidate the deep link while the route still points to this skill.
  if (props.itemId === "" && fileEditor.value?.pending) return previous
  return props.itemId
})
const liveSkill = computed(() => skills.value.find(skill => skill.id === selectedId.value))
const editor = ref<InstanceType<typeof ItemEditorType>>()
// Keep the panel mounted across a remote deletion until the draft is safe to close.
const panel = computed<{ workspaceId: string; skill: Skill } | undefined>(previous => {
  const workspaceId = props.workspace.id
  if (liveSkill.value) return { workspaceId, skill: liveSkill.value }
  if (previous?.workspaceId === workspaceId && previous.skill.id === selectedId.value && fileEditor.value?.pending) return previous
  return undefined
})
const selected = computed(() => panel.value?.skill)
async function finishEditing() {
  if (fileEditor.value && !fileEditor.value.finishEditing()) return false
  return editor.value?.finishEditing() ?? true
}
const tree = useTemplateRef("tree")
watch(selectedId, async id => {
  if (!id) return
  await nextTick()
  const branch = tree.value?.querySelector<HTMLElement>("[aria-current=page]")
  const group = branch?.closest("details")
  if (group) group.open = true
  branch?.scrollIntoView({ block: "nearest" })
})

async function ensureItem(skill: { id: string; version: number; bodyDeferred?: boolean; files?: Record<string, string>; filePaths?: string[] } | undefined) {
  if (import.meta.server) return
  if (!skill || !needsItemHydration(skill)) {
    loadItemError.value = null
    return
  }
  const key = itemCacheKey(skill)
  if (hydratedItems.value.has(key)) {
    loadItemError.value = null
    return
  }
  loadItemError.value = null
  loadingItemKey.value = key
  let pending = inFlightItems.get(key)
  if (!pending) {
    const workspaceId = props.workspace.id
    const expectsFiles = Boolean(skill.filePaths?.length)
    const loader = props.hydrateItem
      ? props.hydrateItem(skill.id)
      : $fetch<Item>(`/api/workspaces/${workspaceId}/items/${skill.id}`)
    pending = loader
      .then(fetched => {
        if (!fetched || workspaceId !== props.workspace.id || !items.value.some(item => itemCacheKey(item) === key)) return
        if (fetched.version !== skill.version) {
          emit("refresh")
          return
        }
        if (fetched.bodyDeferred) {
          throw new Error("Incomplete skill body")
        }
        const files = fetched.files
        if (expectsFiles && (!files || skill.filePaths?.some(path => !Object.hasOwn(files, path)))) {
          throw new Error("Incomplete supporting files")
        }
        const next = new Map(hydratedItems.value)
        next.set(itemCacheKey(fetched), { body: fetched.body, ...(files !== undefined && { files }) })
        hydratedItems.value = next
        emit("hydrated", fetched.id, fetched.version, files, fetched.body)
      })
      .catch((error: unknown) => {
        if (selected.value && itemCacheKey(selected.value) === key) {
          loadItemError.value = `Couldn't load skill content. ${problemText(error)}`
        }
      })
      .finally(() => {
        inFlightItems.delete(key)
        if (loadingItemKey.value === key) loadingItemKey.value = null
      })
    inFlightItems.set(key, pending)
  }
  await pending
}

watch(
  () => selected.value
    ? `${selected.value.id}:${selected.value.version}:${Boolean(selected.value.bodyDeferred)}:${selected.value.files !== undefined}:${selected.value.filePaths?.length ?? 0}`
    : "",
  () => { void ensureItem(selected.value) },
  { immediate: true },
)

const itemPending = computed(() => Boolean(
  selected.value
  && needsItemHydration(selected.value)
  && !loadItemError.value
  && (loadingItemKey.value === itemCacheKey(selected.value) || import.meta.server || inFlightItems.has(itemCacheKey(selected.value))),
))

function retryItem() {
  void ensureItem(selected.value)
}

const file = ref("")
async function selectFile(path: string) {
  if (path === file.value || (fileEditor.value && !fileEditor.value.finishEditing())) return
  if (!file.value && editor.value) {
    const current = editor.value
    if (!await current.finishEditing() || editor.value !== current || file.value) return
  }
  file.value = path
}
function pickFile(event: Event) {
  const picker = event.target as HTMLSelectElement
  selectFile(picker.value)
  picker.value = file.value
}
const openFirst = () => { file.value = itemFilePaths(selected.value).includes(DESIGN_SHEET) ? DESIGN_SHEET : "" }
// Keyed on the skill, not the id, so a skill that arrives after it was selected still opens its sheet.
watch(() => selected.value?.id, openFirst, { immediate: true })
// The design sheet has its own row above SKILL.md.
const paths = computed(() => itemFilePaths(selected.value).filter(path => path !== DESIGN_SHEET))
const sheetOpen = computed(() => file.value === DESIGN_SHEET && Boolean(selected.value?.design))
const skillOpen = computed(() => !file.value)
const editorMounted = ref(false)
watch([selectedId, skillOpen], ([id, open], [prevId]) => {
  if (id !== prevId) editorMounted.value = false
  if (open) editorMounted.value = true
}, { immediate: true })
// Another agent can remove the open file. The picker has no option for it then, so go back to SKILL.md.
watch(() => file.value === DESIGN_SHEET ? Boolean(selected.value?.design) : !file.value || paths.value.includes(file.value), listed => {
  if (!listed) selectFile("")
})
const folders = computed(() => Map.groupBy(paths.value, path => path.slice(0, path.lastIndexOf("/") + 1)))
const detail = useTemplateRef("detail")
watch(file, () => {
  if (detail.value) detail.value.scrollTop = 0
}, { flush: "post" })
const scope = useComputerScope()
const activityOnly = ref(false)
defineExpose({ finishEditing })
async function select(id?: string) {
  if (!await finishEditing()) return
  selection.value = id ?? null
  openFirst()
}

const updates = shallowRef(new Map<string, number>())
async function accepted(itemId: string) {
  await select(itemId)
  emit("refresh")
}

const groups = computed(() => Array.from(Map.groupBy(skills.value, skill => skill.group.key).values(), items => ({
  ...items[0]!.group, items,
})))
const usageQuery = computed(() => ({
  summary: "skills" as const,
  days: "30" as const,
  ...(scope.value ? { machineId: scope.value } : {}),
}))
const { data, error, refresh: refreshUsage, status } = useLazyFetch<SkillUsageSummary>(`/api/workspaces/${props.workspace.id}/usage`, {
  query: usageQuery, server: false, deep: false,
})
const summaryEmpty = computed(() => data.value ? data.value.empty : true)
const usage = computed(() => new Map((data.value?.skills ?? []).map(row => [row.name, row])))
const filter = ref("all")
const hasDesigns = computed(() => skills.value.some(skill => skill.design))
watch(hasDesigns, has => { if (!has && filter.value === "designs") filter.value = "all" })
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
const buildRow = (skill: Skill, calls?: number, errors?: number) => ({ skill, items: [skill], calls, errors, tokens: estimateTokens(itemBodyLength(skill)) })
const skillRows = new WeakMap<Skill, ReturnType<typeof buildRow>>()
function skillRow(skill: Skill, calls?: number, errors?: number) {
  let row = skillRows.get(skill)
  if (!row || row.calls !== calls || row.errors !== errors) skillRows.set(skill, row = buildRow(skill, calls, errors))
  return row
}
const rows = computed(() => {
  const hasRows = data.value?.hasRows ?? false
  const list = skills.value.map(skill => {
    const entry = usage.value.get(skill.name)
    return skillRow(skill, entry?.calls ?? (hasRows ? 0 : undefined), entry?.errors ?? (hasRows ? 0 : undefined))
  }).filter(row => {
    if (filter.value === "designs") return row.skill.design
    if (summaryEmpty.value || filter.value === "all") return true
    return filter.value === "missing" ? row.calls === 0 : row.errors
  })
  const key = sort.value
  if (key === "name") return descending.value ? list.reverse() : list
  return list.sort((a, b) => {
    const comparison = (a[key] ?? -1) - (b[key] ?? -1)
    return descending.value ? -comparison : comparison
  })
})
const rowLimit = 25
const showAll = ref(false)
watch(filter, () => { showAll.value = false })
const visibleRows = computed(() => showAll.value ? rows.value : rows.value.slice(0, rowLimit))
const list = useTemplateRef("list")
async function showMore() {
  showAll.value = true
  await nextTick()
  // The button that had the focus is gone, so continue at the first new row.
  list.value?.querySelectorAll<HTMLElement>("tbody th button")[rowLimit]?.focus()
}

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
  <div v-else-if="!skills.length && !selected" class="mx-auto w-full max-w-4xl lg:px-10 lg:py-12">
    <PageHeader title="Skills" :intro="intro">
      <UiButton icon="i-lucide-plus" label="Add skill" @click="emit('go', 'add-skill')" />
      <CopyPrompt action="skill" :workspace="workspace" />
      <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
    </PageHeader>
  </div>
  <div v-else class="explorer">
    <aside class="explorer-list" :class="selected && 'max-lg:hidden'" aria-label="Skill list">
      <div class="explorer-bar">
        <NuxtLink :to="'/plugins?workspace=' + encodeURIComponent(workspace.id)" class="truncate text-muted hover:underline">Library</NuxtLink>
        <span aria-hidden="true" class="text-dimmed max-lg:hidden">/</span>
        <h1 tabindex="-1" class="font-semibold">Skills</h1>
        <UiTooltip v-slot="{ trigger }" text="Add skill">
          <UiButton v-bind="trigger" class="ml-auto shrink-0" icon="i-lucide-plus" size="sm" variant="outline" aria-label="Add skill" @click="emit('go', 'add-skill')" />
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
                <UiIcon v-if="skill.design" name="i-mingcute-palette-line" class="shrink-0 text-muted" role="img" aria-label="Design" />
                <span v-if="updates.has(skill.id)" class="shrink-0 text-xs text-muted">v{{ updates.get(skill.id) }} available</span>
              </button>
              <div v-if="selectedId === skill.id" class="explorer-branch text-xs">
                <button v-if="skill.design" type="button" class="everyplace-nav" :aria-current="sheetOpen ? 'page' : undefined" @click="selectFile(DESIGN_SHEET)">Design sheet</button>
                <button type="button" class="everyplace-nav" :aria-current="skillOpen ? 'page' : undefined" @click="selectFile('')">SKILL.md</button>
                <div v-for="[folder, paths] in folders" :key="folder">
                  <div v-if="folder" class="flex items-center gap-1 px-2 py-1 text-muted">
                    <UiIcon name="i-lucide-folder" /><span class="truncate">{{ folder.slice(0, -1) }}</span>
                  </div>
                  <div :class="folder && 'explorer-branch'">
                    <button
                      v-for="path in paths" :key="path" type="button" class="everyplace-nav"
                      :aria-current="file === path ? 'page' : undefined" @click="selectFile(path)"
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
      <div class="flex gap-1 max-lg:flex-wrap max-lg:justify-between lg:flex-col lg:items-start lg:border-t lg:border-default lg:p-2">
        <CopyPrompt action="skill" :workspace="workspace" />
        <SkillLibraryControls :workspace="workspace" @refresh="emit('refresh')" @accepted="accepted" @loaded="updates = availableUpdates($event)" />
      </div>
    </aside>
    <div v-if="selected" :key="selected.id" ref="detail" class="explorer-panel">
      <UiButton class="lg:hidden" variant="ghost" icon="i-lucide-arrow-left" label="All skills" @click="select()" />
      <label v-if="paths.length || selected.design" class="mb-3 block text-sm lg:hidden">
        <span class="font-medium">Skill file</span>
        <select :value="file" @change="pickFile" class="mt-1 block w-full rounded-md border border-default bg-default px-2 py-2">
          <option v-if="selected.design" :value="DESIGN_SHEET">Design sheet</option>
          <option value="">SKILL.md</option>
          <option v-for="path in paths" :key="path" :value="path">{{ path }}</option>
        </select>
      </label>
      <DesignSheet v-if="sheetOpen" :skill="selected" :workspace="workspace" :loading="itemPending" :error="loadItemError" @close="selectFile('')" @retry="retryItem()" />
      <SkillFile v-else-if="file" ref="fileEditor" :key="file" :skill="selected" :path="file" :workspace="workspace"
        :removed="!liveSkill" :loading="!!liveSkill && needsItemHydration(selected)" :error="loadItemError" @retry="retryItem()" @back="selectFile('')" @refresh="emit('refresh')" />
      <ItemEditor v-if="editorMounted" v-show="skillOpen" ref="editor" :item="selected" :update-version="updates.get(selected.id)" :workspace="workspace" :loading="itemPending" :error="loadItemError" @saved="emit('refresh')" @deleted="deleted" @refresh="emit('refresh')" @retry="retryItem()" />
    </div>
    <section v-else ref="list" class="explorer-panel">
      <div class="my-4 flex flex-wrap items-center justify-between gap-2">
        <h2 class="font-semibold">{{ rows.length }} {{ rows.length === 1 ? 'skill' : 'skills' }}</h2>
        <select v-if="!summaryEmpty || hasDesigns" v-model="filter" aria-label="Filter skills" class="min-h-10 rounded-md border border-default bg-default px-2 py-1 text-sm">
          <option value="all">All skills</option>
          <option v-if="hasDesigns" value="designs">Designs</option>
          <template v-if="!summaryEmpty">
            <option value="missing">No reported calls in 30 days</option>
            <option value="errors">With reported skill errors in 30 days</option>
          </template>
        </select>
      </div>
      <AgentMatrix v-model:activity-only="activityOnly" :rows="visibleRows" :workspace="workspace" :row-key="rowKey" :row-name="rowName" noun="skill" row-label="Skill" :sort="sort === 'name' ? (descending ? 'descending' : 'ascending') : undefined" @refresh="emit('refresh')">
        <template #corner>
          <button type="button" class="cursor-pointer hover:text-default" @click="sortBy('name')">
            Skill<UiIcon v-if="sort === 'name'" :name="descending ? 'i-lucide-arrow-down' : 'i-lucide-arrow-up'" />
          </button>
        </template>
        <template #lead-head>
          <th
            v-for="col in columns.slice(1)" :key="col.key" scope="col" class="w-20 px-1 pb-2 md:w-28 text-right align-bottom text-xs font-medium whitespace-nowrap text-muted"
            :aria-sort="sort === col.key ? (descending ? 'descending' : 'ascending') : undefined"
          >
            <button type="button" class="cursor-pointer hover:text-default" @click="sortBy(col.key)">
              {{ col.label }}<UiIcon v-if="sort === col.key" :name="descending ? 'i-lucide-arrow-down' : 'i-lucide-arrow-up'" />
            </button>
          </th>
        </template>
        <template #row-head="{ row }">
          <button type="button" :title="row.skill.description" class="block w-full cursor-pointer py-2 text-left" @click="select(row.skill.id)">
            <span class="flex items-center gap-1.5 font-medium">
              <span class="truncate">{{ row.skill.name }}</span>
              <UiIcon v-if="row.skill.design" name="i-mingcute-palette-line" class="shrink-0 text-muted" role="img" aria-label="Design" />
            </span>
            <span v-if="updates.has(row.skill.id)" class="block text-xs text-success">v{{ updates.get(row.skill.id) }} available</span>
            <span class="block truncate text-xs text-muted" :title="row.skill.group.title">{{ row.skill.group.label }}</span>
          </button>
        </template>
        <template #lead="{ row }">
          <td class="px-1 text-right tabular-nums">
            {{ row.calls ?? "—" }}
            <span v-if="row.errors" class="block text-xs text-error">{{ row.errors }} reported {{ row.errors === 1 ? "error" : "errors" }}</span>
          </td>
          <td class="px-1 text-right tabular-nums">{{ row.tokens }}</td>
        </template>
      </AgentMatrix>
      <UiButton v-if="visibleRows.length < rows.length" class="mt-2" variant="ghost" icon="i-lucide-chevron-down" :label="`Show ${rows.length - rowLimit} more`" @click="showMore" />
      <p v-if="!rows.length" class="py-4 text-sm text-muted">No matching skills. <button class="underline" @click="filter = 'all'">Show all skills</button></p>
      <LoadError v-if="error" title="Skill usage unavailable" label="Retry usage" :loading="status === 'pending'" @retry="refreshUsage()" />
      <p v-else-if="!data || summaryEmpty" class="mt-4 text-xs text-muted" role="status">
        <template v-if="!data">Loading usage…</template>
        <template v-else>No shared activity in the last 30 days. Open Usage to set up sharing.</template>
      </p>
    </section>
  </div>
</template>
