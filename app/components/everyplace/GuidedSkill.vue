<script setup lang="ts">
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import { skillSlug } from "../../../shared/skill-slug"
import { SKILL_NAME } from "../../../shared/item-rules"
import { examples, instructions, newDraft } from "~/utils/guided-skill"
import { workflowBody, type Workflow } from "~/utils/workflows"
import type { CatalogApp } from "~/utils/connection-catalog"
import { availableConnectionApps, type ConnectionInventoryApp } from "~/utils/connection-migration"
import AppChoices from "./AppChoices.vue"
import ConnectionEditor, { type ConnectionRequest } from "./ConnectionEditor.vue"

const props = defineProps<{
  workspace: WorkspaceDetail
  welcome: boolean
  workflow?: Workflow
  catalog?: CatalogApp[]
  catalogStatus: string
  inventory: ConnectionInventoryApp[]
}>()
const emit = defineEmits<{ exit: []; pair: []; loadCatalog: []; refresh: []; created: [id: string] }>()
const step = ref<"welcome" | "choose" | "edit" | "review">(props.welcome ? "welcome" : "choose")
const drafts = reactive(examples.map(newDraft))
if (props.workflow) {
  const { inputs, outputs, ...fields } = props.workflow.draft
  drafts[0] = { ...fields, inputs: [...inputs], outputs: [...outputs], row: 4 }
  step.value = "edit"
  if (props.catalogStatus === "idle") emit("loadCatalog")
}
const index = ref(0)
const draft = computed(() => drafts[index.value]!)
const preview = computed(() => instructions(draft.value))
const slug = computed(() => skillSlug(draft.value.title))
const duplicate = computed(() => props.workspace.items.some(item => item.kind === "skill" && item.name === slug.value && item.id !== props.workflow?.item?.id))
const saving = ref(false)
const toast = useToast()
const request = shallowRef<ConnectionRequest>()
const side = ref<"inputs" | "outputs">("inputs")
const saved = computed(() => props.workspace.items.filter(item => item.kind === "connection"))
const apps = computed(() => {
  const catalog = props.catalog ?? []
  const custom = saved.value.filter(item => !catalog.some(a => a.name === item.name))
    .map(item => ({ id: "saved:" + item.id, name: item.name, category: "Connections" }))
  return [...custom, ...catalog]
})
function prioritize(ids: string[]) {
  const first = ids.flatMap(id => apps.value.filter(app => app.id === id))
  return [...first, ...apps.value.filter(app => !ids.includes(app.id))]
}
const inputs = computed(() => [
  { id: ":paste", name: "Pasted text", category: "Documents" },
  { id: ":file", name: "File", category: "Documents" },
  ...prioritize(["granola", "wispr-flow", "gmail", "notion"]),
])
const outputs = computed(() => prioritize(["linear", "todoist", "gmail", "notion", "slack", "google-sheets"]))
const required = computed(() => {
  const all = [...draft.value.inputs, ...draft.value.outputs]
  const unique = new Map(all.filter(a => !a.id.startsWith(":")).map(a => [a.id, a]))
  return [...unique.values()].map(app => {
    const catalog = props.catalog?.find(entry => entry.id === app.id)
    return catalog ? { ...catalog, name: app.name } : app
  })
})
const needsSetup = computed(() => availableConnectionApps(required.value, saved.value, []))
function custom(field: typeof side.value) {
  side.value = field
  request.value = {}
}
function added(item: Item) {
  const field = side.value
  const app = request.value?.app
  if (app) {
    for (const list of [draft.value.inputs, draft.value.outputs]) {
      const i = list.findIndex(a => a.id === app.id)
      if (i !== -1) list[i] = { ...app, name: item.name }
    }
  } else {
    draft.value[field].unshift({ id: "saved:" + item.id, name: item.name, category: "Connections" })
  }
}
function choose(i: number) {
  index.value = i
  step.value = "edit"
  if (props.catalogStatus === "idle") emit("loadCatalog")
}
function back() {
  if (step.value === "review") step.value = "edit"
  else if (props.workflow) emit("exit")
  else if (step.value === "edit") step.value = "choose"
  else if (step.value === "choose" && props.welcome) step.value = "welcome"
  else emit("exit")
}
async function save() {
  if (saving.value || duplicate.value || !SKILL_NAME.test(slug.value) || !draft.value.text.trim()) return
  saving.value = true
  try {
    const name = slug.value
    const body = workflowBody(draft.value)
    const item = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST", body: { ...props.workflow?.item, kind: "skill", name, body, source: "" },
    })
    emit("refresh")
    emit("created", item.id)
  } catch (error) {
    const conflict = !!(error as { data?: { data?: { current?: Item } } }).data?.data?.current
    toast.add({ title: props.workflow ? "Couldn’t save this template" : "Couldn’t save this skill",
      description: conflict ? "Reopen the latest version before editing." : problemText(error), color: "error" })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="mx-auto flex w-full max-w-2xl flex-col gap-6 py-6">
    <div class="flex items-center justify-between">
      <UiButton v-if="step !== 'welcome' && (welcome || step !== 'choose')" variant="ghost" icon="i-lucide-arrow-left" label="Back" :disabled="saving" @click="back" />
      <UiButton v-if="step === 'welcome' || step === 'choose'" class="ml-auto" variant="ghost" :label="welcome ? 'Skip for now' : 'Write or import'" @click="emit('exit')" />
    </div>
    <template v-if="step === 'welcome'">
      <h1 class="text-center text-2xl font-semibold">How do you use AI?</h1>
      <div class="grid gap-3 sm:grid-cols-2">
        <button v-for="chat in [true, false]" :key="String(chat)" type="button" class="flex flex-col items-center gap-3 rounded-2xl border border-default p-7 hover:bg-elevated"
          @click="chat ? step = 'choose' : emit('pair')">
          <UiIcon :name="chat ? 'i-lucide-message-circle' : 'i-lucide-terminal'" class="text-2xl text-action" />
          <span class="font-medium">{{ chat ? "I chat with it" : "I write code with it" }}</span>
          <span class="inline-flex items-center gap-1.5 text-sm text-muted">
            <UiIcon :name="chat ? 'i-simple-icons-openai' : 'i-simple-icons-claude'" />{{ chat ? "ChatGPT" : "Claude Code" }}
            <UiIcon class="ml-1" :name="chat ? 'i-simple-icons-claude' : 'i-simple-icons-openai'" />{{ chat ? "Claude" : "Codex" }}
          </span>
        </button>
      </div>
    </template>
    <template v-else-if="step === 'choose'">
      <h1 class="text-center text-2xl font-semibold">What would you like to do?</h1>
      <div class="grid gap-3 sm:grid-cols-2">
        <button v-for="(example, i) in examples" :key="example.title" type="button"
          class="flex items-center gap-3 rounded-xl border border-default p-5 text-left text-sm font-medium hover:bg-elevated" @click="choose(i)">
          <UiIcon :name="example.icon" class="shrink-0 text-lg text-action" />{{ example.title }}
        </button>
      </div>
    </template>
    <template v-else-if="step === 'edit'">
      <UiInput v-model="draft.title" aria-label="Task name" placeholder="Name your task" class="text-lg font-semibold" />
      <div class="divide-y divide-default rounded-2xl border border-default px-5">
        <div class="space-y-2 py-4">
          <h2 class="text-sm font-medium">Starts with</h2>
          <AppChoices v-model="draft.inputs" title="Starts with" :apps="inputs" :loading="catalogStatus === 'pending'" :failed="catalogStatus === 'error'"
            @custom="custom('inputs')" @retry="emit('loadCatalog')" />
        </div>
        <div v-if="draft.row >= 2" class="space-y-2 py-4">
          <label for="instructions" class="text-sm font-medium">What it does</label>
          <UiTextarea id="instructions" v-model="draft.text" :rows="3" autoresize placeholder="Describe what you want your agent to do" />
        </div>
        <div v-if="draft.row >= 3" class="space-y-2 py-4">
          <label for="check" class="text-sm font-medium">Check first <span class="text-muted">Optional</span></label>
          <UiInput id="check" v-model="draft.check" placeholder="What should your agent verify?" />
        </div>
        <div v-if="draft.row >= 4" class="space-y-2 py-4">
          <h2 class="text-sm font-medium">Ends with</h2>
          <AppChoices v-model="draft.outputs" title="Ends with" :apps="outputs" :loading="catalogStatus === 'pending'" :failed="catalogStatus === 'error'"
            @custom="custom('outputs')" @retry="emit('loadCatalog')" />
          <p v-if="!draft.outputs.length" class="text-sm text-muted">The result stays in chat.</p>
        </div>
      </div>
      <p v-if="duplicate" role="alert" class="text-sm text-error">That name is taken. Give this task a different name.</p>
      <p v-else-if="!SKILL_NAME.test(slug)" class="text-sm text-muted">Enter a name with letters or numbers.</p>
      <UiButton class="self-end" :label="draft.row === 4 ? 'Review' : 'Continue'" :disabled="draft.row > 1 && !draft.text.trim() || draft.row === 4 && (duplicate || !SKILL_NAME.test(slug))"
        @click="draft.row < 4 ? draft.row++ : step = 'review'" />
    </template>
    <template v-else>
      <h1 class="text-xl font-semibold">{{ draft.title }}</h1>
      <div v-if="required.length" class="space-y-2">
        <p class="text-sm text-muted">Add connections now or later. Each app needs its own sign-in and permissions.</p>
        <div v-for="app in required" :key="app.id" class="flex items-center justify-between gap-2">
          <span class="truncate">{{ app.name }}</span>
          <span v-if="!needsSetup.includes(app)" class="text-sm text-muted">Connection saved</span>
          <UiButton v-else label="Set up" variant="outline" @click="request = { app }" />
        </div>
      </div>
      <div class="rounded-xl border border-default p-5">
        <h2 class="mb-3 text-sm font-semibold">Preview instructions</h2>
        <p class="whitespace-pre-wrap wrap-anywhere">{{ preview }}</p>
      </div>
      <p class="text-sm text-muted">Saving syncs these instructions to your paired computers. It won’t run this task or grant app access.</p>
      <UiButton class="self-end" :label="workflow?.item ? 'Save changes' : workflow ? 'Save template' : 'Save skill'" :loading="saving" :disabled="duplicate" @click="save" />
    </template>
    <ConnectionEditor :workspace="workspace" :inventory="inventory" :request="request" @refresh="emit('refresh')" @saved="added" />
  </section>
</template>
