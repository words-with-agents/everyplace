<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
// Edits one skill, instruction or script and publishes it to every computer in the workspace. Skills and instructions
// open in the visual editor, with Markdown one click away; scripts are code. An item without an id is a new draft.
import { useEventListener, useTimeAgo } from "@vueuse/core"
import { importFailure, importSkills } from "../../utils/skill-import"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import ChatSetup from "./ChatSetup.vue"
import BlockEditor from "./BlockEditor.vue"
import MachineStatus from "./MachineStatus.vue"
import SkillGitHub from "./SkillGitHub.vue"
import SkillSharing from "./SkillSharing.vue"
import SkillComputers from "./SkillComputers.vue"

const props = defineProps<{ item: Item; workspace: WorkspaceDetail; updateVersion?: number }>()
const emit = defineEmits<{ saved: [item: Item]; deleted: []; refresh: []; close: [] }>()
const setup = ref<InstanceType<typeof ChatSetup>>()
const toast = useToast()

const draft = ref(props.item.body)
const name = ref(props.item.name)
const base = shallowRef(props.item)
const isNew = computed(() => !props.item.id)
const dirty = computed(() => isNew.value || draft.value !== base.value.body || name.value !== base.value.name)
const outdated = computed(() => base.value.version < props.item.version)
watch(
  () => props.item,
  item => {
    if (dirty.value || (!item.shared && item.version <= base.value.version)) return
    draft.value = item.body
    name.value = item.name
    base.value = item
  },
)

