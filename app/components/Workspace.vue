<script lang="ts">
import type { Inventory } from "../../shared/connection-inventory"
import type { Item, Machine, WorkspaceUpdate } from "../../server/utils/everyplace"

export type Kind = Item["kind"]
export interface TailscalePeer {
  id: string
  name: string
  online: boolean
}
export type { Item, Machine }
export interface WorkspaceDetail extends WorkspaceUpdate {
  items: Item[]
  inventory?: Inventory
}
export type { View } from "../../shared/workspace-routes"
</script>

<script setup lang="ts">
// The signed-in app: Drop's neutral sidebar, one workspace's library on the right. Switching workspace swaps every
// view, since each workspace owns its own skills, connections, scripts, instructions and computers.
import { useDocumentVisibility, useIntervalFn, useMediaQuery } from "@vueuse/core"
import { viewPath, workspaceView, type View } from "../../shared/workspace-routes"
import { resolvePromptItemId } from "../utils/action-prompt"
import { hasNewRelease, latestRelease } from "../utils/releases"
import { navigateWorkspace, replaceWithCreatedSkill, workspaceDestination } from "../utils/workspace-navigation"
import WorkspaceSettings from "./everyplace/WorkspaceSettings.vue"
import { connectionCatalog, type CatalogApp } from "../utils/connection-catalog"
import { connectionRows, inventoryDisplay } from "../utils/connection-migration"
import "./everyplace/workspace.css"
import Changelog from "./everyplace/Changelog.vue"
import CopyPrompt from "./everyplace/CopyPrompt.vue"
import UpdateReady from "./everyplace/UpdateReady.vue"
import HomeView from "./everyplace/HomeView.vue"
import SkillsView from "./everyplace/SkillsView.vue"
import ItemsView from "./everyplace/ItemsView.vue"
import ConnectionsView from "./everyplace/ConnectionsView.vue"
import TeleproxyView from "./everyplace/TeleproxyView.vue"
import ComputersView from "./everyplace/ComputersView.vue"
import UsageView from "./everyplace/UsageView.vue"
import DoctorView from "./everyplace/DoctorView.vue"
import FeedbackView from "./everyplace/FeedbackView.vue"

const props = defineProps<{ user: SessionUser }>()
const emit = defineEmits<{ account: []; logout: [] }>()
const skillsView = ref<InstanceType<typeof SkillsView>>()
const finishEditing = () => skillsView.value?.finishEditing() ?? Promise.resolve(true)
defineExpose({ finishEditing })

const requestFetch = useRequestFetch()
const toast = useToast()
const colorMode = useColorMode()
const route = useRoute()
const router = useRouter()

const seenVersion = useCookie("everyplace-seen-version", { maxAge: 365 * 24 * 60 * 60, sameSite: "lax" })
const unread = computed(() => hasNewRelease(seenVersion.value || "0.0.0", latestRelease.version))
const changelogOpen = computed({
  get: () => route.query.changelog === "1",
  set: (open: boolean) => {
    void router.replace({ path: route.path, query: { ...route.query, changelog: open ? "1" : undefined } })
  },
})
function markRead() {
  if (changelogOpen.value && unread.value) seenVersion.value = latestRelease.version
}
onMounted(markRead)
watch(changelogOpen, markRead)
const versionButton = ref<HTMLButtonElement>()

const { data: list, refresh: refreshList } = await useAsyncData(`everyplace-workspaces-${props.user.id}`, () =>
  requestFetch<{ workspaces: { id: string; name: string; logo: string | null }[] }>("/api/workspaces"),
)
const workspaces = computed(() => list.value?.workspaces ?? [])
const savedId = useCookie<string | null>("everyplace-workspace", { sameSite: "lax", maxAge: 60 * 60 * 24 * 365 })
const linkedId = computed(() => workspaces.value.find((w) => w.id === route.query.workspace)?.id)
watch(linkedId, (id) => { if (id) savedId.value = id }, { immediate: true })
const workspaceId = computed(
  () => linkedId.value ?? workspaces.value.find((w) => w.id === savedId.value)?.id ?? workspaces.value[0]?.id ?? null,
)
const current = computed(() => workspaces.value.find((w) => w.id === workspaceId.value))

