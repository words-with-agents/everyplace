<script lang="ts">
const collator = new Intl.Collator()
</script>

<script setup lang="ts">
import { defineAsyncComponent } from "vue"
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
// Scripts and instructions: a list and the same editor skills use. A new one is a draft until it's published.
import { formatTimeAgo } from "@vueuse/core"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import type ItemEditorType from "./ItemEditor.vue"
import AgentFiles from "./AgentFiles.vue"

const ItemEditor = defineAsyncComponent(() => import("./ItemEditor.vue"))

const props = defineProps<{ kind: "script" | "instruction"; workspace: WorkspaceDetail; itemId?: string; hydrateItem?: (itemId: string) => Promise<Item | null> }>()
const emit = defineEmits<{ refresh: []; hydrated: [itemId: string, version: number, files: Record<string, string> | undefined, body: string] }>()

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
        lead: "Share conventions and working agreements with your agents. Everyplace adds them to each agent's global instructions on your computers, and to AGENTS.md in a project you choose.",
        add: "New instructions",
        icon: "i-mingcute-document-line",
        starter: "# How we work\n\n- \n",
        name: "AGENTS.md",
      },
)

const hydratedBodies = shallowRef(new Map<string, string>())
const loadingItemKey = ref<string | null>(null)
const loadItemError = ref<string | null>(null)
const inFlightItems = new Map<string, Promise<void>>()
const itemCacheKey = (item: Pick<Item, "id" | "version">) => `${item.id}:${item.version}`

watch(() => props.workspace.items, current => {
  if (!hydratedBodies.value.size) return
  const keys = new Set(current.map(itemCacheKey))
  hydratedBodies.value = new Map([...hydratedBodies.value].filter(([key]) => keys.has(key)))
})

const items = computed(() =>
  props.workspace.items
    .filter((item) => item.kind === props.kind)
    .map(item => {
      const cached = hydratedBodies.value.get(itemCacheKey(item))
      if (!item.bodyDeferred || cached === undefined) return item
      return { ...item, body: cached, bodyDeferred: false }
    })
    .sort((a, b) => collator.compare(a.name, b.name)),
)
const draft = ref<Item | null>(null)
// Instructions also list each computer, to read the agent files it reported.
const computers = computed(() => props.kind === "instruction" ? props.workspace.machines : [])
const reported = computed(() => computers.value.some((machine) => machine.agentFiles))
const intro = computed(() => !items.value.length && !draft.value && !reported.value ? { icon: copy.value.icon, text: copy.value.lead } : undefined)
const showList = ref(false)
const selectedId = ref<string | null>(props.itemId ?? items.value[0]?.id ?? null)
const scope = useComputerScope()
const machineId = ref<string | null>(props.itemId ? null : scope.value || (selectedId.value ? null : computers.value.find(m => m.agentFiles)?.id ?? null))
let restoringScope = false
watch(scope, async (id, previous) => {
  if (restoringScope || props.kind !== "instruction" || id === (machineId.value ?? "")) return
  const ready = await finishEditing()
  if (scope.value !== id) return
  if (!ready) {
    restoringScope = true
    scope.value = previous
    restoringScope = false
    return
  }
  draft.value = null
  machineId.value = id || null
}, { flush: "sync" })
const machine = computed(() => draft.value ? null : computers.value.find((m) => m.id === machineId.value) ?? null)
const selected = computed(() => draft.value ?? (machine.value ? null : items.value.find((item) => item.id === selectedId.value)) ?? null)
const updated = (item: Item) => formatTimeAgo(new Date(item.updatedAt))

async function ensureBody(item: Item | null) {
  if (import.meta.server) return
  if (!item || !item.id || !item.bodyDeferred) {
    loadItemError.value = null
    return
  }
  const key = itemCacheKey(item)
  if (hydratedBodies.value.has(key)) {
    loadItemError.value = null
    return
  }
  loadItemError.value = null
  loadingItemKey.value = key
  let pending = inFlightItems.get(key)
  if (!pending) {
    const workspaceId = props.workspace.id
    const loader = props.hydrateItem
      ? props.hydrateItem(item.id)
      : $fetch<Item>(`/api/workspaces/${workspaceId}/items/${item.id}`)
    pending = loader
      .then(fetched => {
        if (!fetched || workspaceId !== props.workspace.id || !props.workspace.items.some(entry => itemCacheKey(entry) === key)) return
        if (fetched.version !== item.version) {
          emit("refresh")
          return
        }
        if (fetched.bodyDeferred) {
          throw new Error("Incomplete item body")
        }
        const next = new Map(hydratedBodies.value)
        next.set(itemCacheKey(fetched), fetched.body)
        hydratedBodies.value = next
        emit("hydrated", fetched.id, fetched.version, fetched.files, fetched.body)
      })
      .catch((error: unknown) => {
        if (selected.value && itemCacheKey(selected.value) === key) {
          loadItemError.value = `Couldn't load ${props.kind === "script" ? "script" : "instructions"}. ${problemText(error)}`
        }
      })
      .finally(() => {
        inFlightItems.delete(key)
        if (loadingItemKey.value === key) loadingItemKey.value = null
      })
    inFlightItems.set(key, pending)
  }
  await pending
}

watch(
  () => selected.value && selected.value.id ? `${selected.value.id}:${selected.value.version}:${Boolean(selected.value.bodyDeferred)}` : "",
  () => { void ensureBody(selected.value) },
  { immediate: true },
)

