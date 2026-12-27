<script setup lang="ts">
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
// Four ways in: write a task in your own words, paste a SKILL.md, upload files, or import from npm, GitHub or a skill
// index. Imports show a preview first, with the skills that would replace one of the same name marked.
import { useFileDialog } from "@vueuse/core"
import { SKILL_NAME } from "../../../shared/item-rules"
import { skillFields } from "../../../shared/skill-fields"
import { skillName, skillSlug } from "../../../shared/skill-import"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ created: [item: Item]; refresh: []; cancel: [] }>()
const toast = useToast()

type Way = "write" | "paste" | "file" | "import"
const way = ref<Way>("write")
const ways: { value: Way; label: string; icon: string }[] = [
  { value: "write", label: "Write", icon: "i-lucide-pencil-line" },
  { value: "paste", label: "Paste", icon: "i-lucide-clipboard-paste" },
  { value: "file", label: "Upload", icon: "i-lucide-upload" },
  { value: "import", label: "Import", icon: "i-lucide-package" },
]

// Write
const title = ref("")
const when = ref("")
const steps = ref("")
const writeName = computed(() => skillSlug(title.value))

// Paste and upload end in the same preview list as an import.
type Candidate = { name: string; body: string; source: string; selected: boolean }
const pasted = ref("")
const importSource = ref("")
const candidates = ref<Candidate[]>([])
const loading = ref(false)
const failure = ref("")

watch([way, pasted, importSource], () => {
  candidates.value = []
  failure.value = ""
})

const existing = (name: string) => props.workspace.items.find((item) => item.kind === "skill" && item.name === name)

function previewPaste() {
  const name = skillSlug(skillFields(pasted.value).name)
  candidates.value = [{ name, body: pasted.value, source: "", selected: true }]
}

const { open: pickFiles, onChange } = useFileDialog({ accept: ".md,.markdown,text/markdown", multiple: true, reset: true })
onChange(async (files) => {
  if (!files?.length) return
  candidates.value = []
  failure.value = ""
  if (Array.from(files).some(file => file.size > 256 * 1024)) {
    failure.value = "Each skill file must be 256 KB or smaller."
    return
  }
  candidates.value = await Promise.all(
    Array.from(files).map(async (file) => {
      const body = await file.text()
      const name = skillName(body, file.name.replace(/\.(md|markdown)$/i, "").replace(/^SKILL$/i, "skill"))
      return { name, body, source: `file:${file.name}`, selected: true }
    }),
  )
})

const sources = [
  { label: "GitHub", icon: "i-simple-icons-github", example: "github:anthropics/skills/skills/pdf" },
  { label: "npm", icon: "i-simple-icons-npm", example: "npm:@arcjet/skills" },
  { label: "Skill index", icon: "i-lucide-globe", example: "index:https://" },
]
async function lookUp() {
  candidates.value = []
  const source = importSource.value.trim()
  if (!/^(npm|github|index):\S+/.test(source)) {
    failure.value = "Choose a source below or enter a reference starting with github:, npm: or index:."
    return
  }
  loading.value = true
  failure.value = ""
  let importer: typeof import("../../utils/skill-import") | undefined
  try {
    importer = await import("../../utils/skill-import")
    candidates.value = (await importer.importSkills(source)).map((skill) => ({ ...skill, selected: true }))
    if (!candidates.value.length) failure.value = "No skills found there. Check the package or path."
  } catch (error) {
    failure.value = importer?.importFailure(error) ?? "Couldn't load the skill importer. Try again."
  } finally {
    loading.value = false
  }
}

const chosen = computed(() => candidates.value.filter((c) => c.selected))
const duplicate = (name: string) => chosen.value.filter(c => c.name === name).length > 1
const invalid = computed(() => chosen.value.some(c => !SKILL_NAME.test(c.name) || duplicate(c.name) || !c.body.trim()))
const canSave = computed(() =>
  way.value === "write" ? !!writeName.value && !existing(writeName.value) : chosen.value.length > 0 && !invalid.value,
)

