<script setup lang="ts">
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
// Scripts and instructions: a list and the same editor skills use. A new one is a draft until it's published.
import { formatTimeAgo } from "@vueuse/core"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import ItemEditor from "./ItemEditor.vue"

const props = defineProps<{ kind: "script" | "instruction"; workspace: WorkspaceDetail; itemId?: string }>()
const emit = defineEmits<{ refresh: [] }>()

const copy = computed(() =>
  props.kind === "script"
    ? {
        title: "Scripts",
        lead: "Save scripts on every computer. You choose when to run them.",
        add: "New script",
        icon: "i-mingcute-terminal-box-line",
        starter: "#!/usr/bin/env bash\nset -euo pipefail\n\n",
        name: "new-script.sh",
      }
    : {
        title: "Instructions",
        lead: "Share project conventions and working agreements with your agents in AGENTS.md.",
        add: "New instructions",
        icon: "i-mingcute-document-line",
        starter: "# How we work\n\n- \n",
        name: "AGENTS.md",
      },
)

const items = computed(() =>
  props.workspace.items.filter((item) => item.kind === props.kind).sort((a, b) => a.name.localeCompare(b.name)),
)
const draft = ref<Item | null>(null)
const intro = computed(() => !items.value.length && !draft.value ? { icon: copy.value.icon, text: copy.value.lead } : undefined)
const showList = ref(false)
const selectedId = ref<string | null>(props.itemId ?? items.value[0]?.id ?? null)
const selected = computed(() => draft.value ?? items.value.find((item) => item.id === selectedId.value) ?? null)
const updated = (item: Item) => formatTimeAgo(new Date(item.updatedAt))

function create() {
  showList.value = false
  draft.value = { id: "", kind: props.kind, name: copy.value.name, body: copy.value.starter, source: "", version: 0, updatedAt: Date.now() }
}
function select(id: string) {
  showList.value = false
  draft.value = null
  selectedId.value = id
}
function saved(item: Item) {
  draft.value = null
  selectedId.value = item.id
  emit("refresh")
}
function deleted() {
  selectedId.value = items.value.find((item) => item.id !== selectedId.value)?.id ?? null
  emit("refresh")
}
</script>

<template>
  <div v-if="intro" class="my-auto py-8 lg:px-10">
    <PageHeader :title="copy.title" :intro="intro">
      <CopyPrompt :action="kind" :workspace="workspace" />
      <UiButton icon="i-lucide-plus" :label="copy.add" @click="create" />
    </PageHeader>
  </div>
  <div v-else class="explorer">
    <aside class="explorer-list" :class="selected && !showList && 'max-lg:hidden'" :aria-label="copy.title">
      <div class="explorer-bar">
        <span class="truncate max-lg:hidden">{{ workspace.name }}</span>
        <span aria-hidden="true" class="text-dimmed max-lg:hidden">/</span>
        <h1 tabindex="-1" class="font-semibold">{{ copy.title }}</h1>
        <UiButton v-if="!draft" class="ml-auto" variant="ghost" size="sm" icon="i-lucide-plus" :aria-label="copy.add" @click="create" />
      </div>
      <ul class="min-h-0 flex-1 overflow-y-auto lg:px-2 lg:py-2.5">
        <li v-if="draft">
          <span class="flex items-center gap-2 rounded-lg bg-elevated px-3 py-2.5 text-sm">
            <UiIcon :name="copy.icon" class="text-muted" />
            <span class="truncate font-medium">{{ draft.name }}</span>
            <span class="ml-auto text-[11px] text-dimmed">Draft</span>
          </span>
        </li>
        <li v-for="item in items" :key="item.id">
          <button
            type="button"
            class="everyplace-nav min-h-12"
            :aria-current="!draft && item.id === selectedId ? 'page' : undefined"
            @click="select(item.id)"
          >
            <UiIcon :name="copy.icon" class="shrink-0 text-muted" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium" :class="kind === 'script' && 'font-mono text-[13px]'">{{ item.name }}</span>
              <span class="block text-[11px] text-dimmed">v{{ item.version }} · {{ updated(item) }}</span>
            </span>
          </button>
        </li>
      </ul>
      <div v-if="!draft" class="p-2">
        <CopyPrompt :action="kind" :workspace="workspace" />
      </div>
    </aside>

    <div v-if="selected" class="explorer-panel flex min-w-0 flex-col gap-3" :class="showList && 'max-lg:hidden'">
      <UiButton
        class="self-start rounded-full lg:hidden"
        variant="ghost"
        size="sm"
        icon="i-lucide-arrow-left"
        :label="`All ${copy.title.toLowerCase()}`"
        @click="draft = null; showList = true"
      />
      <ItemEditor
        :key="selected.id || 'draft'"
        :item="selected"
        :workspace="workspace"
        @saved="saved"
        @deleted="deleted"
        @refresh="emit('refresh')"
        @close="draft = null"
      />
    </div>
  </div>
</template>
