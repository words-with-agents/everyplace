<script setup lang="ts">
// Edits one skill, instruction or script and publishes it to every computer in the workspace. Skills and instructions
// open in the visual editor, with Markdown one click away; scripts are code. An item without an id is a new draft.
import { useTimeAgo } from "@vueuse/core"
import { importFailure, importSkills } from "../../utils/skill-import"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import ChatSetup from "./ChatSetup.vue"
import BlockEditor from "./BlockEditor.vue"
import MachineStatus from "./MachineStatus.vue"

const props = defineProps<{ item: Item; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ saved: [item: Item]; deleted: []; refresh: []; close: [] }>()
const setup = ref<InstanceType<typeof ChatSetup>>()
const toast = useToast()

const draft = ref(props.item.body)
const name = ref(props.item.name)
const baseVersion = ref(props.item.version)
const isNew = computed(() => !props.item.id)
const dirty = computed(() => isNew.value || draft.value !== props.item.body || name.value !== props.item.name)
const outdated = computed(() => baseVersion.value < props.item.version)
watch(
  () => props.item,
  (item, previous) => {
    if (draft.value !== previous.body || name.value !== previous.name) return
    draft.value = item.body
    name.value = item.name
    baseVersion.value = item.version
  },
)

// Skill frontmatter: the visual view edits `description` as a field and the rest as blocks.
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/
function field(body: string, key: string) {
  const value = body.match(FRONT)?.[1]?.match(new RegExp(`^${key}:\\s*(.*)$`, "m"))?.[1]?.trim() ?? ""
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
  return `---\n${lines.join("\n")}\n---\n${body.slice(front[0].length)}`
}
const isSkill = computed(() => props.item.kind === "skill")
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
  { value: "edit" as const, label: "Edit" },
  ...(isSkill.value ? [{ value: "source" as const, label: "Source" }] : []),
  { value: "computers" as const, label: "Computers" },
])