const saving = ref(false)
const action = computed(() => {
  if (!candidates.value.length && way.value === "paste")
    return { label: "Preview", disabled: !pasted.value.trim(), run: previewPaste }
  if (!candidates.value.length && way.value === "import")
    return { label: "Look up", disabled: !importSource.value.trim(), run: lookUp }
  const label = way.value === "write" ? "Create skill" : chosen.value.length > 1 ? `Add ${chosen.value.length} skills` : "Add skill"
  return { label, disabled: !canSave.value, run: save }
})
function submit() {
  if (!saving.value && !loading.value && !action.value.disabled) return action.value.run()
}
type BatchEntryResult = { ok: true; item: Item } | { ok: false; status: number; message: string }
type BatchResponse = { results: BatchEntryResult[]; revision?: number }
type BatchSkill = { name: string; body: string; source: string; selected?: boolean }
const BATCH_CHUNK_LIMIT = 200
const BATCH_CHUNK_BODY_LIMIT = 3_500_000

async function save() {
  const stringifyYaml = way.value === "write" ? (await import("yaml")).stringify : undefined
  const batch: BatchSkill[] =
    way.value === "write"
      ? [
          {
            name: writeName.value,
            source: "",
            body: [
              "---",
              stringifyYaml!({
                name: writeName.value,
                description: when.value.trim() || `Use this to ${title.value.trim().toLowerCase()}`,
              }).trimEnd(),
              "---",
              "",
              `# ${title.value.trim()}`,
              "",
              ...steps.value
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean)
                .map((line, index) => `${index + 1}. ${line.replace(/^(\d+[.)]|[-*])\s*/, "")}`),
              "",
            ].join("\n"),
          },
        ]
      : chosen.value.slice()
  if (!batch.length) return
  const existingByName = new Map<string, Item>()
  for (const item of props.workspace.items) {
    if (item.kind === "skill" && !existingByName.has(item.name)) existingByName.set(item.name, item)
  }
  saving.value = true
  let failed = 0
  let last: Item | undefined
  try {
    let cursor = 0
    while (cursor < batch.length) {
      const chunk: BatchSkill[] = []
      let bodySize = 0
      while (cursor < batch.length && chunk.length < BATCH_CHUNK_LIMIT) {
        const skill = batch[cursor]!
        if (chunk.length > 0 && bodySize + skill.body.length > BATCH_CHUNK_BODY_LIMIT) break
        chunk.push(skill)
        bodySize += skill.body.length
        cursor++
      }
      try {
        const response = await $fetch<BatchResponse>(`/api/workspaces/${props.workspace.id}/items/batch`, {
          method: "POST",
          body: {
            items: chunk.map((skill) => {
              const match = existingByName.get(skill.name)
              return {
                ...(match ? { id: match.id, version: match.version } : {}),
                kind: "skill",
                name: skill.name,
                body: skill.body,
                source: skill.source,
              }
            }),
          },
        })
        for (let i = 0; i < chunk.length; i++) {
          const outcome = response.results[i]
          if (outcome?.ok) {
            last = outcome.item
            const entry = chunk[i]!
            if ("selected" in entry) entry.selected = false
          } else {
            failed++
          }
        }
      } catch {
        failed += chunk.length
      }
    }
  } finally {
    saving.value = false
  }
  emit("refresh")
  if (failed) toast.add({ title: `${failed} of ${batch.length} didn't save`, description: "The rest are in your library.", color: "error" })
  else toast.add({ title: batch.length === 1 ? `Added ${batch[0]!.name}` : `Added ${batch.length} skills` })
  if (!failed && last) emit("created", last)
}
</script>