const detailKey = `everyplace-workspace-${props.user.id}`
const { data: cached } = useNuxtData<WorkspaceDetail>(detailKey)
const {
  data: detail,
  refresh,
  error,
} = await useAsyncData(
  detailKey,
  async (_, { signal }) => {
    const id = workspaceId.value
    if (!id) return null
    const path = `/api/workspaces/${id}`
    const previous = cached.value
    if (previous?.id !== id) return requestFetch<WorkspaceDetail>(path, { signal })
    const update = await requestFetch<WorkspaceUpdate & { inventory: Inventory }>(path, { signal, query: { since: previous.revision } })
    return { ...update, items: update.items ?? previous.items }
  },
  { watch: [workspaceId] },
)

const workspace = computed(() => detail.value?.id === workspaceId.value ? detail.value : null)

const view = computed(() => workspaceView(route.path, props.user.teleproxy))
const itemId = computed(() => resolvePromptItemId(workspace.value, route.query.workspace, route.query.item, view.value))
const itemTargetKey = computed(() => route.query.item === undefined ? "" : JSON.stringify([route.query.workspace, route.query.item]))
const main = ref<HTMLElement>()
watch([view, workspaceId], () => main.value?.scrollTo(0, 0))

const computersView = ref<InstanceType<typeof ComputersView>>()
const computers = computed(() => view.value === "computers" && !!workspace.value && !error.value)
const desktop = useMediaQuery(() => computers.value ? "(min-width: 661px)" : "(min-width: 1024px)", { ssrWidth: 1280 })
const rail = computed(() => computers.value && desktop.value)
const sidebarOpen = ref(false)
const sidebar = ref<HTMLElement>()
const openMenu = ref<{ $el: HTMLElement }>()
watch(desktop, () => { sidebarOpen.value = false })
watch(sidebarOpen, async (open) => {
  await nextTick()
  if (open) sidebar.value?.querySelector("button")?.focus()
  else if (!desktop.value) openMenu.value?.$el.focus()
})
function href(next: View) {
  return router.resolve(workspaceDestination(route, next, workspaceId.value)).href
}

function go(next: View, targetWorkspace?: string) {
  sidebarOpen.value = false
  return navigateWorkspace(router, window, next, workspaceId.value, targetWorkspace)
}

function skillCreated(itemId: string) {
  if (view.value === "add-skill" && workspaceId.value)
    return replaceWithCreatedSkill(router, workspaceId.value, itemId)
}

async function followBreadcrumb(next: "home" | "skills") {
  const focusHeading = () => {
    if (route.path === viewPath(next)) main.value?.querySelector("h1")?.focus({ preventScroll: true })
  }
  if (await go(next) === "back") {
    watch(() => route.path, focusHeading, { once: true, flush: "post" })
  } else {
    await nextTick()
    focusHeading()
  }
}

const count = (kind: Kind) => workspace.value?.items.filter((item) => item.kind === kind).length ?? 0
const connections = computed(() => workspace.value?.items.filter(item => item.kind === "connection") ?? [])
const inventory = computed(() => inventoryDisplay(workspace.value?.inventory, connections.value))
const { data: catalog, status: catalogStatus, execute: loadCatalog } = useFetch<CatalogApp[]>("/executor-catalog.json", {
  server: false, deep: false, transform: connectionCatalog, immediate: false,
})
const needsCatalog = computed(() => inventory.value.length > 0 || (view.value === "connections" && connections.value.length > 0))
function loadCatalogIfNeeded() {
  if (needsCatalog.value && catalogStatus.value === "idle") void loadCatalog()
}
onMounted(loadCatalogIfNeeded)
watch(needsCatalog, loadCatalogIfNeeded)
const rows = computed(() => connectionRows(connections.value, inventory.value, catalog.value ?? []))
const library = computed(() => [
  { view: "skills" as const, label: "Skills", icon: "i-mingcute-book-6-line", count: count("skill") },
  { view: "connections" as const, label: "Connections", icon: "i-mingcute-plugin-2-line", count: rows.value.length },
  ...(props.user.teleproxy ? [{ view: "teleproxy" as const, label: "Teleproxy", icon: "i-lucide-server", count: 0 }] : []),
  { view: "scripts" as const, label: "Scripts", icon: "i-mingcute-terminal-box-line", count: count("script") },
  { view: "instructions" as const, label: "Instructions", icon: "i-mingcute-document-line", count: count("instruction") },
])
const machineCount = computed(() => workspace.value?.machines.length ?? 0)

