<script setup lang="ts">
// Four ways in: write a task in your own words, paste a SKILL.md, upload files, or import from npm, GitHub or a skill
// index. Imports show a preview first, with the skills that would replace one of the same name marked.
import { useFileDialog } from "@vueuse/core"
import { importFailure, importSkills } from "../../utils/skill-import"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ created: [item: Item]; refresh: [] }>()
const toast = useToast()

type Way = "write" | "paste" | "file" | "import"
const way = ref<Way>("write")
const ways: { value: Way; label: string; icon: string }[] = [
  { value: "write", label: "Write", icon: "i-lucide-pencil-line" },
  { value: "paste", label: "Paste", icon: "i-lucide-clipboard-paste" },
  { value: "file", label: "Upload", icon: "i-lucide-upload" },
  { value: "import", label: "Import", icon: "i-lucide-package" },
]

const slug = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
const nameFromBody = (body: string) => body.match(/^---[\s\S]*?^name:\s*["']?([^"'\n]+)["']?\s*$/m)?.[1]?.trim()

// Write
const title = ref("")
const when = ref("")
const steps = ref("")
const writeName = computed(() => slug(title.value))

// Paste and upload end in the same preview list as an import.
type Candidate = { name: string; body: string; source: string; selected: boolean }
const pasted = ref("")
const importSource = ref("")
const candidates = ref<Candidate[]>([])
const loading = ref(false)
const failure = ref("")

watch(way, () => {
  candidates.value = []
  failure.value = ""
})
watch(open, (value) => {
  if (value) return
  title.value = when.value = steps.value = pasted.value = importSource.value = failure.value = ""
  candidates.value = []
  way.value = "write"
})