<template>
  <section class="flex flex-col gap-6">
    <PageHeader title="Add skill" />

    <form class="flex flex-col gap-6" @submit.prevent="submit" @keydown.meta.enter.prevent="submit" @keydown.ctrl.enter.prevent="submit">
      <fieldset class="flex min-w-0 flex-col gap-5" :disabled="saving || loading">
        <div class="everyplace-segment self-start max-sm:w-full max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1" role="group" aria-label="How to add">
          <button v-for="w in ways" :key="w.value" type="button" :aria-pressed="way === w.value" @click="way = w.value">
            <UiIcon :name="w.icon" class="mr-1 align-[-2px] max-sm:hidden!" />{{ w.label }}
          </button>
        </div>

        <div v-if="way === 'write'" class="flex flex-col gap-4">
          <div class="flex flex-col gap-1.5">
            <label for="skill-title" class="text-sm font-medium">What should your agent do?</label>
            <UiInput id="skill-title" v-model="title" placeholder="Turn meeting notes into decisions" />
            <p class="font-mono text-xs text-muted">
              {{ writeName || "skill-name" }}
              <span v-if="existing(writeName)" class="font-sans text-error">· already in this profile</span>
            </p>
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="skill-when" class="text-sm font-medium">When should it use this?</label>
            <UiInput id="skill-when" v-model="when" placeholder="When I paste notes from a meeting" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="skill-steps" class="text-sm font-medium">Steps, one per line</label>
            <UiTextarea
              id="skill-steps"
              v-model="steps"
              :rows="5"
              autoresize
              placeholder="List every decision with its owner&#10;Add a deadline when the notes give one&#10;End with open questions"
            />
          </div>
        </div>

        <div v-else-if="way === 'paste'" class="flex flex-col gap-3">
          <label for="skill-pasted" class="text-sm font-medium">SKILL.md</label>
          <UiTextarea id="skill-pasted" v-model="pasted" :rows="10" class="font-mono" placeholder="---&#10;name: meeting-notes&#10;description: …&#10;---" />
        </div>

        <div v-else-if="way === 'file'" class="flex flex-col gap-3">
          <UiButton class="self-start rounded-full" variant="outline" icon="i-lucide-upload" label="Choose SKILL.md files" @click="pickFiles()" />
          <p class="text-sm text-muted">Each file becomes a skill. Everyplace uses the name in the file when available.</p>
        </div>

        <div v-else class="flex flex-col gap-2">
          <label for="skill-source" class="text-sm font-medium">Source</label>
          <UiInput id="skill-source" v-model="importSource" autocomplete="off" spellcheck="false" placeholder="github:owner/repo/path" class="font-mono" />
          <div class="flex flex-wrap gap-1.5">
            <button v-for="source in sources" :key="source.label" type="button" class="everyplace-chip inline-flex items-center gap-2" @click="importSource = source.example">
              <UiIcon :name="source.icon" /> {{ source.label }}
            </button>
          </div>
        </div>

        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>

        <ul v-if="way !== 'write' && candidates.length" class="max-h-72 overflow-y-auto px-1">
          <li v-for="(candidate, index) in candidates" :key="index" class="flex items-start gap-3 py-3">
            <UiCheckbox v-model="candidate.selected" class="mt-0.5" :aria-label="`Include ${candidate.name}`" />
            <div class="min-w-0 flex-1">
              <input
                v-model="candidate.name" maxlength="64"
                class="w-full bg-transparent font-mono text-sm font-medium"
                spellcheck="false"
                :aria-label="`Name of skill ${index + 1}`"
                :aria-invalid="!SKILL_NAME.test(candidate.name) || duplicate(candidate.name)"
                :aria-describedby="`skill-name-${index}`"
              />
              <div :id="`skill-name-${index}`" class="text-xs">
                <p class="truncate text-muted">{{ skillFields(candidate.body).description || "No description" }}</p>
                <p v-if="!SKILL_NAME.test(candidate.name)" class="text-error">Use lowercase words joined by dashes</p>
                <p v-else-if="duplicate(candidate.name)" class="text-error">Give each selected skill a unique name.</p>
              </div>
              <details class="mt-1 text-xs text-muted">
                <summary class="cursor-pointer">Preview instructions</summary>
                <pre class="mt-2 font-mono whitespace-pre-wrap wrap-anywhere">{{ candidate.body }}</pre>
              </details>
            </div>
            <UiBadge
              v-if="existing(candidate.name)"
              :label="`Replaces v${existing(candidate.name)!.version}`"
              color="warning"
              variant="subtle"
              size="sm"
              class="rounded-full"
            />
          </li>
        </ul>
      </fieldset>
      <div class="flex flex-wrap items-center justify-end gap-2">
        <p class="mr-auto text-sm text-dimmed max-sm:w-full">Syncs to every computer in this profile.</p>
        <CopyPrompt :action="way === 'write' ? 'skill' : 'import'" :workspace="workspace" />
        <UiButton class="rounded-full" variant="ghost" label="Cancel" @click="emit('cancel')" :disabled="saving" />
        <UiButton
          class="rounded-full"
          type="submit"
          :label="action.label"
          :disabled="action.disabled"
          :loading="saving || loading"
        />
      </div>
    </form>
  </section>
</template>