// Machines report in on their own, so the page asks again while it is visible.
const visible = useDocumentVisibility()
const checking = computed(() => view.value === "doctor" && workspace.value?.machines.some(m =>
  m.doctor && !m.doctor.result && Date.now() - m.doctor.requestedAt < 90_000,
))
useIntervalFn(() => visible.value === "visible" && workspaceId.value && refresh(), () => checking.value ? 4000 : 20_000)

const newOpen = ref(false)
const newName = ref("")
const creating = ref(false)
async function createWorkspace() {
  const name = newName.value.trim()
  if (!name) return
  creating.value = true
  try {
    const created = await $fetch<{ id: string; name: string }>("/api/workspaces", { method: "POST", body: { name } })
    await refreshList()
    newOpen.value = false
    newName.value = ""
    go("home", created.id)
  } catch {
    toast.add({ title: "Couldn't create the workspace", description: "Try again in a moment.", color: "error" })
  } finally {
    creating.value = false
  }
}

const editingWorkspace = ref(false)
async function workspaceSaved() {
  editingWorkspace.value = false
  await Promise.all([refreshList(), refresh()])
}

const workspaceItems = computed(() => [
  [
    { label: "Workspaces", type: "label" as const },
    ...workspaces.value.map((w) => ({
      label: w.name,
      image: w.logo,
      icon: w.name === "Personal" ? "i-mingcute-home-3-line" : "i-mingcute-briefcase-line",
      checked: w.id === workspaceId.value,
      type: "checkbox" as const,
      onSelect: () => go("home", w.id),
    })),
    { label: "New workspace", icon: "i-mingcute-add-line", onSelect: () => { newOpen.value = true } },
  ],
])
const userItems = computed(() => [
  [
    { label: props.user.email, type: "label" as const },
    { label: "Settings", icon: "i-mingcute-settings-2-line", onSelect: () => emit("account") },
    { label: "Sign out", icon: "i-mingcute-exit-line", onSelect: () => emit("logout") },
  ],
])
</script>