const describe = (body: string) => body.match(/^description:\s*(.*)$/m)?.[1]?.replace(/^["']|["']$/g, "") || "No description"
const existing = (name: string) => props.workspace.items.find((item) => item.kind === "skill" && item.name === name)
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function previewPaste() {
  const name = nameFromBody(pasted.value) ?? ""
  candidates.value = [{ name: SKILL_NAME.test(name) ? name : slug(name), body: pasted.value, source: "", selected: true }]
}

const { open: pickFiles, onChange } = useFileDialog({ accept: ".md,.markdown,text/markdown", multiple: true, reset: true })
onChange(async (files) => {
  if (!files?.length) return
  failure.value = ""
  if (Array.from(files).some(file => file.size > 256 * 1024)) {
    failure.value = "Each skill file must be 256 KB or smaller."
    return
  }
  candidates.value = await Promise.all(
    Array.from(files).map(async (file) => {
      const body = await file.text()
      const name = nameFromBody(body) ?? slug(file.name.replace(/\.(md|markdown)$/i, "").replace(/^SKILL$/i, "skill"))
      return { name: SKILL_NAME.test(name) ? name : slug(name), body, source: `file:${file.name}`, selected: true }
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
  try {
    candidates.value = (await importSkills(source)).map((skill) => ({ ...skill, selected: true }))
    if (!candidates.value.length) failure.value = "No skills found there. Check the package or path."
  } catch (error) {
    failure.value = importFailure(error)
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
async function save() {
  const batch =
    way.value === "write"
      ? [
          {
            name: writeName.value,
            source: "",
            body: [
              "---",
              `name: ${writeName.value}`,
              `description: ${JSON.stringify(when.value.trim() || `Use this to ${title.value.trim().toLowerCase()}`)}`,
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
      : chosen.value
  saving.value = true
  let last: Item | undefined
  let failed = 0
  for (const skill of batch) {
    const match = existing(skill.name)
    try {
      last = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
        method: "POST",
        body: {
          ...(match ? { id: match.id, version: match.version } : {}),
          kind: "skill",
          name: skill.name,
          body: skill.body,
          source: skill.source,
        },
      })
    } catch {
      failed++
    }
  }
  saving.value = false
  emit("refresh")
  if (failed) toast.add({ title: `${failed} of ${batch.length} didn't save`, description: "The rest are in your library.", color: "error" })
  else toast.add({ title: batch.length === 1 ? `Added ${batch[0]!.name}` : `Added ${batch.length} skills` })
  if (last) emit("created", last)
  if (!failed) open.value = false
}
</script>

<template>
  <UModal v-model:open="open" title="Add skill" description="Skills reach every computer in this workspace once you publish." :ui="{ content: 'sm:max-w-2xl' }">
    <template #body>
      <div class="flex flex-col gap-5">
        <div class="loadout-segment self-start" role="group" aria-label="How to add">
          <button v-for="w in ways" :key="w.value" type="button" :aria-pressed="way === w.value" @click="way = w.value">
            <UIcon :name="w.icon" class="mr-1 size-3.5 align-[-2px]" />{{ w.label }}
          </button>
        </div>

        <form v-if="way === 'write'" id="loadout-add-skill" class="flex flex-col gap-4" @submit.prevent="canSave && save()">
          <div class="flex flex-col gap-1.5">
            <label for="skill-title" class="text-sm font-medium">What should your agent do?</label>
            <UInput id="skill-title" v-model="title" placeholder="Turn meeting notes into decisions" autofocus />
            <p class="font-mono text-xs text-muted">
              {{ writeName || "skill-name" }}
              <span v-if="existing(writeName)" class="font-sans text-error">· already in this workspace</span>
            </p>
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="skill-when" class="text-sm font-medium">When should it use this?</label>
            <UInput id="skill-when" v-model="when" placeholder="When I paste notes from a meeting" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="skill-steps" class="text-sm font-medium">Steps, one per line</label>
            <UTextarea
              id="skill-steps"
              v-model="steps"
              :rows="5"
              autoresize
              placeholder="List every decision with its owner&#10;Add a deadline when the notes give one&#10;End with open questions"
            />
            <p class="text-xs text-dimmed">You can refine it in the visual editor before anyone else sees it.</p>
          </div>
        </form>

        <div v-else-if="way === 'paste'" class="flex flex-col gap-3">
          <UTextarea v-model="pasted" :rows="10" class="font-mono" placeholder="---&#10;name: meeting-notes&#10;description: …&#10;---" aria-label="SKILL.md" />
          <UButton class="self-start rounded-full" color="neutral" variant="outline" label="Preview" :disabled="!pasted.trim()" @click="previewPaste" />
        </div>

        <div v-else-if="way === 'file'" class="flex flex-col gap-3">
          <button
            type="button"
            class="flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-dashed border-default px-6 py-10 text-center outline-none hover:bg-elevated/40 focus-visible:ring-2 focus-visible:ring-inverted/40"
            @click="pickFiles()"
          >
            <UIcon name="i-lucide-upload" class="size-5 text-muted" />
            <span class="text-sm font-medium">Choose SKILL.md files</span>
            <span class="text-xs text-muted">Each file becomes one skill. Its frontmatter name wins over the file name.</span>
          </button>
        </div>

        <form v-else class="flex flex-col gap-2" @submit.prevent="lookUp">
          <label for="skill-source" class="text-sm font-medium">Source</label>
          <div class="flex gap-2">
            <UInput id="skill-source" v-model="importSource" class="min-w-0 flex-1" placeholder="github:owner/repo/path" @update:model-value="candidates = []" :ui="{ base: 'font-mono' }" />
            <UButton class="rounded-full" color="neutral" variant="outline" type="submit" label="Look up" :loading="loading" />
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="source in sources" :key="source.label" type="button" class="loadout-chip inline-flex items-center gap-2" @click="importSource = source.example; candidates = []; failure = ''">
              <UIcon :name="source.icon" class="size-4" /> {{ source.label }}
            </button>
          </div>
        </form>

        <p v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</p>

        <ul v-if="way !== 'write' && candidates.length" class="max-h-72 divide-y divide-default overflow-y-auto rounded-xl border border-default">
          <li v-for="(candidate, index) in candidates" :key="index" class="flex items-start gap-3 px-4 py-3">
            <UCheckbox v-model="candidate.selected" class="mt-0.5" :aria-label="`Include ${candidate.name}`" />
            <div class="min-w-0 flex-1">
              <input
                v-model="candidate.name" maxlength="64"
                class="w-full bg-transparent font-mono text-sm font-medium outline-none"
                spellcheck="false"
                aria-label="Skill name"
              />
              <p class="truncate text-xs text-muted">{{ describe(candidate.body) }}</p>
              <p v-if="!SKILL_NAME.test(candidate.name)" class="text-xs text-error">Use lowercase words joined by dashes</p>
              <p v-else-if="duplicate(candidate.name)" class="text-xs text-error">Give each selected skill a unique name.</p>
              <details class="mt-1 text-xs text-muted">
                <summary class="cursor-pointer">Preview instructions</summary>
                <pre class="mt-2 font-mono whitespace-pre-wrap wrap-anywhere">{{ candidate.body }}</pre>
              </details>
            </div>
            <UBadge
              v-if="existing(candidate.name)"
              :label="`Replaces v${existing(candidate.name)!.version}`"
              color="warning"
              variant="subtle"
              size="sm"
              class="rounded-full"
            />
          </li>
        </ul>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton class="rounded-full" color="neutral" variant="ghost" label="Cancel" @click="open = false" />
        <UButton
          class="rounded-full"
          color="neutral"
          :label="way === 'write' ? 'Create skill' : chosen.length > 1 ? `Add ${chosen.length} skills` : 'Add skill'"
          :disabled="!canSave"
          :loading="saving"
          @click="save"
        />
      </div>
    </template>
  </UModal>
</template>