const itemPending = computed(() => Boolean(
  selected.value
  && selected.value.id
  && selected.value.bodyDeferred
  && !loadItemError.value
  && (loadingItemKey.value === itemCacheKey(selected.value) || import.meta.server || inFlightItems.has(itemCacheKey(selected.value))),
))

function retryItem() {
  void ensureBody(selected.value)
}

const editor = useTemplateRef<InstanceType<typeof ItemEditorType>>("editor")
const finishEditing = () => editor.value?.finishEditing() ?? Promise.resolve(true)
defineExpose({ create, finishEditing })

async function create() {
  showList.value = false
  if (!await finishEditing()) return
  machineId.value = null
  draft.value = { id: "", kind: props.kind, name: copy.value.name, body: copy.value.starter, source: "", version: 0, updatedAt: Date.now() }
}
async function select(id: string) {
  showList.value = false
  if (!await finishEditing()) return
  draft.value = null
  machineId.value = null
  selectedId.value = id
}
async function selectMachine(id: string) {
  showList.value = false
  if (!await finishEditing()) return
  draft.value = null
  scope.value = machineId.value = id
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
  <div v-if="intro" class="mx-auto w-full max-w-4xl lg:px-10 lg:py-12">
    <PageHeader :title="copy.title" :intro="intro">
      <UiButton icon="i-lucide-plus" :label="copy.add" @click="create" />
      <CopyPrompt :action="kind" :workspace="workspace" />
    </PageHeader>
  </div>
  <div v-else class="explorer">
    <aside class="explorer-list" :class="(selected || machine) && !showList && 'max-lg:hidden'" :aria-label="copy.title">
      <div class="explorer-bar">
        <NuxtLink :to="'/plugins?workspace=' + encodeURIComponent(workspace.id)" class="truncate text-muted hover:underline">Library</NuxtLink>
        <span aria-hidden="true" class="text-dimmed max-lg:hidden">/</span>
        <h1 tabindex="-1" class="font-semibold">{{ copy.title }}</h1>
        <UiButton v-if="!draft" class="ml-auto" variant="ghost" size="sm" icon="i-lucide-plus" :aria-label="copy.add" @click="create" />
      </div>
      <ul class="min-h-0 flex-1 overflow-y-auto lg:px-2 lg:py-2.5">
        <li v-if="draft">
          <button type="button" class="flex w-full items-center gap-2 rounded-lg bg-elevated px-3 py-2.5 text-sm" @click="showList = false">
            <UiIcon :name="copy.icon" class="text-muted" />
            <span class="truncate font-medium">{{ draft.name }}</span>
            <span class="ml-auto text-xs text-dimmed">Draft</span>
          </button>
        </li>
        <li v-for="item in items" :key="item.id">
          <button
            type="button"
            class="everyplace-nav min-h-12"
            :aria-current="!draft && !machine && item.id === selectedId ? 'page' : undefined"
            @click="select(item.id)"
          >
            <UiIcon :name="copy.icon" class="shrink-0 text-muted" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium" :class="kind === 'script' && 'font-mono text-sm'">{{ item.name }}</span>
              <span class="block text-xs text-dimmed">v{{ item.version }} · {{ updated(item) }}</span>
            </span>
          </button>
        </li>
        <template v-if="computers.length">
          <li class="px-3 pt-4 pb-1 text-xs font-medium text-dimmed">On your computers</li>
          <li v-for="computer in computers" :key="computer.id">
            <button
              type="button"
              class="everyplace-nav min-h-12"
              :aria-current="computer.id === machine?.id ? 'page' : undefined"
              @click="selectMachine(computer.id)"
            >
              <UiIcon name="i-mingcute-computer-line" class="shrink-0 text-muted" />
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium">{{ computer.name }}</span>
                <span class="block text-xs text-dimmed">{{ computer.agentFiles ? `${computer.agentFiles.length} agent${computer.agentFiles.length === 1 ? "" : "s"}` : "Not reported yet" }}</span>
              </span>
            </button>
          </li>
        </template>
      </ul>
      <div v-if="!draft" class="p-2">
        <CopyPrompt :action="kind" :workspace="workspace" />
      </div>
    </aside>

    <div v-if="machine" class="explorer-panel flex min-w-0 flex-col gap-3" :class="showList && 'max-lg:hidden'">
      <UiButton
        class="self-start rounded-full lg:hidden"
        variant="ghost"
        size="sm"
        icon="i-lucide-arrow-left"
        :label="`All ${copy.title.toLowerCase()}`"
        @click="showList = true"
      />
      <AgentFiles :machine="machine" :workspace="workspace" @refresh="emit('refresh')" />
    </div>
    <div v-else-if="selected" class="explorer-panel flex min-w-0 flex-col gap-3" :class="showList && 'max-lg:hidden'">
      <UiButton
        class="self-start rounded-full lg:hidden"
        variant="ghost"
        size="sm"
        icon="i-lucide-arrow-left"
        :label="`All ${copy.title.toLowerCase()}`"
        @click="showList = true"
      />
      <ItemEditor
        ref="editor"
        :key="selected.id || 'draft'"
        :item="selected"
        :workspace="workspace"
        :loading="itemPending"
        :error="loadItemError"
        @saved="saved"
        @deleted="deleted"
        @refresh="emit('refresh')"
        @retry="retryItem()"
        @close="draft = null"
      />
    </div>
  </div>
</template>
