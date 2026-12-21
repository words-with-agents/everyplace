<script setup lang="ts">
import { pluginSetup, publicCatalog, type CatalogUpdate } from "@everyplace/ai-plugins"
import { chats } from "~~/shared/chat"
import { logoStyle, type CatalogApp } from "~/utils/connection-catalog"

useHead({ title: "Plugin catalog · Everyplace" })
const { data: snapshot } = useFetch<CatalogApp[]>("/executor-catalog.json", { server: false, deep: false })
const { data: update } = useFetch<CatalogUpdate>("/plugin-catalog.json", { server: false, deep: false })
const catalog = computed(() => publicCatalog(snapshot.value ?? [], update.value))
const logos = computed(() => {
  const ids = new Set(catalog.value.map(plugin => plugin.id))
  const styles = new Map<string, ReturnType<typeof logoStyle>>()
  for (const app of snapshot.value ?? []) {
    if (app.icon !== undefined && ids.has(app.id)) styles.set(app.id, logoStyle(app.icon))
  }
  return styles
})
const query = ref("")
const savedOnly = ref(false)
// One public ID per bookmark, until removed in this browser.
const bookmarks = useLocalStorage<string[]>("everyplace:plugins:v1", [], { initOnMounted: true })
const saved = computed(() => catalog.value.filter(plugin => bookmarks.value.includes(plugin.id)))
const matching = computed(() => {
  const term = query.value.trim().toLowerCase()
  return (savedOnly.value ? saved.value : catalog.value).filter(plugin =>
    (plugin.name + " " + plugin.description).toLowerCase().includes(term))
})
const trustLabels = { high: "High confidence", medium: "Medium confidence", basic: "Basic confidence" }
const checkLabels = {
  "Account URL required": "Requires your account’s server URL",
  "HTTP response": "Server responded",
  "OAuth discovery": "OAuth metadata verified",
  "tools/list": "Tools listed",
  "tools/call resolve-library-id": "Read-only test passed",
  "tools/call search_docs_chunks": "Read-only test passed",
}
const setupIds = ref<string[]>()
const setup = computed(() => setupIds.value && pluginSetup(setupIds.value, catalog.value))
const check = computed(() => setup.value?.single?.mcpCheck)

function toggle(id: string) {
  const ids = bookmarks.value
  bookmarks.value = ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id]
}
</script>

<template>
  <div class="mx-auto max-w-5xl px-5 pb-24">
    <EveryplacePublicHeader />
    <main class="mx-auto max-w-2xl">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h1 class="text-2xl font-semibold tracking-tight">Plugin catalog</h1>
        <UiButton v-if="saved.length" label="Set up saved" @click="setupIds = [...bookmarks]" />
      </div>
      <div class="my-5 flex items-center gap-2">
        <UiInput v-model="query" type="search" class="min-w-0 flex-1" placeholder="Search plugins" aria-label="Search plugins" />
        <UiButton :variant="savedOnly ? 'subtle' : 'ghost'" icon="i-lucide-bookmark" :label="'Saved · ' + saved.length" :aria-pressed="savedOnly" @click="savedOnly = !savedOnly" />
      </div>
      <ul class="divide-y divide-default">
        <li v-for="plugin in matching" :key="plugin.id" class="flex items-center gap-2">
          <button type="button" class="group flex min-w-0 flex-1 items-center gap-3 py-3 text-left" @click="setupIds = [plugin.id]">
            <span class="grid size-10 shrink-0 place-items-center rounded-lg bg-elevated" aria-hidden="true">
              <span v-if="logos.get(plugin.id)" class="app-logo" :style="logos.get(plugin.id)" />
              <UiIcon v-else name="i-mingcute-plugin-2-line" class="size-5" />
            </span>
            <span class="min-w-0 flex-1">
              <span class="block text-sm font-medium group-hover:text-action">{{ plugin.name }}</span>
              <span class="block text-sm text-muted">{{ plugin.description }}</span>
            </span>
            <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-muted" />
          </button>
          <button type="button" class="grid size-11 shrink-0 place-items-center rounded-lg text-muted hover:bg-muted aria-pressed:text-action"
            :aria-label="'Save ' + plugin.name" :aria-pressed="bookmarks.includes(plugin.id)" @click="toggle(plugin.id)">
            <UiIcon :name="bookmarks.includes(plugin.id) ? 'i-mingcute-bookmark-fill' : 'i-lucide-bookmark'" class="size-5" />
          </button>
        </li>
      </ul>
      <p v-if="!matching.length" class="py-6 text-center text-sm text-muted" role="status">
        {{ savedOnly && !saved.length ? 'No plugins saved in this browser.' : 'No matching plugins.' }}
      </p>
    </main>
    <UiModal v-if="setup" :open="true" :title="setup.single?.name ?? 'Saved plugins'" description="Setup prompt" hide-description @update:open="setupIds = undefined">
      <template #body>
        <p class="select-text rounded-lg bg-muted p-3 text-sm leading-relaxed">{{ setup.prompt }}</p>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <a v-for="(href, name) in setup.links" :key="name" :href="href" target="_blank" rel="noreferrer"
            class="inline-flex min-h-11 items-center gap-2 rounded-full border border-default px-3 text-sm font-medium no-underline! hover:bg-muted">
            <UiIcon :name="chats[name].icon" />{{ name }}<UiIcon name="i-lucide-arrow-up-right" />
          </a>
          <UiCopyButton variant="ghost" label="Copy prompt" :value="setup.prompt" />
        </div>
        <div v-if="setup.trust" class="mt-2 flex flex-wrap items-center gap-x-4">
          <span class="text-sm text-muted">{{ trustLabels[setup.trust] }}</span>
          <a v-for="(href, name) in setup.sources" :key="name" :href="href" target="_blank" rel="noreferrer" class="inline-flex min-h-11 items-center text-sm underline">{{ name }} ↗</a>
        </div>
        <p v-if="check" class="mt-2 text-sm text-muted">
          {{ check.source === 'Claude' ? 'Claude MCP' : check.source ?? 'MCP' }} · {{ check.step ? checkLabels[check.step] : 'Could not verify access' }}
        </p>
        <p v-if="setup.single?.mcp" class="mt-2 text-sm text-muted">MCP <code class="select-all break-all text-xs">{{ setup.single.mcp }}</code></p>
      </template>
    </UiModal>
  </div>
</template>
