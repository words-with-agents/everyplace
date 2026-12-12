<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
// The library: search and source filters on the left, the selected skill's editor on the right. Below lg the list and
// the editor take turns.
import { useMediaQuery } from "@vueuse/core"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import AddSkillForm from "./AddSkillForm.vue"
import ItemEditor from "./ItemEditor.vue"

const props = defineProps<{ workspace: WorkspaceDetail; adding: boolean }>()
const emit = defineEmits<{ refresh: []; go: [view: "skills" | "add-skill"] }>()

const skills = computed(() =>
  props.workspace.items.filter((item) => item.kind === "skill").sort((a, b) => a.name.localeCompare(b.name)),
)
type Origin = "all" | "written" | "github" | "npm" | "index" | "file"
const originOf = (item: Item): Exclude<Origin, "all"> => {
  const prefix = item.source.split(":")[0]
  return !item.source ? "written" : prefix === "github" || prefix === "npm" || prefix === "index" ? prefix : "file"
}
const originIcon: Record<Exclude<Origin, "all">, string> = {
  written: "i-lucide-pencil-line",
  github: "i-simple-icons-github",
  npm: "i-simple-icons-npm",
  index: "i-lucide-globe",
  file: "i-lucide-file-text",
}
const originLabel: Record<Origin, string> = { all: "All", written: "Written", github: "GitHub", npm: "npm", index: "Index", file: "Files" }

const query = ref("")
const origin = ref<Origin>("all")
const origins = computed(() =>
  (["all", "written", "github", "npm", "index", "file"] as const)
    .map((value) => ({ value, count: value === "all" ? skills.value.length : skills.value.filter((s) => originOf(s) === value).length }))
    .filter((o) => o.value === "all" || o.count),
)
const description = (item: Item) => {
  const value = item.body.match(/^description:\s*(.*)$/m)?.[1]?.trim() ?? ""
  return /^["'].*["']$/.test(value) ? value.slice(1, -1) : value
}
const visible = computed(() => {
  const q = query.value.trim().toLowerCase()
  return skills.value.filter(
    (s) =>
      (origin.value === "all" || originOf(s) === origin.value) &&
      (!q || s.name.includes(q) || description(s).toLowerCase().includes(q) || s.source.toLowerCase().includes(q)),
  )
})

const selectedId = ref<string | null>(null)
const selected = computed(() => skills.value.find((s) => s.id === selectedId.value) ?? null)
// On wide screens open the first skill; on narrow ones the list comes first.
const wide = useMediaQuery("(min-width: 1024px)", { ssrWidth: 1280 })
watchEffect(() => {
  if (wide.value && !selectedId.value && skills.value.length) selectedId.value = skills.value[0]!.id
})

function created(item: Item) {
  query.value = ""
  origin.value = "all"
  selectedId.value = item.id
  emit("go", "skills")
}
function saved(item: Item) {
  selectedId.value = item.id
  emit("refresh")
}
function deleted() {
  selectedId.value = null
  emit("refresh")
}
</script>

<template>
  <AddSkillForm
    v-if="adding"
    :workspace="workspace"
    @cancel="emit('go', 'skills')"
    @created="created"
    @refresh="emit('refresh')"
  />
  <div v-else class="flex flex-col gap-8">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div class="min-w-0 flex-1 basis-72">
        <h1 class="text-3xl font-semibold tracking-tight">Skills</h1>
        <p class="mt-1.5 text-sm text-muted">Write or import a skill to use it on every computer.</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <CopyPrompt action="skill" :workspace="workspace" />
        <UiButton class="rounded-full" icon="i-lucide-plus" label="Add skill" @click="emit('go', 'add-skill')" />
      </div>
    </div>

    <div v-if="skills.length" class="grid items-start gap-6 lg:grid-cols-[19rem_minmax(0,1fr)]">
      <aside class="flex flex-col overflow-hidden lg:border-r lg:border-default lg:pr-5" :class="selected && 'max-lg:hidden'" aria-label="Skill list">
        <div class="flex flex-col gap-3 pb-3">
          <UiInput v-model="query" icon="i-lucide-search" placeholder="Search skills or sources" aria-label="Search skills" />
          <div class="flex flex-wrap gap-1.5" role="group" aria-label="Filter by origin">
            <button
              v-for="o in origins"
              :key="o.value"
              type="button"
              class="loadout-chip"
              :aria-pressed="origin === o.value"
              @click="origin = o.value"
            >
              {{ originLabel[o.value] }} <span class="tabular-nums opacity-60">{{ o.count }}</span>
            </button>
          </div>
        </div>
        <ul class="max-h-[60dvh] overflow-y-auto">
          <li v-for="skill in visible" :key="skill.id">
            <button
              type="button"
              class="flex w-full cursor-pointer flex-col gap-1 rounded-lg px-3 py-2.5 text-left outline-none hover:bg-elevated/60 focus-visible:ring-2 focus-visible:ring-inverted/40"
              :class="skill.id === selectedId && 'bg-elevated'"
              :aria-current="skill.id === selectedId ? 'true' : undefined"
              @click="selectedId = skill.id"
            >
              <span class="flex items-center gap-2">
                <span class="min-w-0 flex-1 truncate font-mono text-[13px] font-medium">{{ skill.name }}</span>
                <span class="font-mono text-[11px] text-dimmed">v{{ skill.version }}</span>
              </span>
              <span class="line-clamp-2 text-xs text-muted">{{ description(skill) || "No description yet" }}</span>
              <span class="flex items-center gap-1.5 text-[11px] text-dimmed">
                <UiIcon :name="originIcon[originOf(skill)]" />
                <span class="truncate font-mono">{{ skill.source || "written here" }}</span>
              </span>
            </button>
          </li>
          <li v-if="!visible.length" class="px-3 py-8 text-center text-sm text-muted">
            Nothing matches.
            <button type="button" class="underline underline-offset-2" @click="query = ''; origin = 'all'">Clear filters</button>
          </li>
        </ul>
      </aside>

      <div v-if="selected" class="flex min-w-0 flex-col gap-3">
        <UiButton
          class="self-start rounded-full lg:hidden"
          variant="ghost"
          size="sm"
          icon="i-lucide-arrow-left"
          label="All skills"
          @click="selectedId = null"
        />
        <ItemEditor :key="selected.id" :item="selected" :workspace="workspace" @saved="saved" @deleted="deleted" @refresh="emit('refresh')" />
      </div>
      <div v-else class="loadout-empty max-lg:hidden">
        <p class="text-sm text-muted">Choose a skill to edit it.</p>
      </div>
    </div>
  </div>
</template>