<template>
  <div class="everyplace flex h-dvh overflow-hidden bg-default text-default" :class="{ 'everyplace-proxy': view === 'teleproxy' }">
    <!-- Sidebar: a drawer below lg, a fixed column above it. -->
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-30 bg-black/30 lg:hidden"
      aria-hidden="true"
      @click="sidebarOpen = false"
    />
    <aside
      id="everyplace-sidebar"
      class="everyplace-sidebar fixed inset-y-0 left-0 z-40 flex w-64 shrink-0 flex-col border-r border-default bg-muted transition-transform duration-200 lg:static lg:translate-x-0"
      :class="rail ? 'everyplace-rail' : sidebarOpen ? 'translate-x-0' : '-translate-x-full'"
      ref="sidebar"
      :inert="!desktop && !sidebarOpen"
      aria-label="Sidebar"
      @keydown.esc="sidebarOpen = false"
    >
      <button v-if="rail" type="button" class="grid h-[55px] shrink-0 place-items-center" aria-label="Everyplace home" @click="go('home')">
        <span aria-hidden="true" class="everyplace-mark size-6" />
      </button>
      <div v-else class="flex h-14 shrink-0 items-center gap-2 px-5 text-sm">
        <span aria-hidden="true" class="everyplace-mark size-5" />
        <span class="text-[17px] font-semibold tracking-[-0.05em]">Everyplace</span>
        <UiTooltip text="What's new">
          <button
            ref="versionButton"
            type="button"
            class="group rounded-md font-mono text-[11px] text-muted hover:text-highlighted"
            :aria-label="`What's new in Everyplace v${latestRelease.version}`"
            aria-haspopup="dialog"
            @click="changelogOpen = true"
          >
            <span class="rounded-md bg-elevated px-1.5 py-0.5 group-hover:bg-accented">v{{ latestRelease.version }}</span>
          </button>
        </UiTooltip>
        <UiButton
          class="-mr-3 ml-auto min-h-11 min-w-11 lg:hidden"
          icon="i-mingcute-close-line"
          variant="ghost"
          size="sm"
          aria-label="Close sidebar"
          @click="sidebarOpen = false"
        />
      </div>

      <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pb-3" aria-label="Main">
        <button v-if="rail" type="button" class="everyplace-nav" title="Find a computer" aria-label="Find a computer" @click="computersView?.search()">
          <UiIcon name="i-lucide-search" />
        </button>
        <a :href="href('home')" title="Home" class="everyplace-nav" :aria-current="view === 'home' ? 'page' : undefined" @click.exact.prevent="go('home')">
          <UiIcon name="i-mingcute-home-3-line" /> <span>Home</span>
        </a>
        <a
          :href="href('computers')" title="Computers"
          class="everyplace-nav"
          :aria-current="view === 'computers' ? 'page' : undefined"
          @click.exact.prevent="go('computers')"
        >
          <UiIcon name="i-mingcute-computer-line" /> <span>Computers</span>
          <span v-if="machineCount" class="everyplace-count">{{ machineCount }}</span>
        </a>

        <a :href="href('usage')" title="Workspace usage" class="everyplace-nav" :aria-current="view === 'usage' ? 'page' : undefined" @click.exact.prevent="go('usage')">
          <UiIcon name="i-mingcute-chart-line-line" /> <span>Usage</span>
        </a>

        <p class="everyplace-section">Library</p>
        <a
          v-for="link in library"
          :key="link.view"
          :href="href(link.view)" :title="link.label"
          class="everyplace-nav"
          :aria-current="(view === 'add-skill' ? 'skills' : view) === link.view ? 'page' : undefined"
          @click.exact.prevent="go(link.view)"
        >
          <UiIcon :name="link.icon" /> <span>{{ link.label }}</span>
          <span v-if="link.count" class="everyplace-count">{{ link.count }}</span>
        </a>

        <div class="mt-auto flex flex-col gap-0.5 pt-6">
          <div v-if="current" class="mb-2 flex items-center gap-1 border-b border-default pb-2" :class="{ 'flex-col': rail }">
            <UiDropdownMenu :items="workspaceItems" :content="{ align: 'start', side: 'top' }">
              <button type="button" class="everyplace-nav min-w-0 flex-1" :aria-label="`Switch workspace, ${current.name}`">
                <UiAvatar :src="current.logo ?? undefined" :alt="current.name" size="sm" class="rounded-lg" />
                <span class="font-medium text-default">{{ current.name }}</span>
                <UiIcon v-if="!rail" name="i-mingcute-selector-vertical-line" class="ml-auto shrink-0" />
              </button>
            </UiDropdownMenu>
            <UiButton variant="ghost" icon="i-lucide-pencil" aria-label="Edit workspace" @click="editingWorkspace = true" />
          </div>
          <a href="/docs" title="Documentation" class="everyplace-nav">
            <UiIcon name="i-lucide-book-open-text" class="size-4" /> <span>Documentation</span>
          </a>
          <a
            :href="href('doctor')" title="Doctor"
            class="everyplace-nav"
            :aria-current="view === 'doctor' ? 'page' : undefined"
            @click.exact.prevent="go('doctor')"
          >
            <UiIcon name="i-mingcute-stethoscope-line" /> <span>Doctor</span>
          </a>
          <a
            :href="href('feedback')" title="Feedback"
            class="everyplace-nav"
            :aria-current="view === 'feedback' ? 'page' : undefined"
            @click.exact.prevent="go('feedback')"
          >
            <UiIcon name="i-mingcute-comment-line" /> <span>Feedback</span>
          </a>
        </div>
      </nav>

      <div class="shrink-0 pb-3" :class="rail ? 'flex flex-col items-center' : 'px-3'">
        <button
          v-if="unread"
          type="button"
          class="everyplace-nav mb-1"
          aria-haspopup="dialog"
          :title="latestRelease.title"
          @click="versionButton?.focus(); changelogOpen = true"
        >
          <UiIcon name="i-mingcute-gift-line" />
          <span>What's new</span>
          <span class="ml-auto size-1.5 rounded-full bg-blue-500" aria-hidden="true" />
        </button>
        <UpdateReady />
        <div class="flex items-center gap-1" :class="rail && 'flex-col'">
          <UiDropdownMenu :items="userItems" :content="{ align: 'start', side: 'top' }">
            <button v-if="rail" type="button" class="everyplace-nav" title="Account and workspaces" aria-label="Account and workspaces">
              <UiIcon name="i-lucide-settings" />
            </button>
            <button
              v-else
              type="button"
              class="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm hover:bg-accented/60 active:bg-accented"
            >
              <UiAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" aria-hidden="true" />
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium">{{ user.name }}</span>
                <span class="block truncate text-xs text-muted">
                  {{ user.email }}
                </span>
              </span>
              <UiIcon name="i-mingcute-selector-vertical-line" class="text-dimmed" />
            </button>
          </UiDropdownMenu>
          <button
            type="button"
            class="grid size-9 shrink-0 place-items-center rounded-full text-muted hover:bg-elevated hover:text-default"
            @click="colorMode.preference = colorMode.value === 'dark' ? 'light' : 'dark'"
          >
            <span class="hidden items-center dark:flex">
              <UiIcon name="i-mingcute-sun-line" />
              <span class="sr-only">Switch to light mode</span>
            </span>
            <span class="flex items-center dark:hidden">
              <UiIcon name="i-mingcute-moon-line" />
              <span class="sr-only">Switch to dark mode</span>
            </span>
          </button>
        </div>
      </div>
    </aside>

    <main ref="main" :inert="sidebarOpen" class="min-w-0 flex-1 overflow-y-auto">
      <ComputersView
        v-if="computers && workspace" ref="computersView" :key="workspace.id" :workspace="workspace" :refresh="refresh"
        @home="followBreadcrumb('home')"
      >
        <UiButton
          ref="openMenu" class="-ml-3 min-h-11 min-w-11" icon="i-lucide-panel-left" variant="ghost"
          aria-label="Open sidebar" aria-controls="everyplace-sidebar" :aria-expanded="sidebarOpen" @click="sidebarOpen = true"
        />
      </ComputersView>
      <div v-else :class="view === 'teleproxy' ? 'flex h-full flex-col' : 'mx-auto flex min-h-full w-full max-w-6xl flex-col px-5 pt-2 pb-10 lg:px-10 lg:py-12'">
        <div class="mb-2 flex items-center gap-1.5" :class="{ 'lg:hidden': view === 'home' || view === 'teleproxy', 'px-5 pt-2': view === 'teleproxy' }">
          <UiButton
            ref="openMenu"
            class="-ml-3 min-h-11 min-w-11 lg:hidden"
            icon="i-mingcute-layout-leftbar-open-line"
            variant="ghost"
            aria-label="Open sidebar"
            aria-controls="everyplace-sidebar"
            :aria-expanded="sidebarOpen"
            @click="sidebarOpen = true"
          />
          <nav v-if="view !== 'home' && current" class="flex min-w-0 items-center gap-1.5 text-[13px] text-dimmed" aria-label="Breadcrumb">
            <button type="button" class="truncate hover:text-default" @click="followBreadcrumb('home')">{{ current.name }}</button>
            <template v-if="view === 'add-skill'">
              <UiIcon name="i-mingcute-right-line" />
              <button type="button" class="hover:text-default" @click="followBreadcrumb('skills')">Skills</button>
            </template>
          </nav>
        </div>

        <div v-if="error" class="everyplace-empty">
          <UiIcon name="i-mingcute-wifi-off-line" class="text-xl text-muted" />
          <p class="font-medium">This workspace didn't load</p>
          <p class="text-sm text-muted">Check your connection, then try again.</p>
          <UiButton class="rounded-full" variant="outline" label="Try again" @click="refresh()" />
        </div>
        <p v-else-if="!workspace && workspaceId" role="status" class="text-sm text-muted">Loading workspace…</p>
        <div v-else-if="!workspace" class="everyplace-empty">
          <UiIcon name="i-mingcute-layers-line" class="text-xl text-muted" />
          <p class="font-medium">Create a workspace to start</p>
          <p class="text-sm text-muted">A workspace keeps its own skills, connections and computers.</p>
          <UiButton class="rounded-full" label="New workspace" icon="i-mingcute-add-line" @click="newOpen = true" />
        </div>
        <template v-else>
          <HomeView v-if="view === 'home'" :key="`h-${workspace.id}`" :workspace="workspace" @go="go" @refresh="refresh" />
          <SkillsView
            v-else-if="view === 'skills' || view === 'add-skill'"
            :key="`s-${workspace.id}-${itemTargetKey}`"
            ref="skillsView"
            :workspace="workspace"
            :item-id="itemId"
            :adding="view === 'add-skill'"
            @go="go"
            @created="skillCreated"
            @refresh="refresh"
          />
          <ConnectionsView
            v-else-if="view === 'connections'"
            :key="`c-${workspace.id}-${itemTargetKey}`"
            :workspace="workspace"
            :inventory="inventory"
            :rows="rows"
            :catalog="catalog"
            :catalog-status="catalogStatus"
            :item-id="itemId"
            @load-catalog="loadCatalog()"
            @refresh="refresh"
          />
          <ItemsView
            v-else-if="view === 'scripts' || view === 'instructions'"
            :key="`${view}-${workspace.id}-${itemTargetKey}`"
            :kind="view === 'scripts' ? 'script' : 'instruction'"
            :workspace="workspace"
            :item-id="itemId"
            @refresh="refresh"
          />
          <TeleproxyView v-else-if="view === 'teleproxy'" :key="workspace.id" :workspace="workspace" :refresh="refresh" @computers="go('computers')" />
          <UsageView v-else-if="view === 'usage'" :key="workspace.id" :workspace="workspace" @refresh="refresh()" />
          <DoctorView v-else-if="view === 'doctor'" :key="`d-${workspace.id}`" :workspace="workspace" :refresh="refresh" @go="go" />
          <FeedbackView v-else :workspace="workspace" />
        </template>
      </div>
    </main>

    <WorkspaceSettings v-if="editingWorkspace && current" :key="current.id" :workspace="current" @close="editingWorkspace = false" @saved="workspaceSaved" />
    <Changelog v-model:open="changelogOpen" />
    <UiModal v-model:open="newOpen" title="New workspace" description="It starts empty, with its own library and computers.">
      <template #body>
        <form id="everyplace-new-workspace" class="flex flex-col gap-2" @submit.prevent="createWorkspace">
          <label for="everyplace-workspace-name" class="text-sm font-medium">Name</label>
          <UiInput id="everyplace-workspace-name" v-model="newName" placeholder="Client project" autofocus maxlength="60" />
        </form>
      </template>
      <template #footer>
        <div class="flex w-full flex-wrap items-center gap-2">
          <CopyPrompt action="create-workspace" />
          <div class="ml-auto flex gap-2">
            <UiButton class="rounded-full" variant="ghost" label="Cancel" @click="newOpen = false" />
            <UiButton
              class="rounded-full"
              type="submit"
              form="everyplace-new-workspace"
              label="Create workspace"
              :loading="creating"
              :disabled="!newName.trim()"
            />
          </div>
        </div>
      </template>
    </UiModal>
  </div>
</template>