// Skill frontmatter: the visual view edits `description` as a field and the rest as blocks.
const FRONT = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const nameLine = (body: string) => body.match(FRONT)?.[1]?.match(/^name:[^\r\n]*/m)?.[0]
function field(body: string, key: string) {
  const value = body.match(FRONT)?.[1]?.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"))?.[1]?.trim() ?? ""
  return /^["'].*["']$/.test(value) ? value.slice(1, -1) : value
}
function withField(body: string, key: string, value: string) {
  const line = `${key}: ${/[:#'"]|^\s|\s$/.test(value) ? JSON.stringify(value) : value}`
  const front = body.match(FRONT)
  if (!front) return `---\n${line}\n---\n\n${body}`
  const lines = front[1]!.split(/\r?\n/)
  const at = lines.findIndex((l) => l.startsWith(`${key}:`))
  if (at >= 0) lines[at] = line
  else lines.push(line)
  return `${body.startsWith("\uFEFF") ? "\uFEFF" : ""}---\n${lines.join("\n")}\n---\n${body.slice(front[0].length)}`
}
const isSkill = computed(() => props.item.kind === "skill")
const missingFields = computed(() => isSkill.value && !props.item.shared && (!field(draft.value, "name") || !field(draft.value, "description")))
const description = computed({
  get: () => field(draft.value, "description"),
  set: (value) => (draft.value = withField(draft.value, "description", value)),
})
const content = computed({
  get: () => (isSkill.value ? draft.value.replace(FRONT, "").replace(/^\n+/, "") : draft.value),
  set: (value) => {
    const front = isSkill.value ? draft.value.match(FRONT)?.[0] : undefined
    draft.value = front ? `${front.trimEnd()}\n\n${value}` : value
  },
})

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const nameError = computed(() => {
  if (!name.value.trim()) return "Give it a name"
  if (isSkill.value && !SKILL_NAME.test(name.value)) return "Use lowercase words joined by dashes, like meeting-notes"
  const taken = props.workspace.items.some(
    (other) => other.kind === props.item.kind && other.name === name.value && other.id !== props.item.id,
  )
  return taken ? "Another one already has this name" : ""
})

const tab = ref<"edit" | "source" | "computers">("edit")
const mode = ref<"visual" | "markdown">("visual")
const tabs = computed(() => [
  { value: "edit" as const, label: props.item.shared ? "Read" : "Edit" },
  ...(isSkill.value && !props.item.shared ? [{ value: "source" as const, label: "Source" }] : []),
  { value: "computers" as const, label: "Computers" },
])

const reviewing = ref(false)
const automatic = computed(() => isSkill.value && !isNew.value && !props.item.managed && !props.item.shared && !reviewing.value)
const failed = ref(false)
const publishing = shallowRef<Promise<boolean>>()
let timer: ReturnType<typeof setTimeout>
function publish() {
  clearTimeout(timer)
  if (publishing.value) return publishing.value
  if (!dirty.value || nameError.value || outdated.value) return Promise.resolve(false)
  publishing.value = save().finally(() => { publishing.value = undefined })
  return publishing.value
}
async function save() {
  failed.value = false
  const submitted = draft.value
  const rename = name.value !== base.value.name
  const body = isSkill.value && !props.item.managed && (rename || !automatic.value) ? withField(submitted, "name", name.value) : submitted
  try {
    if (props.item.managed) {
      const current = base.value
      const nextName = current.name
      await $fetch(`/api/workspaces/${props.workspace.id}/skills`, {
        method: "POST",
        body: { action: "publish", itemId: current.id, version: current.version, name: nextName, body, files: current.files ?? {} },
      })
      base.value = { ...current, name: nextName, body, version: current.version + 1 }
      if (draft.value === submitted) draft.value = body
      reviewing.value = false
      toast.add({ title: `Published ${nextName} v${base.value.version}`, description: "People following this skill receive the new version." })
      emit("refresh")
      return true
    }
    const saved = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST",
      body: {
        ...(isNew.value ? {} : { id: props.item.id, version: base.value.version }),
        kind: props.item.kind,
        name: name.value.trim(),
        body,
        source: props.item.source,
      },
    })
    base.value = saved
    if (draft.value === submitted) draft.value = saved.body
    else if (rename && isSkill.value && nameLine(draft.value) === nameLine(submitted)) {
      draft.value = withField(draft.value, "name", saved.name)
    }
    if (!automatic.value) toast.add({ title: `Published ${saved.name}`, description: "Computers pick it up on their next sync." })
    reviewing.value = false
    emit("saved", saved)
    return true
  } catch (error: unknown) {
    failed.value = true
    const { statusCode: status, data } = error as { statusCode?: number; data?: { message?: string } }
    toast.add(
      status === 409
        ? { title: "Someone published a newer version", description: "Copy your edits before loading the new version.", color: "warning" }
        : { title: "Couldn't publish", description: (props.item.managed && data?.message) || "Your edits are still here. Try again in a moment.", color: "error" },
    )
    if (status === 409) emit("refresh")
    return false
  }
}
watch([draft, name, publishing, automatic], () => {
  clearTimeout(timer)
  if (automatic.value && !publishing.value && dirty.value && !failed.value && !outdated.value && !nameError.value) {
    timer = setTimeout(publish, 500)
  }
})
async function finishEditing(): Promise<boolean> {
  if (publishing.value && !await publishing.value) return false
  if (!dirty.value) return true
  if (!automatic.value || nameError.value || outdated.value || failed.value) {
    toast.add({ title: "Save or discard your edits before leaving.", color: "warning" })
    return false
  }
  return await publish() && !dirty.value
}
defineExpose({ finishEditing })
const router = useRouter()
let unregister: (() => void) | undefined
onMounted(() => {
  if (!isSkill.value || isNew.value) return
  unregister = router.beforeEach(() => finishEditing())
  useEventListener(window, "beforeunload", event => {
    if (dirty.value || publishing.value) event.preventDefault()
  })
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  unregister?.()
})
function discard() {
  if (isNew.value) return emit("close")
  if (outdated.value) base.value = props.item
  draft.value = base.value.body
  name.value = base.value.name
  reviewing.value = false
  failed.value = false
}

