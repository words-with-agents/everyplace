<script lang="ts">
export type Kind = "skill" | "connection" | "script" | "instruction"
export interface Item {
  id: string
  kind: Kind
  name: string
  body: string
  source: string
  version: number
  updatedAt: number
}
export interface TailscalePeer {
  id: string
  name: string
  online: boolean
}
export interface Machine {
  id: string
  name: string
  lastSeen: number
  revision: number
  conflict: boolean
  diskFree: number | null
  memoryFree: number | null
  jobs: string[]
  tailscale: { checkedAt: number | null; peers: TailscalePeer[] | null } | null
}
export interface WorkspaceDetail {
  id: string
  name: string
  revision: number
  agentAccess: "off" | "read" | "publish"
  items: Item[]
  machines: Machine[]
}
export type View = "home" | "skills" | "add-skill" | "connections" | "scripts" | "instructions" | "computers" | "doctor" | "feedback"
</script>

<script setup lang="ts">
// The signed-in app: Drop's neutral sidebar, one workspace's library on the right. Switching workspace swaps every
// view, since each workspace owns its own skills, connections, scripts, instructions and computers.
import { useDocumentVisibility, useIntervalFn, useMediaQuery } from "@vueuse/core"
import "./loadout/workspace.css"
import HomeView from "./loadout/HomeView.vue"
import SkillsView from "./loadout/SkillsView.vue"
import ItemsView from "./loadout/ItemsView.vue"
import ConnectionsView from "./loadout/ConnectionsView.vue"
import ComputersView from "./loadout/ComputersView.vue"
import DoctorView from "./loadout/DoctorView.vue"
import FeedbackView from "./loadout/FeedbackView.vue"

const props = defineProps<{ user: { id: string; name: string; email: string; image?: string | null } }>()
const emit = defineEmits<{ account: []; logout: [] }>()

const requestFetch = useRequestFetch()
const toast = useToast()
const route = useRoute()
const router = useRouter()

const { data: list, refresh: refreshList } = await useAsyncData(`loadout-workspaces-${props.user.id}`, () =>
  requestFetch<{ workspaces: { id: string; name: string }[] }>("/api/workspaces"),
)
const workspaces = computed(() => list.value?.workspaces ?? [])
const savedId = useCookie<string | null>("loadout-workspace", { sameSite: "lax", maxAge: 60 * 60 * 24 * 365 })
const workspaceId = computed(
  () => workspaces.value.find((w) => w.id === savedId.value)?.id ?? workspaces.value[0]?.id ?? null,
)
const current = computed(() => workspaces.value.find((w) => w.id === workspaceId.value))

const {
  data: detail,
  refresh,
  error,
} = await useAsyncData(
  `loadout-workspace-${props.user.id}`,
  () => (workspaceId.value ? requestFetch<WorkspaceDetail>(`/api/workspaces/${workspaceId.value}`) : Promise.resolve(null)),
  { watch: [workspaceId] },
)

const workspace = computed(() => detail.value?.id === workspaceId.value ? detail.value : null)

const VIEWS: View[] = ["home", "skills", "add-skill", "connections", "scripts", "instructions", "computers", "doctor", "feedback"]
const view = computed<View>(() => {
  const value = String(route.query.view ?? "")
  return VIEWS.includes(value as View) ? (value as View) : "home"
})
const main = ref<HTMLElement>()
watch(view, () => main.value?.scrollTo(0, 0))

const desktop = useMediaQuery("(min-width: 1024px)", { ssrWidth: 1280 })
const sidebarOpen = ref(false)
const sidebar = ref<HTMLElement>()
const openMenu = ref<{ $el: HTMLElement }>()
watch(desktop, () => { sidebarOpen.value = false })
watch(sidebarOpen, async (open) => {
  await nextTick()
  if (open) sidebar.value?.querySelector("button")?.focus()
  else if (!desktop.value) openMenu.value?.$el.focus()
})
function go(next: View) {
  const target = { path: route.path, query: { ...route.query, view: next === "home" ? undefined : next } }
  if (next === "add-skill") void router.push(target)
  else void router.replace(target)
  sidebarOpen.value = false
}

const count = (kind: Kind) => workspace.value?.items.filter((item) => item.kind === kind).length ?? 0
const library = computed(() => [
  { view: "skills" as const, label: "Skills", icon: "i-lucide-book-open", count: count("skill") },
  { view: "connections" as const, label: "Connections", icon: "i-lucide-plug", count: count("connection") },
  { view: "scripts" as const, label: "Scripts", icon: "i-lucide-square-terminal", count: count("script") },
  { view: "instructions" as const, label: "Instructions", icon: "i-lucide-scroll-text", count: count("instruction") },
])
const machineCount = computed(() => workspace.value?.machines.length ?? 0)
const titles: Record<View, string> = {
  home: "Home",
  skills: "Skills",
  "add-skill": "Add skill",
  connections: "Connections",
  scripts: "Scripts",
  instructions: "Instructions",
  computers: "Computers",
  doctor: "Doctor",
  feedback: "Feedback",
}

