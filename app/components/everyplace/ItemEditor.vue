<script setup lang="ts">
import { defineAsyncComponent, effectScope, type EffectScope, type Ref } from "vue"
import CopyPrompt from "./CopyPrompt.vue"
// Edits one skill, instruction or script and publishes it to every computer in the profile. Skills and instructions
// open in the visual editor, with Markdown one click away; scripts are code. An item without an id is a new draft.
import { formatTimeAgo, useEventListener } from "@vueuse/core"
import InlineEdit from "../ui/InlineEdit.vue"
import { FILE_NAME, SKILL_NAME } from "../../../shared/item-rules"
import { FRONT, skillFields } from "../../../shared/skill-fields"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import ChatSetup from "./ChatSetup.vue"
import BlockEditor from "./BlockEditor.vue"
import LoadError from "./LoadError.vue"
import MachineStatus from "./MachineStatus.vue"
import SkillGitHub from "./SkillGitHub.vue"
import PluginTargets from "./PluginTargets.vue"

const SkillSharing = defineAsyncComponent(() => import("./SkillSharing.vue"))
const HistoryList = defineAsyncComponent(() => import("./HistoryList.vue"))

const props = defineProps<{ item: Item; workspace: WorkspaceDetail; updateVersion?: number; loading?: boolean; error?: string | null }>()
const historyOpen = ref(false)
const sharing = useTemplateRef<InstanceType<typeof SkillSharing>>("sharing")
const sharingOpen = ref(false)
const sharingMounted = ref(false)
function openSharing() {
  sharingMounted.value = true
  sharingOpen.value = true
}
const emit = defineEmits<{ saved: [item: Item]; deleted: []; refresh: []; close: []; retry: [] }>()
const setup = ref<InstanceType<typeof ChatSetup>>()
const nameEditor = ref<InstanceType<typeof InlineEdit>>()
const toast = useToast()

const base = shallowRef(props.item)
const isNew = computed(() => !props.item.id)
const bodyUnavailable = computed(() => Boolean(base.value.bodyDeferred) && !isNew.value)
const bodyWaiting = computed(() => Boolean(bodyUnavailable.value && (props.loading || !props.error)))
const draft = ref(props.item.bodyDeferred ? "" : props.item.body)
const longBody = computed(() => {
  const limit = 3000
  if (bodyUnavailable.value) return (base.value.bodyLength ?? 0) > limit
  // SQLite length() counts Unicode code points. Stop as soon as the height is known.
  if (draft.value.length <= limit) return false
  let count = 0
  for (const character of draft.value) {
    if (character === "\0") break
    if (++count > limit) return true
  }
  return false
})
const name = ref(props.item.name)
const typedName = ref<string>()
const pendingDescription = ref<string | null>(null)
let descriptionEpoch = 0
let writerPromise: Promise<typeof import("../../../shared/skill-fields-write")> | undefined
let loadedWithField: typeof import("../../../shared/skill-fields-write").withField | undefined
function loadSkillFieldsWrite() {
  if (import.meta.server) return Promise.reject(new Error("Skill editing runs in the browser."))
  writerPromise ??= import("../../../shared/skill-fields-write").then(mod => {
    loadedWithField = mod.withField
    return mod
  }, (error) => {
    writerPromise = undefined
    throw error
  })
  return writerPromise
}
function applyPendingDescription(withField: typeof import("../../../shared/skill-fields-write").withField) {
  if (pendingDescription.value === null) return
  const value = pendingDescription.value
  pendingDescription.value = null
  draft.value = withField(draft.value, "description", value)
}
const namePending = computed(() => typedName.value !== undefined && typedName.value !== name.value)
const dirty = computed(() => isNew.value || (!bodyUnavailable.value && draft.value !== base.value.body) || name.value !== base.value.name || pendingDescription.value !== null)
const outdated = computed(() => base.value.version < props.item.version)
watch(
  () => props.item,
  item => {
    const hydratedSameOrNewer = Boolean(base.value.bodyDeferred) && !item.bodyDeferred && item.id === base.value.id && item.version >= base.value.version
    if (hydratedSameOrNewer && !dirty.value && !namePending.value) {
      base.value = item
      draft.value = item.body
      name.value = item.name
      return
    }
    if (dirty.value || namePending.value) return
    if (!item.bodyDeferred && base.value.files === undefined && item.files !== undefined && item.id === base.value.id && item.version === base.value.version) {
      base.value = item
      return
    }
    if (!item.shared && item.version <= base.value.version) return
    draft.value = item.bodyDeferred ? "" : item.body
    name.value = item.name
    base.value = item
  },
)

