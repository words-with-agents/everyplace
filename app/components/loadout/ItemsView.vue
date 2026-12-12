<script setup lang="ts">
// Scripts and instructions: a list and the same editor skills use. A new one is a draft until it's published.
import { formatTimeAgo } from "@vueuse/core"
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import ItemEditor from "./ItemEditor.vue"

const props = defineProps<{ kind: "script" | "instruction"; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()

const copy = computed(() =>
  props.kind === "script"
    ? {
        title: "Scripts",
        lead: "Shell scripts your agent can call. Each computer saves a copy. You choose when to run it.",
        add: "New script",
        icon: "i-lucide-square-terminal",
        empty: "No scripts yet",
        emptyText: "Save a command you run on every computer, like setting up a project or cleaning caches.",
        starter: "#!/usr/bin/env bash\nset -euo pipefail\n\n",
        name: "new-script.sh",
      }
    : {
        title: "Instructions",
        lead: "Shared guidance for your agents, such as an AGENTS.md file.",
        add: "New instructions",
        icon: "i-lucide-scroll-text",
        empty: "No instructions yet",
        emptyText: "Tell your agents which tests to run or how to write commit messages.",
        starter: "# How we work\n\n- \n",
        name: "AGENTS.md",
      },
)

const items = computed(() =>
  props.workspace.items.filter((item) => item.kind === props.kind).sort((a, b) => a.name.localeCompare(b.name)),
)
const draft = ref<Item | null>(null)
const selectedId = ref<string | null>(items.value[0]?.id ?? null)
const selected = computed(() => draft.value ?? items.value.find((item) => item.id === selectedId.value) ?? null)
const updated = (item: Item) => formatTimeAgo(new Date(item.updatedAt))

function create() {
  draft.value = { id: "", kind: props.kind, name: copy.value.name, body: copy.value.starter, source: "", version: 0, updatedAt: Date.now() }
}
function select(id: string) {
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
  <div class="flex flex-col gap-8">
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 class="text-3xl font-semibold tracking-tight">{{ copy.title }}</h1>
        <p class="mt-1.5 max-w-2xl text-sm text-muted">{{ copy.lead }}</p>
      </div>
      <UButton v-if="items.length && !draft" class="rounded-full" color="neutral" icon="i-lucide-plus" :label="copy.add" @click="create" />
    </div>

    <div v-if="!items.length && !draft" class="loadout-empty">
      <UIcon :name="copy.icon" class="size-6 text-muted" />
      <p class="font-medium">{{ copy.empty }}</p>
      <p class="max-w-md text-sm text-muted">{{ copy.emptyText }}</p>
      <UButton class="rounded-full" color="neutral" icon="i-lucide-plus" :label="copy.add" @click="create" />
    </div>

    <div v-else class="grid items-start gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <ul class="loadout-card p-1.5" :class="selected && 'max-lg:hidden'" :aria-label="copy.title">
        <li v-if="draft">
          <span class="flex items-center gap-2 rounded-lg bg-elevated px-3 py-2.5 text-sm">
            <UIcon :name="copy.icon" class="size-4 text-muted" />
            <span class="truncate font-medium">{{ draft.name }}</span>
            <span class="ml-auto text-[11px] text-dimmed">Draft</span>
          </span>
        </li>
        <li v-for="item in items" :key="item.id">
          <button
            type="button"
            class="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm outline-none hover:bg-elevated/60 focus-visible:ring-2 focus-visible:ring-inverted/40"
            :class="!draft && item.id === selectedId && 'bg-elevated'"
            :aria-current="!draft && item.id === selectedId ? 'true' : undefined"
            @click="select(item.id)"
          >
            <UIcon :name="copy.icon" class="size-4 shrink-0 text-muted" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium" :class="kind === 'script' && 'font-mono text-[13px]'">{{ item.name }}</span>
              <span class="block text-[11px] text-dimmed">v{{ item.version }} · {{ updated(item) }}</span>
            </span>
          </button>
        </li>
      </ul>

      <div v-if="selected" class="flex min-w-0 flex-col gap-3">
        <UButton
          class="self-start rounded-full lg:hidden"
          color="neutral"
          variant="ghost"
          size="sm"
          icon="i-lucide-arrow-left"
          :label="`All ${copy.title.toLowerCase()}`"
          @click="draft = null; selectedId = null"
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
  </div>
</template>