// Machines report in on their own, so the page asks again while it is visible.
const visible = useDocumentVisibility()
useIntervalFn(() => visible.value === "visible" && workspaceId.value && refresh(), 20_000)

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
    savedId.value = created.id
    newOpen.value = false
    newName.value = ""
    go("home")
  } catch {
    toast.add({ title: "Couldn't create the workspace", description: "Try again in a moment.", color: "error" })
  } finally {
    creating.value = false
  }
}

const switcherItems = computed(() => [
  workspaces.value.map((w) => ({
    label: w.name,
    icon: w.name === "Personal" ? "i-lucide-house" : "i-lucide-briefcase",
    checked: w.id === workspaceId.value,
    type: "checkbox" as const,
    onSelect: (): void => {
      savedId.value = w.id
      go("home")
    },
  })),
  [{ label: "New workspace", icon: "i-lucide-plus", onSelect: (): void => { newOpen.value = true } }],
])
const userItems = computed(() => [
  [{ label: props.user.email, type: "label" as const }],
  [
    { label: "Account", icon: "i-lucide-user-round", onSelect: () => emit("account") },
    { label: "Sign out", icon: "i-lucide-log-out", onSelect: () => emit("logout") },
  ],
])
</script>

<template>
  <div class="loadout flex h-dvh overflow-hidden bg-default text-default">
    <!-- Sidebar: a drawer below lg, a fixed column above it. -->
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-30 bg-black/30 lg:hidden"
      aria-hidden="true"
      @click="sidebarOpen = false"
    />
    <aside
      class="loadout-sidebar fixed inset-y-0 left-0 z-40 flex w-64 shrink-0 flex-col border-r border-default bg-muted transition-transform duration-200 lg:static lg:translate-x-0"
      :class="sidebarOpen ? 'translate-x-0' : '-translate-x-full'"
      ref="sidebar"
      :inert="!desktop && !sidebarOpen"
      aria-label="Sidebar"
      @keydown.esc="sidebarOpen = false"
    >
      <div class="flex h-14 items-center gap-2.5 px-4">
        <span class="grid size-7 place-items-center rounded-full bg-inverted text-inverted">
          <UIcon name="i-lucide-layers" class="size-4" />
        </span>
        <div class="leading-tight">
          <p class="text-sm font-semibold tracking-tight">Loadout</p>
          <p class="text-[11px] text-muted">by Words With Agents</p>
        </div>
        <UButton
          class="ml-auto lg:hidden"
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="sm"
          square
          aria-label="Close sidebar"
          @click="sidebarOpen = false"
        />
      </div>

      <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pb-3" aria-label="Main">
        <button type="button" class="loadout-nav" :aria-current="view === 'home' ? 'page' : undefined" @click="go('home')">
          <UIcon name="i-lucide-house" class="size-4" /> <span>Home</span>
        </button>
        <button
          type="button"
          class="loadout-nav"
          :aria-current="view === 'computers' ? 'page' : undefined"
          @click="go('computers')"
        >
          <UIcon name="i-lucide-monitor-smartphone" class="size-4" /> <span>Computers</span>
          <span v-if="machineCount" class="loadout-count">{{ machineCount }}</span>
        </button>

        <p class="loadout-section">Library</p>
        <button
          v-for="link in library"
          :key="link.view"
          type="button"
          class="loadout-nav"
          :aria-current="(view === 'add-skill' ? 'skills' : view) === link.view ? 'page' : undefined"
          @click="go(link.view)"
        >
          <UIcon :name="link.icon" class="size-4" /> <span>{{ link.label }}</span>
          <span v-if="link.count" class="loadout-count">{{ link.count }}</span>
        </button>

        <div class="mt-auto flex flex-col gap-0.5 pt-6">
          <a href="/docs" class="loadout-nav">
            <UIcon name="i-lucide-book-open-text" class="size-4" /> <span>Documentation</span>
          </a>
          <button
            type="button"
            class="loadout-nav"
            :aria-current="view === 'doctor' ? 'page' : undefined"
            @click="go('doctor')"
          >
            <UIcon name="i-lucide-stethoscope" class="size-4" /> <span>Doctor</span>
          </button>
          <button
            type="button"
            class="loadout-nav"
            :aria-current="view === 'feedback' ? 'page' : undefined"
            @click="go('feedback')"
          >
            <UIcon name="i-lucide-message-square-text" class="size-4" /> <span>Feedback</span>
          </button>
        </div>
      </nav>

      <div class="flex shrink-0 flex-col gap-2 border-t border-default p-3">
        <UDropdownMenu :items="switcherItems" :content="{ align: 'start', side: 'top' }" :ui="{ content: 'w-58' }">
          <button
            type="button"
            class="flex h-11 w-full cursor-pointer items-center gap-2 rounded-full border border-default bg-default px-3 text-left text-sm font-medium shadow-xs outline-none hover:bg-elevated/50 focus-visible:ring-2 focus-visible:ring-inverted/40"
          >
            <UIcon :name="current?.name === 'Personal' ? 'i-lucide-house' : 'i-lucide-briefcase'" class="size-4 text-muted" />
            <span class="truncate">{{ current?.name ?? "No workspace" }}</span>
            <UIcon name="i-lucide-chevrons-up-down" class="ml-auto size-4 text-dimmed" />
          </button>
        </UDropdownMenu>
        <UDropdownMenu :items="userItems" :content="{ align: 'start', side: 'top' }" :ui="{ content: 'w-58' }">
          <button
            type="button"
            class="flex h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none hover:bg-accented/60 focus-visible:ring-2 focus-visible:ring-inverted/40"
          >
            <UAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium">{{ user.name }}</span>
              <span class="block truncate text-xs text-muted">{{ user.email }}</span>
            </span>
            <UIcon name="i-lucide-chevrons-up-down" class="size-4 text-dimmed" />
          </button>
        </UDropdownMenu>
      </div>
    </aside>

    <div :inert="sidebarOpen" class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-14 shrink-0 items-center gap-2 border-b border-default px-4 lg:px-8">
        <UButton
          class="-ml-2 lg:hidden"
          icon="i-lucide-panel-left"
          color="neutral"
          variant="ghost"
          square
          ref="openMenu"
          aria-label="Open sidebar"
          @click="sidebarOpen = true"
        />
        <nav class="flex min-w-0 items-center gap-1.5 text-sm" aria-label="Breadcrumb">
          <span class="truncate text-muted">{{ current?.name }}</span>
          <UIcon name="i-lucide-chevron-right" class="size-3.5 shrink-0 text-dimmed" />
          <span class="truncate font-medium">{{ titles[view] }}</span>
        </nav>
      </header>

      <main ref="main" class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto w-full max-w-6xl px-4 py-8 lg:px-8 lg:py-10">
          <div v-if="error" class="loadout-empty">
            <UIcon name="i-lucide-cloud-off" class="size-6 text-muted" />
            <p class="font-medium">This workspace didn't load</p>
            <p class="text-sm text-muted">Check your connection, then try again.</p>
            <UButton class="rounded-full" color="neutral" variant="outline" label="Try again" @click="refresh()" />
          </div>
          <p v-else-if="!workspace && workspaceId" role="status" class="text-sm text-muted">Loading workspace…</p>
          <div v-else-if="!workspace" class="loadout-empty">
            <UIcon name="i-lucide-layers" class="size-6 text-muted" />
            <p class="font-medium">Create a workspace to start</p>
            <p class="text-sm text-muted">A workspace keeps its own skills, connections and computers.</p>
            <UButton class="rounded-full" color="neutral" label="New workspace" icon="i-lucide-plus" @click="newOpen = true" />
          </div>
          <template v-else>
            <HomeView v-if="view === 'home'" :key="`h-${workspace.id}`" :workspace="workspace" @go="go" @refresh="refresh" />
            <SkillsView
              v-else-if="view === 'skills' || view === 'add-skill'"
              :key="`s-${workspace.id}`"
              :workspace="workspace"
              :adding="view === 'add-skill'"
              @go="go"
              @refresh="refresh"
            />
            <ConnectionsView
              v-else-if="view === 'connections'"
              :key="`c-${workspace.id}`"
              :workspace="workspace"
              @refresh="refresh"
            />
            <ItemsView
              v-else-if="view === 'scripts' || view === 'instructions'"
              :key="`${view}-${workspace.id}`"
              :kind="view === 'scripts' ? 'script' : 'instruction'"
              :workspace="workspace"
              @refresh="refresh"
            />
            <ComputersView v-else-if="view === 'computers'" :key="`m-${workspace.id}`" :workspace="workspace" @refresh="refresh" />
            <DoctorView v-else-if="view === 'doctor'" :key="`d-${workspace.id}`" :workspace="workspace" @go="go" />
            <FeedbackView v-else />
          </template>
        </div>
      </main>
    </div>

    <UModal v-model:open="newOpen" title="New workspace" description="It starts empty, with its own library and computers.">
      <template #body>
        <form id="loadout-new-workspace" class="flex flex-col gap-2" @submit.prevent="createWorkspace">
          <label for="loadout-workspace-name" class="text-sm font-medium">Name</label>
          <UInput id="loadout-workspace-name" v-model="newName" placeholder="Client project" autofocus maxlength="60" />
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton class="rounded-full" color="neutral" variant="ghost" label="Cancel" @click="newOpen = false" />
          <UButton
            class="rounded-full"
            color="neutral"
            type="submit"
            form="loadout-new-workspace"
            label="Create workspace"
            :loading="creating"
            :disabled="!newName.trim()"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