const isSkill = computed(() => props.item.kind === "skill")
const fields = computed(() => skillFields(bodyUnavailable.value ? props.item.body : draft.value))
const description = computed({
  get: () => pendingDescription.value ?? fields.value.description,
  set: (value) => {
    if (loadedWithField) {
      pendingDescription.value = null
      draft.value = loadedWithField(draft.value, "description", value)
      return
    }
    pendingDescription.value = value
    const epoch = ++descriptionEpoch
    void loadSkillFieldsWrite().then(({ withField }) => {
      if (epoch === descriptionEpoch) applyPendingDescription(withField)
    }).catch(() => {})
  },
})
const missingFields = computed(() => isSkill.value && !props.item.shared && (!fields.value.name || !description.value.trim()))
const content = computed({
  get: () => (isSkill.value ? draft.value.replace(FRONT, "").replace(/^\n+/, "") : draft.value),
  set: (value) => {
    const front = isSkill.value ? draft.value.match(FRONT)?.[0] : undefined
    draft.value = front ? `${front.trimEnd()}\n\n${value}` : value
  },
})

function checkName(value: string) {
  if (!value.trim()) return "Give it a name"
  if (isSkill.value && !SKILL_NAME.test(value)) return "Use lowercase words joined by dashes, like meeting-notes"
  if (!isSkill.value && (!FILE_NAME.test(value) || value.includes(".."))) return "Use letters, digits, dots, dashes and underscores"
  const taken = props.workspace.items.some(
    (other) => other.kind === props.item.kind && other.name === value && other.id !== props.item.id,
  )
  return taken ? "Another one already has this name" : ""
}
const nameError = computed(() => checkName(name.value))
function trackNameInput(event: Event) {
  if (event.target instanceof HTMLInputElement) typedName.value = event.target.value.trim()
}
function acceptName(value: string) {
  if (typedName.value === value) typedName.value = undefined
  name.value = value
}

const tab = ref<"edit" | "source" | "computers">(isSkill.value && !isNew.value ? "computers" : "edit")
const mode = ref<"visual" | "markdown">("visual")
const visualReady = ref(false)
const controlsHidden = computed(() => bodyWaiting.value || (
  !bodyUnavailable.value && tab.value === "edit" && !props.item.shared &&
  props.item.kind !== "script" && mode.value === "visual" && !visualReady.value
))
const tabs = computed(() => [
  { value: "edit" as const, label: props.item.shared ? "Read" : "Edit" },
  ...(isSkill.value && !props.item.shared ? [{ value: "source" as const, label: "Source" }] : []),
  { value: "computers" as const, label: "Computers" },
])