const confirmDelete = ref(false)
const deleting = ref(false)
async function remove() {
  deleting.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/items/${props.item.id}`, { method: "DELETE" })
    confirmDelete.value = false
    toast.add({ title: `Removed ${props.item.name}`, description: "Computers remove it on their next sync." })
    emit("deleted")
  } catch {
    toast.add({ title: "Couldn't remove it", description: "Try again in a moment.", color: "error" })
  } finally {
    deleting.value = false
  }
}

// Source: a skill imported from npm, GitHub or an index can be checked against its origin.
const source = computed(() => props.item.source)
const organization = computed(() => props.item.shared && source.value.startsWith("org:") ? source.value.slice(4) : "")
const checkable = computed(() => /^(npm|github|index):/.test(source.value))
const sourceLabel = computed(() => {
  if (!source.value) return "Written in Everyplace"
  if (source.value.startsWith("file:")) return `Uploaded from ${source.value.slice(5)}`
  return source.value
})
const upstream = ref<{ body: string } | null>(null)
const upstreamState = ref<"idle" | "checking" | "same" | "changed" | "missing" | "failed">("idle")
const upstreamError = ref("")
async function checkSource() {
  upstreamState.value = "checking"
  try {
    const skills = await importSkills(source.value)
    const match = skills.find((skill) => skill.name === props.item.name) ?? (skills.length === 1 ? skills[0] : undefined)
    upstream.value = match ?? null
    upstreamState.value = !match ? "missing" : match.body.trim() === props.item.body.trim() ? "same" : "changed"
  } catch (error) {
    upstreamError.value = importFailure(error)
    upstreamState.value = "failed"
  }
}
function takeUpstream(body: string) {
  reviewing.value = true
  draft.value = body
  tab.value = "edit"
  mode.value = "markdown"
}

const updated = useTimeAgo(() => props.item.updatedAt)
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)
const kindLabel = computed(() => ({ skill: "skill", instruction: "instructions", script: "script", connection: "connection" })[props.item.kind])
</script>

<template>
  <section class="flex min-w-0 flex-col">
    <header class="flex flex-wrap items-center gap-3 py-2">
      <UiIcon
        :name="item.kind === 'script' ? 'i-lucide-square-terminal' : item.kind === 'instruction' ? 'i-lucide-scroll-text' : 'i-lucide-book-open'"
        class="shrink-0 text-muted"
      />
      <div class="min-w-0 flex-1">
        <input
          v-model="name"
          :readonly="item.managed"
          class="w-full truncate rounded-sm bg-transparent text-[15px] font-semibold placeholder:text-dimmed"
          :class="isSkill && 'font-mono text-sm'"
          :placeholder="isSkill ? 'skill-name' : 'Name'"
          :aria-label="`Name of this ${kindLabel}`"
          :aria-invalid="!!nameError"
          spellcheck="false"
        />
        <p v-if="nameError && dirty" class="text-xs text-error">{{ nameError }}</p>
      </div>
      <UiBadge v-if="!isNew" :label="`v${base.version}`" variant="subtle" size="sm" class="rounded-full font-mono" />
      <UiBadge v-if="isNew" label="Draft" variant="outline" size="sm" class="rounded-full" />
      <span v-else-if="automatic" role="status" class="text-xs text-muted">
        {{ publishing ? "Saving…" : failed || outdated || nameError ? "Unsaved" : dirty ? "Waiting to save" : "Saved" }}
      </span>
      <UiBadge v-else-if="dirty" label="Unpublished edits" color="warning" variant="subtle" size="sm" class="rounded-full" />
      <SkillGitHub
        v-if="automatic && base.source.startsWith('github:')" :key="base.id + base.version"
        :item="base" :workspace-id="workspace.id" :disabled="dirty || !!publishing || outdated"
        @pull="takeUpstream"
      />
      <SkillSharing
        v-if="isSkill && !isNew" :item="item" :workspace-id="workspace.id" :disabled="dirty || !!publishing"
        @refresh="emit('refresh')" @left="emit('deleted')"
      />
    </header>
    <div v-if="outdated" role="alert" class="flex flex-wrap items-center gap-3 py-3 text-sm text-warning">
      <span>A newer version is available. Copy your edits before reloading.</span>
      <UiButton label="Load latest version" variant="outline" class="rounded-full" @click="discard" />
    </div>

    <div class="flex flex-wrap items-center gap-2 py-2.5">
      <div class="everyplace-segment" role="group" aria-label="Section">
        <button v-for="t in tabs" :key="t.value" type="button" :aria-pressed="tab === t.value" @click="tab = t.value">
          {{ t.label }}
        </button>
      </div>
      <div v-if="tab === 'edit' && item.kind !== 'script' && !item.shared" class="everyplace-segment ml-auto" role="group" aria-label="Editor">
        <button type="button" :aria-pressed="mode === 'visual'" @click="mode = 'visual'">Visual</button>
        <button type="button" :aria-pressed="mode === 'markdown'" @click="mode = 'markdown'">Markdown</button>
      </div>
    </div>

    <div class="min-h-80 flex-1 py-5">
      <div v-if="tab === 'edit' && item.shared" class="space-y-4">
        <p class="text-sm text-muted">{{ organization ? `Shared by ${organization}.` : "Shared with you." }} Choose Computers to install this skill.</p>
        <p v-if="updateVersion" class="text-sm text-success">v{{ updateVersion }} available. Open Versions to review the files.</p>
        <pre class="rounded-lg bg-muted p-4 text-[13px] whitespace-pre-wrap wrap-anywhere">{{ item.body }}</pre>
      </div>
      <template v-else-if="tab === 'edit'">
        <textarea
          v-if="item.kind === 'script'"
          v-model="draft"
          spellcheck="false"
          rows="14"
          class="everyplace-grow min-h-72 rounded-lg p-4 font-mono text-[13px] leading-relaxed"
          placeholder="#!/usr/bin/env bash"
          aria-label="Script"
        />
        <textarea
          v-else-if="mode === 'markdown'"
          v-model="draft"
          spellcheck="false"
          rows="14"
          class="everyplace-grow min-h-72 rounded-lg p-4 font-mono text-[13px] leading-relaxed"
          aria-label="Markdown"
        />
        <div v-else class="flex flex-col gap-5">
          <div v-if="isSkill" class="flex flex-col gap-1.5">
            <label :for="`desc-${item.id || 'new'}`" class="text-sm font-medium">
              When to use it
            </label>
            <UiInput
              :id="`desc-${item.id || 'new'}`"
              v-model="description"
              placeholder="Use this when you turn meeting notes into decisions and owners"
            />
          </div>
          <BlockEditor v-model="content" />
        </div>
        <p v-if="missingFields" class="mt-3 text-xs text-warning">
          To share this skill, start SKILL.md with YAML frontmatter. In Markdown, put <code>name: {{ name }}</code>
          and a <code>description</code> on separate lines between two <code>---</code> lines.
        </p>
        <p v-if="item.kind === 'script'" class="mt-3 text-xs text-muted">
          Scripts sync automatically. Run them manually on each computer.
        </p>
      </template>

      <div v-else-if="tab === 'source'" class="flex flex-col gap-4">
        <dl class="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-3 text-sm">
          <dt class="text-muted">Origin</dt>
          <dd class="min-w-0 break-all font-mono text-[13px]">{{ sourceLabel }}</dd>
          <template v-if="!isNew">
            <dt class="text-muted">Version</dt>
            <dd class="tabular-nums">v{{ item.version }}, published {{ updated }}</dd>
          </template>
        </dl>
        <div v-if="checkable && !isNew" class="pt-2">
          <div class="flex flex-wrap items-center gap-3">
            <p class="min-w-0 flex-1 text-sm">
              <template v-if="upstreamState === 'idle'">Compare this skill with its origin.</template>
              <template v-else-if="upstreamState === 'checking'">Checking {{ source }}…</template>
              <template v-else-if="upstreamState === 'same'">Matches its origin.</template>
              <template v-else-if="upstreamState === 'changed'">The origin has a different version.</template>
              <template v-else-if="upstreamState === 'missing'">The origin no longer has a skill named {{ item.name }}.</template>
              <template v-else>{{ upstreamError }}</template>
            </p>
            <CopyPrompt action="refresh" :workspace="workspace" :item="item" />
            <UiButton
              v-if="upstreamState === 'changed'"
              class="rounded-full"
              size="sm"
              label="Review in editor"
              :disabled="dirty || !!publishing"
              @click="upstream && takeUpstream(upstream.body)"
            />
            <UiButton
              class="rounded-full"
              variant="outline"
              size="sm"
              icon="i-lucide-refresh-cw"
              label="Check origin"
              :loading="upstreamState === 'checking'"
              @click="checkSource"
            />
          </div>
          <p v-if="upstreamState === 'changed'" class="mt-2 text-xs text-muted">
            Opens the origin's version in Markdown as a draft. Your workspace keeps v{{ item.version }} until you publish.
          </p>
        </div>
      </div>

      <SkillComputers v-else-if="isSkill && !isNew" :item="item" :workspace="workspace" @refresh="emit('refresh')" />
      <div v-else class="flex flex-col gap-4">
        <p class="text-sm text-muted">
          Publishing makes revision {{ workspace.revision + 1 }} of {{ workspace.name }}. Online computers apply it within
          seconds. Offline ones catch up when they reconnect.
        </p>
        <p v-if="!workspace.machines.length" class="text-sm text-muted">
          No computers yet. Pair one from Computers to receive this {{ kindLabel }}.
        </p>
        <template v-else>
          <p class="text-sm font-medium tabular-nums">{{ current }} of {{ workspace.machines.length }} on the latest revision</p>
          <ul>
            <li v-for="machine in workspace.machines" :key="machine.id" class="flex flex-wrap items-center gap-3 py-3">
              <UiIcon name="i-lucide-monitor" class="text-muted" />
              <span class="min-w-0 flex-1 truncate text-sm">{{ machine.name }}</span>
              <MachineStatus :machine="machine" :revision="workspace.revision" />
            </li>
          </ul>
        </template>
      </div>
    </div>

    <footer class="flex flex-wrap items-center gap-2 py-3">
      <UiButton
        v-if="!isNew"
        class="rounded-full"
        variant="ghost"
        size="sm"
        icon="i-lucide-trash-2"
        label="Remove"
        :disabled="!!publishing || dirty"
        @click="confirmDelete = true"
      />
      <template v-if="!dirty && item.kind !== 'script'">
        <UiButton size="sm" class="rounded-full" variant="outline" label="Use in Claude" @click="setup?.open('Claude')" />
        <UiButton size="sm" class="rounded-full" variant="outline" label="Use in ChatGPT" @click="setup?.open('ChatGPT')" />
        <ChatSetup ref="setup" :workspace="workspace" :item="item" @refresh="emit('refresh')" />
      </template>
      <div v-if="!item.shared" class="ml-auto flex flex-wrap items-center justify-end gap-2">
        <CopyPrompt v-if="!item.managed" :action="isNew ? item.kind : 'edit'" :workspace="workspace" :item="item" />
        <UiButton v-if="dirty && (!automatic || failed || nameError || outdated)" :disabled="!!publishing" class="rounded-full" variant="ghost" size="sm" :label="isNew ? 'Cancel' : 'Discard'" @click="discard" />
        <UiButton
          v-if="!automatic || failed"
          class="rounded-full"
          size="sm"
          :label="failed ? 'Retry save' : isNew ? 'Publish' : 'Publish changes'"
          :disabled="!dirty || !!nameError || outdated"
          :loading="!!publishing"
          @click="publish"
        />
      </div>
    </footer>

    <UiModal
      v-model:open="confirmDelete"
      :title="`Remove ${item.name}?`"
      :description="item.shared
        ? `This removes the skill from your computers on the next sync. ${organization ? 'You can install it again in Organizations.' : 'You can accept it again in Invitations and CLI.'}`
        : item.managed
          ? 'People who use this skill will lose access. The public listing and release history will be removed.'
          : `Every computer in ${workspace.name} removes it on its next sync.`"
    >
      <template #footer>
        <div class="flex w-full flex-wrap justify-end gap-2">
          <CopyPrompt action="remove" :workspace="workspace" :item="item" />
          <UiButton class="rounded-full" variant="ghost" label="Keep it" @click="confirmDelete = false" />
          <UiButton class="rounded-full" color="error" label="Remove" :loading="deleting" @click="remove" />
        </div>
      </template>
    </UiModal>
  </section>
</template>