const publishing = ref(false)
async function publish() {
  if (nameError.value || outdated.value) return
  publishing.value = true
  const body = isSkill.value ? withField(draft.value, "name", name.value) : draft.value
  try {
    const saved = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST",
      body: {
        ...(isNew.value ? {} : { id: props.item.id, version: baseVersion.value }),
        kind: props.item.kind,
        name: name.value.trim(),
        body,
        source: props.item.source,
      },
    })
    baseVersion.value = saved.version
    draft.value = saved.body
    toast.add({ title: `Published ${saved.name}`, description: "Computers in this workspace pick it up on their next sync." })
    emit("saved", saved)
  } catch (error: unknown) {
    const status = (error as { statusCode?: number }).statusCode
    toast.add(
      status === 409
        ? { title: "Someone published a newer version", description: "Copy your edits before loading the new version.", color: "warning" }
        : { title: "Couldn't publish", description: "Your edits are still here. Try again in a moment.", color: "error" },
    )
    emit("refresh")
  } finally {
    publishing.value = false
  }
}
function discard() {
  if (isNew.value) return emit("close")
  baseVersion.value = props.item.version
  draft.value = props.item.body
  name.value = props.item.name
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
const checkable = computed(() => /^(npm|github|index):/.test(source.value))
const sourceLabel = computed(() => {
  if (!source.value) return "Written in Loadout"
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
function takeUpstream() {
  if (!upstream.value) return
  draft.value = upstream.value.body
  tab.value = "edit"
  mode.value = "markdown"
}

const updated = useTimeAgo(() => props.item.updatedAt)
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)
const kindLabel = computed(() => ({ skill: "skill", instruction: "instructions", script: "script", connection: "connection" })[props.item.kind])
</script>

<template>
  <section class="flex min-w-0 flex-col">
    <header class="flex flex-wrap items-center gap-3 border-b border-default py-3.5">
      <UIcon
        :name="item.kind === 'script' ? 'i-lucide-square-terminal' : item.kind === 'instruction' ? 'i-lucide-scroll-text' : 'i-lucide-book-open'"
        class="size-4 shrink-0 text-muted"
      />
      <div class="min-w-0 flex-1">
        <input
          v-model="name"
          class="w-full truncate bg-transparent text-[15px] font-semibold outline-none placeholder:text-dimmed"
          :class="isSkill && 'font-mono text-sm'"
          :placeholder="isSkill ? 'skill-name' : 'Name'"
          :aria-label="`Name of this ${kindLabel}`"
          :aria-invalid="!!nameError"
          spellcheck="false"
        />
        <p v-if="nameError && dirty" class="text-xs text-error">{{ nameError }}</p>
      </div>
      <UBadge v-if="!isNew" :label="`v${item.version}`" color="neutral" variant="subtle" size="sm" class="rounded-full font-mono" />
      <UBadge v-if="isNew" label="Draft" color="neutral" variant="outline" size="sm" class="rounded-full" />
      <UBadge v-else-if="dirty" label="Unpublished edits" color="warning" variant="subtle" size="sm" class="rounded-full" />
    </header>
    <div v-if="outdated" role="alert" class="flex flex-wrap items-center gap-3 border-b border-default p-4 text-sm">
      <span>A newer version is available. Copy your edits before reloading.</span>
      <UButton label="Load latest version" color="neutral" variant="outline" class="rounded-full" @click="discard" />
    </div>

    <div class="flex flex-wrap items-center gap-2 border-b border-default py-2.5">
      <div class="loadout-segment" role="group" aria-label="Section">
        <button v-for="t in tabs" :key="t.value" type="button" :aria-pressed="tab === t.value" @click="tab = t.value">
          {{ t.label }}
        </button>
      </div>
      <div v-if="tab === 'edit' && item.kind !== 'script'" class="loadout-segment ml-auto" role="group" aria-label="Editor">
        <button type="button" :aria-pressed="mode === 'visual'" @click="mode = 'visual'">Visual</button>
        <button type="button" :aria-pressed="mode === 'markdown'" @click="mode = 'markdown'">Markdown</button>
      </div>
    </div>

    <div class="min-h-80 flex-1 py-5">
      <template v-if="tab === 'edit'">
        <textarea
          v-if="item.kind === 'script'"
          v-model="draft"
          spellcheck="false"
          rows="14"
          class="loadout-grow min-h-72 rounded-lg border border-default bg-muted p-4 font-mono text-[13px] leading-relaxed"
          placeholder="#!/usr/bin/env bash"
          aria-label="Script"
        />
        <textarea
          v-else-if="mode === 'markdown'"
          v-model="draft"
          spellcheck="false"
          rows="14"
          class="loadout-grow min-h-72 font-mono text-[13px] leading-relaxed"
          aria-label="Markdown"
        />
        <div v-else class="flex flex-col gap-5">
          <div v-if="isSkill" class="flex flex-col gap-1.5">
            <label :for="`desc-${item.id || 'new'}`" class="text-xs font-medium uppercase tracking-[0.08em] text-muted">
              When to use it
            </label>
            <UInput
              :id="`desc-${item.id || 'new'}`"
              v-model="description"
              placeholder="Use this when you turn meeting notes into decisions and owners"
            />
            <p class="text-xs text-dimmed">Agents read this line to decide when to load the skill.</p>
          </div>
          <BlockEditor v-model="content" />
        </div>
        <p v-if="item.kind === 'script'" class="mt-3 text-xs text-muted">
          Computers receive scripts with the workspace. They run only when someone runs them on that computer.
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
        <div v-if="checkable && !isNew" class="border-t border-default pt-4">
          <div class="flex flex-wrap items-center gap-3">
            <p class="min-w-0 flex-1 text-sm">
              <template v-if="upstreamState === 'idle'">Compare this skill with its origin.</template>
              <template v-else-if="upstreamState === 'checking'">Checking {{ source }}…</template>
              <template v-else-if="upstreamState === 'same'">Matches its origin.</template>
              <template v-else-if="upstreamState === 'changed'">The origin has a different version.</template>
              <template v-else-if="upstreamState === 'missing'">The origin no longer has a skill named {{ item.name }}.</template>
              <template v-else>{{ upstreamError }}</template>
            </p>
            <UButton
              v-if="upstreamState === 'changed'"
              class="rounded-full"
              color="neutral"
              size="sm"
              label="Review in editor"
              @click="takeUpstream"
            />
            <UButton
              class="rounded-full"
              color="neutral"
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
          <ul class="divide-y divide-default border-t border-default">
            <li v-for="machine in workspace.machines" :key="machine.id" class="flex flex-wrap items-center gap-3 py-3">
              <UIcon name="i-lucide-monitor" class="size-4 text-muted" />
              <span class="min-w-0 flex-1 truncate text-sm">{{ machine.name }}</span>
              <MachineStatus :machine="machine" :revision="workspace.revision" />
            </li>
          </ul>
        </template>
      </div>
    </div>

    <footer class="flex flex-wrap items-center gap-2 border-t border-default py-3">
      <UButton
        v-if="!isNew"
        class="rounded-full"
        color="neutral"
        variant="ghost"
        size="sm"
        icon="i-lucide-trash-2"
        label="Remove"
        @click="confirmDelete = true"
      />
      <template v-if="!dirty && item.kind !== 'script'">
        <UButton size="sm" class="rounded-full" color="neutral" variant="outline" label="Use in Claude" @click="setup?.open('Claude')" />
        <UButton size="sm" class="rounded-full" color="neutral" variant="outline" label="Use in ChatGPT" @click="setup?.open('ChatGPT')" />
        <ChatSetup ref="setup" :workspace="workspace" :item="item" @refresh="emit('refresh')" />
      </template>
      <div class="ml-auto flex gap-2">
        <UButton v-if="dirty" class="rounded-full" color="neutral" variant="ghost" size="sm" :label="isNew ? 'Cancel' : 'Discard'" @click="discard" />
        <UButton
          class="rounded-full"
          color="neutral"
          size="sm"
          :label="isNew ? 'Publish' : 'Publish changes'"
          :disabled="!dirty || !!nameError || outdated"
          :loading="publishing"
          @click="publish"
        />
      </div>
    </footer>

    <UModal
      v-model:open="confirmDelete"
      :title="`Remove ${item.name}?`"
      :description="`Every computer in ${workspace.name} removes it on its next sync.`"
    >
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton class="rounded-full" color="neutral" variant="ghost" label="Keep it" @click="confirmDelete = false" />
          <UButton class="rounded-full" color="error" label="Remove" :loading="deleting" @click="remove" />
        </div>
      </template>
    </UModal>
  </section>
</template>
