<script setup lang="ts">
import { Markdown } from "@comark/vue"
import { useEventListener } from "@vueuse/core"
import { DocumentEditor } from "vite-hub/ui"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import LoadError from "./LoadError.vue"
import BlockEditor from "./BlockEditor.vue"

const props = defineProps<{ skill: Item; path: string; removed?: boolean; loading?: boolean; error?: string | null; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ retry: []; back: []; refresh: [] }>()
const toast = useToast()

const text = computed(() => props.skill.files?.[props.path] ?? "")
const markdown = computed(() => /\.(md|markdown)$/i.test(props.path))
const editable = computed(() => markdown.value && Boolean(props.skill.managed) && !props.skill.shared)
const name = computed(() => props.path.slice(props.path.lastIndexOf("/") + 1))
const folder = computed(() => props.path.slice(0, props.path.length - name.value.length))

const draft = ref(text.value)
const base = ref(text.value)
const dirty = computed(() => draft.value !== base.value)
const mode = ref<"rich" | "source">("rich")
const version = ref(props.skill.version)
const outdated = computed(() => dirty.value && version.value < props.skill.version)
watch([dirty, text, () => props.skill.version, () => props.loading], () => {
  // A successful publish can precede the matching workspace refresh.
  if (dirty.value || props.loading || props.skill.version < version.value) return
  version.value = props.skill.version
  draft.value = text.value
  base.value = text.value
  if (props.skill.files?.[props.path] === undefined) emit("back")
})
useEventListener(window, "beforeunload", event => {
  if (dirty.value) event.preventDefault()
})

const publishing = ref(false)
function finishEditing() {
  if (!dirty.value && !publishing.value) return true
  toast.add({ title: "Publish or discard your file edits before leaving.", color: "warning" })
  return false
}
defineExpose({ finishEditing, pending: computed(() => dirty.value || publishing.value) })
const router = useRouter()
let unregister: (() => void) | undefined
onMounted(() => { unregister = router.beforeEach(() => finishEditing()) })
onBeforeUnmount(() => unregister?.())

async function publish() {
  if (props.removed || props.loading || outdated.value || publishing.value || !editable.value || !dirty.value) return
  publishing.value = true
  const submitted = draft.value
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/skills`, {
      method: "POST",
      body: {
        action: "publish",
        itemId: props.skill.id,
        version: version.value,
        name: props.skill.name,
        body: props.skill.body,
        files: { ...props.skill.files, [props.path]: submitted },
      },
    })
    base.value = submitted
    version.value += 1
    toast.add({ title: `Published ${props.skill.name} v${version.value}`, description: `${props.path} is updated on every computer on its next sync.` })
    emit("refresh")
  } catch (error: unknown) {
    const { statusCode: status, data } = error as { statusCode?: number; data?: { message?: string } }
    toast.add(status === 409
      ? { title: "Someone published a newer version", description: "Copy your edits before loading the new version.", color: "warning" }
      : { title: "Couldn't publish", description: data?.message || "Your edits are still here. Try again in a moment.", color: "error" })
    if (status === 409) emit("refresh")
  } finally {
    publishing.value = false
  }
}
function discard() {
  if (publishing.value) return
  if (props.removed || props.skill.version < version.value) {
    draft.value = base.value
    return
  }
  if (props.loading) {
    if (!props.error) return
    draft.value = base.value
    emit("back")
    return
  }
  base.value = text.value
  draft.value = text.value
  version.value = props.skill.version
  if (props.skill.files?.[props.path] === undefined) emit("back")
}
</script>

<template>
  <section class="mx-auto flex w-full min-w-0 max-w-4xl flex-col">
    <p v-if="removed" role="alert" class="py-3 text-sm text-warning">This skill was removed. Copy your edits before discarding them.</p>
    <div v-else-if="outdated" role="alert" class="flex flex-wrap items-center gap-3 py-3 text-sm text-warning">
      <span>A newer version is available. Copy your edits before reloading.</span>
      <UiButton label="Load latest version" :disabled="loading || publishing" variant="outline" class="rounded-full" @click="discard" />
    </div>
    <LoadError v-if="loading && error" :description="error" title="File unavailable" label="Retry" @retry="emit('retry')" />
    <p v-if="loading && !error && !dirty" role="status" class="mt-4 text-sm text-muted">Loading file…</p>
    <DocumentEditor
      v-if="!loading || dirty"
      v-model="draft"
      v-model:mode="mode"
      :source-toggle="editable"
      class="pt-4 [&>[data-slot=document-editor-body]]:min-h-80"
    >
      <template #eyebrow>
        <button type="button" class="text-xs text-muted hover:text-default" @click="emit('back')">{{ skill.name }}</button>
        <span v-if="folder" class="text-xs text-dimmed">/ {{ folder.slice(0, -1) }}</span>
        <UiBadge v-if="dirty" label="Unpublished edits" color="warning" variant="subtle" size="sm" class="rounded-full" />
      </template>
      <template #title>
        <h1 class="font-mono text-lg font-semibold break-all">{{ name }}</h1>
      </template>
      <template v-if="editable" #actions>
        <UiButton v-if="dirty" :disabled="(loading && !error) || publishing" class="rounded-full" variant="ghost" size="sm" :label="loading && error ? 'Discard and leave' : 'Discard'" @click="discard" />
        <UiButton class="rounded-full" size="sm" label="Publish changes" :disabled="removed || loading || !dirty || outdated" :loading="publishing" @click="publish" />
      </template>
      <template v-if="!editable" #body>
        <Markdown v-if="markdown" :value="text" class="skill-file" />
        <pre v-else class="text-sm whitespace-pre-wrap wrap-anywhere">{{ text }}</pre>
      </template>
      <BlockEditor v-model="draft" @unavailable="mode = 'source'" />
    </DocumentEditor>
  </section>
</template>

<style scoped>
.skill-file { line-height: 1.6; overflow-wrap: anywhere; }
.skill-file :deep(:is(h1, h2, h3, h4)) { margin-top: 1.5rem; font-weight: 600; }
.skill-file :deep(h1) { font-size: var(--text-2xl); }
.skill-file :deep(h2) { font-size: var(--text-xl); }
.skill-file :deep(h3) { font-size: var(--text-lg); }
.skill-file :deep(:is(p, ol, ul, pre, table, blockquote)) { margin-top: 1rem; }
.skill-file :deep(ul) { list-style: disc; padding-left: 1.5rem; }
.skill-file :deep(ol) { list-style: decimal; padding-left: 1.5rem; }
.skill-file :deep(code) { font-size: var(--text-sm); }
.skill-file :deep(pre) { overflow-x: auto; border-radius: .5rem; background: var(--ui-bg-muted); padding: 1rem; }
.skill-file :deep(a) { text-decoration: underline; }
</style>