const reviewing = ref(false)
const automatic = computed(() => isSkill.value && !isNew.value && !props.item.managed && !props.item.shared && !reviewing.value)
const failed = ref(false)
const failure = ref("")
const publishing = shallowRef<Promise<boolean>>()
let savingName: Promise<boolean> | undefined
let timer: ReturnType<typeof setTimeout>
function publish(nextName = name.value) {
  clearTimeout(timer)
  if (publishing.value) return publishing.value
  if (bodyUnavailable.value || (!dirty.value && nextName === base.value.name) || checkName(nextName) || outdated.value) return Promise.resolve(false)
  publishing.value = save(nextName).finally(() => { publishing.value = undefined })
  return publishing.value
}
async function publishFromFooter() {
  if (bodyUnavailable.value) return
  if (nameEditor.value && !await nameEditor.value.commit()) return
  if (!namePending.value && dirty.value) await publish()
}
async function save(submittedName: string) {
  if (base.value.bodyDeferred && !isNew.value) return false
  failed.value = false
  failure.value = ""
  try {
    if (pendingDescription.value !== null) {
      const { withField } = await loadSkillFieldsWrite()
      applyPendingDescription(withField)
    }
    const submitted = draft.value
    const rename = submittedName !== base.value.name
    const needsWrite = isSkill.value && !props.item.managed && (rename || !automatic.value)
    const body = needsWrite ? (await loadSkillFieldsWrite()).withField(submitted, "name", submittedName) : submitted
    if (props.item.managed) {
      const current = base.value
      const nextName = current.name
      let files = current.files ?? (props.item.version === current.version ? props.item.files : undefined)
      if (files === undefined && current.filePaths?.length) {
        let fetched: Item
        try {
          fetched = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items/${current.id}`)
        } catch {
          throw { statusCode: 503, data: { message: "Couldn't load the skill's supporting files before publishing. Try again." } }
        }
        if (fetched.version !== current.version) {
          throw { statusCode: 409 }
        }
        if (!fetched.files || current.filePaths.some(path => !Object.hasOwn(fetched.files!, path))) {
          throw { statusCode: 503, data: { message: "Couldn't verify the skill's supporting files before publishing. Try again." } }
        }
        files = fetched.files
      }
      await $fetch(`/api/workspaces/${props.workspace.id}/skills`, {
        method: "POST",
        body: { action: "publish", itemId: current.id, version: current.version, name: nextName, body, files: files ?? {} },
      })
      base.value = { ...current, ...(files !== undefined && { files }), name: nextName, body, version: current.version + 1 }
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
        name: submittedName.trim(),
        body,
        source: props.item.source,
      },
    })
    base.value = saved
    if (draft.value === submitted) draft.value = saved.body
    else if (rename && isSkill.value && fields.value.name === skillFields(submitted).name) {
      draft.value = (await loadSkillFieldsWrite()).withField(draft.value, "name", saved.name)
    }
    if (!automatic.value) toast.add({ title: `Published ${saved.name}`, description: "Computers pick it up on their next sync." })
    reviewing.value = false
    emit("saved", saved)
    return true
  } catch (error: unknown) {
    failed.value = true
    const { statusCode: status, data } = error as { statusCode?: number; data?: { message?: string; data?: { current?: Item } } }
    // Every other 409, such as a name in use, says in its message what to change.
    const outrun = status === 409 && (!data?.message || !!data.data?.current)
    failure.value = outrun ? "Someone published a newer version" : "Couldn't publish"
    toast.add(
      outrun
        ? { title: failure.value, description: "Copy your edits before loading the new version.", color: "warning" }
        : { title: failure.value, description: ((props.item.managed || status === 409) && data?.message) || "Your edits are still here. Try again in a moment.", color: "error" },
    )
    if (status === 409) emit("refresh")
    return false
  }
}
async function saveName(value: string) {
  if (bodyUnavailable.value) throw new Error("Content is still loading")
  if (!automatic.value) return acceptName(value)
  savingName = publishName(value).finally(() => { savingName = undefined })
  if (!await savingName) throw new Error(outdated.value ? "A newer version is available" : failure.value || "Couldn't publish")
}
async function publishName(value: string) {
  if (publishing.value) await publishing.value
  if (!await publish(value)) return false
  acceptName(value)
  return true
}
watch([draft, pendingDescription, publishing, automatic, bodyUnavailable], () => {
  clearTimeout(timer)
  if (automatic.value && !bodyUnavailable.value && !publishing.value && dirty.value && !failed.value && !outdated.value && !nameError.value) {
    timer = setTimeout(publish, 500)
  }
})
async function finishEditing(): Promise<boolean> {
  if (savingName && !await savingName) return false
  if (publishing.value && !await publishing.value) return false
  if (!dirty.value && !namePending.value) return true
  if (namePending.value || !automatic.value || nameError.value || outdated.value || failed.value) {
    toast.add({ title: "Save or discard your edits before leaving.", color: "warning" })
    return false
  }
  return await publish() && !dirty.value && !namePending.value
}
defineExpose({ finishEditing })
const router = useRouter()
let unregister: (() => void) | undefined
onMounted(() => {
  unregister = router.beforeEach(() => finishEditing())
  useEventListener(window, "beforeunload", event => {
    if (dirty.value || namePending.value || publishing.value) event.preventDefault()
  })
})
onBeforeUnmount(() => {
  descriptionEpoch++
  clearTimeout(timer)
  unregister?.()
})
function discard() {
  descriptionEpoch++
  pendingDescription.value = null
  nameEditor.value?.cancel()
  if (isNew.value) return emit("close")
  if (outdated.value) base.value = props.item
  draft.value = base.value.bodyDeferred ? "" : base.value.body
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
  } catch (error) {
    toast.add({ title: "Couldn't remove it", description: problemText(error), color: "error" })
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
  if (bodyUnavailable.value || props.item.bodyDeferred) {
    upstreamError.value = "Skill content is still loading. Try again in a moment."
    upstreamState.value = "failed"
    return
  }
  upstreamState.value = "checking"
  let importer: typeof import("../../utils/skill-import") | undefined
  try {
    importer = await import("../../utils/skill-import")
    const skills = await importer.importSkills(source.value)
    const match = skills.find((skill) => skill.name === props.item.name) ?? (skills.length === 1 ? skills[0] : undefined)
    upstream.value = match ?? null
    upstreamState.value = !match ? "missing" : match.body.trim() === props.item.body.trim() ? "same" : "changed"
  } catch (error) {
    upstreamError.value = importer?.importFailure(error) ?? "Couldn't load the skill importer. Try again."
    upstreamState.value = "failed"
  }
}
function takeUpstream(body: string) {
  descriptionEpoch++
  pendingDescription.value = null
  reviewing.value = true
  draft.value = body
  tab.value = "edit"
  mode.value = "markdown"
}

const sourceClock = shallowRef<{ now: Ref<Date> } | null>(null)
let sourceClockScope: EffectScope | null = null
function stopSourceClock() {
  sourceClockScope?.stop()
  sourceClockScope = null
  sourceClock.value = null
}
watch(() => tab.value === "source" && !isNew.value, (active) => {
  if (!active) {
    stopSourceClock()
    return
  }
  if (sourceClockScope || typeof useClock !== "function") return
  sourceClockScope = effectScope()
  const clockNow = sourceClockScope.run(() => useClock(15_000))
  sourceClock.value = clockNow ? { now: clockNow } : null
}, { immediate: true })
onBeforeUnmount(stopSourceClock)

const updated = computed(() => {
  if (tab.value !== "source" || isNew.value || typeof formatTimeAgo !== "function") return ""
  return formatTimeAgo(new Date(props.item.updatedAt), {}, sourceClock.value?.now.value ?? new Date())
})
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)
const kindLabel = computed(() => ({ skill: "skill", instruction: "instructions", script: "script", connection: "connection" })[props.item.kind])
</script>

<template>
  <section class="mx-auto flex w-full min-w-0 max-w-4xl flex-col">
    <header class="flex flex-wrap items-center gap-3 border-b border-default py-4">
      <UiIcon
        :name="item.kind === 'script' ? 'i-lucide-square-terminal' : item.kind === 'instruction' ? 'i-lucide-scroll-text' : 'i-lucide-book-open'"
        class="shrink-0 text-muted"
      />
      <div class="min-w-32 flex-1" @input="trackNameInput">
        <InlineEdit
          ref="nameEditor"
          :model-value="name"
          :save="saveName"
          :validate="checkName"
          :readonly="bodyUnavailable || item.managed || item.shared || (isSkill && !fields.editable.name)"
          class="text-base font-semibold"
          :class="isSkill && 'font-mono text-sm'"
          :placeholder="isSkill ? 'skill-name' : 'Name'"
          :label="`Name of this ${kindLabel}`"
          @cancel="typedName = undefined"
        />
        <p v-if="nameError && dirty && !name.trim()" class="text-xs text-error">{{ nameError }}</p>
      </div>
      <UiBadge v-if="!isNew" :label="`v${base.version}`" variant="subtle" size="sm" class="rounded-full font-mono" />
      <UiBadge v-if="isNew" label="Draft" variant="outline" size="sm" class="rounded-full" />
      <span v-else-if="automatic" role="status" class="text-xs text-muted">
        {{ publishing ? "Saving…" : failed || outdated || nameError ? "Unsaved" : dirty ? "Waiting to save" : "Saved" }}
      </span>
      <UiBadge v-else-if="dirty" label="Unpublished edits" color="warning" variant="subtle" size="sm" class="rounded-full" />
      <SkillGitHub
        v-if="automatic && base.source.startsWith('github:')" :key="base.id + base.version"
        :item="base" :workspace-id="workspace.id" :disabled="dirty || !!publishing || outdated || bodyUnavailable"
        @pull="takeUpstream"
      />
      <template v-if="isSkill && !isNew">
        <UiButton
          size="sm" variant="outline" :disabled="bodyUnavailable || dirty || !!publishing || !!sharing?.pending"
          :icon="item.shared ? 'i-lucide-history' : 'i-lucide-user-plus'" :label="item.shared ? 'Versions' : 'Share'"
          @click="openSharing"
        />
        <SkillSharing
          v-if="sharingMounted" ref="sharing" v-model:open="sharingOpen" :item="item" :workspace-id="workspace.id"
          @refresh="emit('refresh')" @left="emit('deleted')"
        />
      </template>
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
      <div v-if="tab === 'edit' && item.kind !== 'script' && !item.shared" class="everyplace-segment sm:ml-auto" role="group" aria-label="Editor">
        <button type="button" :aria-pressed="mode === 'visual'" @click="mode = 'visual'">Visual</button>
        <button type="button" :aria-pressed="mode === 'markdown'" @click="mode = 'markdown'">Markdown</button>
      </div>
    </div>

    <div class="flex-1 py-5" :class="tab === 'edit' && longBody ? 'min-h-dvh' : 'min-h-80'">
      <div v-if="tab === 'edit' && item.shared" class="space-y-4">
        <p class="text-sm text-muted">{{ organization ? `Shared by ${organization}.` : "Shared with you." }} Choose Computers to install this skill.</p>
        <p v-if="updateVersion" class="text-sm text-success">v{{ updateVersion }} available. Open Versions to review the files.</p>
        <p v-if="bodyWaiting" role="status" class="py-4 text-sm text-muted">Loading {{ kindLabel }}…</p>
        <LoadError v-else-if="bodyUnavailable" :description="props.error ?? undefined" :title="`${kindLabel} unavailable`" label="Retry" @retry="emit('retry')" />
        <pre v-else class="rounded-lg bg-muted p-4 text-sm whitespace-pre-wrap wrap-anywhere">{{ item.body }}</pre>
      </div>
      <template v-else-if="tab === 'edit'">
        <p v-if="bodyWaiting" role="status" class="py-4 text-sm text-muted">Loading {{ kindLabel }}…</p>
        <LoadError v-else-if="bodyUnavailable" :description="props.error ?? undefined" :title="`Couldn't load ${kindLabel}`" label="Retry" @retry="emit('retry')" />
        <template v-else>
          <textarea
            v-if="item.kind === 'script'"
            v-model="draft"
            spellcheck="false"
            rows="14"
            class="everyplace-grow min-h-72 rounded-lg p-4 font-mono text-sm leading-relaxed"
            placeholder="#!/usr/bin/env bash"
            aria-label="Script"
          />
          <textarea
            v-else-if="mode === 'markdown'"
            v-model="draft"
            spellcheck="false"
            rows="14"
            class="everyplace-grow min-h-72 rounded-lg p-4 font-mono text-sm leading-relaxed"
            aria-label="Markdown"
          />
          <div v-else class="flex flex-col gap-5">
            <div v-if="isSkill" class="flex flex-col gap-1.5">
              <label :for="`desc-${item.id || 'new'}`" class="text-sm font-medium">
                When to use it
              </label>
              <UiTextarea
                :id="`desc-${item.id || 'new'}`"
                v-model="description"
                :rows="2"
                :disabled="!fields.editable.description"
                placeholder="Use this when you turn meeting notes into decisions and owners"
                @focus="void loadSkillFieldsWrite().catch(() => {})"
              />
            </div>
            <BlockEditor v-model="content" @ready="visualReady = true" @vue:unmounted="visualReady = false" @unavailable="mode = 'markdown'" />
          </div>
          <p v-if="isSkill && (!fields.editable.name || !fields.editable.description)" class="mt-3 text-xs text-warning">
            Use Markdown to edit the YAML header.
          </p>
          <p v-else-if="missingFields" class="mt-3 text-xs text-warning">
            To share this skill, start SKILL.md with YAML frontmatter. In Markdown, put <code>name: {{ name }}</code>
            and a <code>description</code> on separate lines between two <code>---</code> lines.
          </p>
          <p v-if="item.kind === 'script'" class="mt-3 text-xs text-muted">
            Scripts sync automatically. Run them manually on each computer.
          </p>
        </template>
      </template>

      <div v-else-if="tab === 'source'" class="flex flex-col gap-4">
        <dl class="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-3 text-sm">
          <dt class="text-muted">Origin</dt>
          <dd class="min-w-0 break-all font-mono text-sm">{{ sourceLabel }}</dd>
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
              :disabled="bodyUnavailable"
              :loading="upstreamState === 'checking'"
              @click="checkSource"
            />
          </div>
          <p v-if="upstreamState === 'changed'" class="mt-2 text-xs text-muted">
            Opens the origin's version in Markdown as a draft. Your profile keeps v{{ item.version }} until you publish.
          </p>
        </div>
      </div>

      <template v-else-if="isSkill && !isNew">
        <PluginTargets :items="[item]" :workspace="workspace" @refresh="emit('refresh')" />
        <section class="py-4">
          <div class="mb-3 flex items-center justify-between gap-3">
            <h2 class="text-lg font-semibold">SKILL.md</h2>
            <UiButton v-if="!item.shared" icon="i-lucide-pencil" size="sm" label="Edit" variant="outline" @click="tab = 'edit'" />
          </div>
          <p v-if="bodyWaiting" role="status" class="py-4 text-sm text-muted">Loading SKILL.md…</p>
          <LoadError v-else-if="bodyUnavailable" :description="props.error ?? undefined" title="SKILL.md unavailable" label="Retry" @retry="emit('retry')" />
          <pre v-else class="max-h-80 overflow-auto rounded-lg bg-muted p-4 text-sm whitespace-pre-wrap wrap-anywhere">{{ item.body }}</pre>
        </section>
      </template>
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

    <footer class="flex flex-wrap items-center gap-2 py-3" :class="controlsHidden && 'invisible'">
      <UiButton
        v-if="!isNew"
        class="rounded-full"
        variant="ghost"
        size="sm"
        icon="i-lucide-trash-2"
        label="Remove"
        :disabled="!!publishing || dirty || namePending"
        @click="confirmDelete = true"
      />
      <template v-if="!dirty && item.kind !== 'script'">
        <UiButton size="sm" class="rounded-full" variant="outline" label="Use in Claude" @click="setup?.open('Claude')" />
        <UiButton size="sm" class="rounded-full" variant="outline" label="Use in ChatGPT" @click="setup?.open('ChatGPT')" />
        <ChatSetup ref="setup" :workspace="workspace" :item="item" @refresh="emit('refresh')" />
      </template>
      <div v-if="!item.shared" class="ml-auto flex flex-wrap items-center justify-end gap-2">
        <CopyPrompt v-if="!item.managed" :action="isNew ? item.kind : 'edit'" :workspace="workspace" :item="item" />
        <UiButton v-if="(dirty || namePending) && (!automatic || failed || nameError || outdated)" :disabled="!!publishing" class="rounded-full" variant="ghost" size="sm" :label="isNew ? 'Cancel' : 'Discard'" @click="discard" />
        <UiButton
          v-if="!automatic || failed"
          class="rounded-full"
          size="sm"
          :label="failed ? 'Retry save' : isNew ? 'Publish' : 'Publish changes'"
          :disabled="bodyUnavailable || (!dirty && !namePending) || outdated"
          :loading="!!publishing"
          @click="publishFromFooter"
        />
      </div>
    </footer>

    <details v-if="!isNew" class="mt-8 text-sm" :class="controlsHidden && 'invisible'" @toggle="historyOpen = ($event.target as HTMLDetailsElement).open">
      <summary class="cursor-pointer font-medium text-muted">History</summary>
      <HistoryList v-if="historyOpen" class="mt-3" :workspace="workspace" :filters="{ subject: `item:${item.id}` }" :limit="20" />
    </details>

    <LazyUiModal
      v-if="confirmDelete"
      v-model:open="confirmDelete"
      :title="`Remove ${item.name}?`"
      :description="item.shared
        ? `This removes the skill from your computers on the next sync. ${organization ? 'Switch to the organization to install it again.' : 'You can accept it again in Invitations and CLI.'}`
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
    </LazyUiModal>
  </section>
</template>
