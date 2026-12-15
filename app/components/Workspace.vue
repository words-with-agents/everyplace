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
import type { OrganizationList } from "../../shared/organizations"
import { PrimitiveRail, PrimitiveRailGroup, PrimitiveRailItem } from "@vite-hub/ui/primitive-rail"
import "@vite-hub/ui/styles/primitive-rail.css"
import { createReusableTemplate, useDocumentVisibility, useEventListener, useIntervalFn, useMediaQuery } from "@vueuse/core"
import { workspaceView, type View } from "../../shared/workspace-routes"
import { resolvePromptItemId } from "../utils/action-prompt"
import { hasNewRelease, latestRelease } from "../utils/releases"
import { linkedTargetId, navigateWorkspace, openOrganizationRoute, openWorkspaceItem, replaceWithCreatedSkill, workspaceDestination } from "../utils/workspace-navigation"
import WorkspaceSettings from "./everyplace/WorkspaceSettings.vue"
import { connectionCatalog, type CatalogApp } from "../utils/connection-catalog"
import { connectionRows, inventoryDisplay } from "../utils/connection-migration"
import "./everyplace/workspace.css"
import Changelog from "./everyplace/Changelog.vue"
import CommandPalette, { type PaletteTarget } from "./everyplace/CommandPalette.vue"
import OrganizationDialog from "./everyplace/OrganizationDialog.vue"
import OrganizationView from "./everyplace/OrganizationView.vue"
import UpdateReady from "./everyplace/UpdateReady.vue"
import HomeView from "./everyplace/HomeView.vue"
import SkillsView from "./everyplace/SkillsView.vue"
import ItemsView from "./everyplace/ItemsView.vue"
import ConnectionsView from "./everyplace/ConnectionsView.vue"
import ModelsView from "./everyplace/ModelsView.vue"
import ComputerScope from "./everyplace/ComputerScope.vue"
import ComputersView from "./everyplace/ComputersView.vue"
import UsageView from "./everyplace/UsageView.vue"
import DoctorView from "./everyplace/DoctorView.vue"
import FeedbackView from "./everyplace/FeedbackView.vue"

const TeleproxyView = defineAsyncComponent(() => import("./everyplace/TeleproxyView.vue"))
const props = defineProps<{ user: SessionUser; providers: AuthProviders | null }>()
const emit = defineEmits<{ account: []; logout: [] }>()
const skillsView = ref<InstanceType<typeof SkillsView>>()
const itemsView = useTemplateRef("itemsView")
const finishEditing = () => skillsView.value?.finishEditing() ?? itemsView.value?.finishEditing() ?? Promise.resolve(true)
defineExpose({ finishEditing })

const requestFetch = useRequestFetch()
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
  requestFetch<Omit<OrganizationList, "cliTokens"> & { workspaces: { id: string; name: string; logo: string | null; personal: boolean }[] }>("/api/workspaces"),
)
const workspaces = computed(() => (list.value?.workspaces ?? []).map(w => ({
  ...w,
  image: w.logo ?? (w.personal ? props.user.image ?? undefined : undefined),
})))
const savedId = useCookie<string | null>("everyplace-workspace", { sameSite: "lax", maxAge: 60 * 60 * 24 * 365 })
const linkedId = computed(() => workspaces.value.find((w) => w.id === route.query.workspace)?.id)
watch(linkedId, (id) => { if (id) savedId.value = id }, { immediate: true })
const workspaceId = computed(
  () => linkedId.value ?? workspaces.value.find((w) => w.id === savedId.value)?.id ?? workspaces.value[0]?.id ?? null,
)
const current = computed(() => workspaces.value.find((w) => w.id === workspaceId.value))

const organizations = computed(() => list.value?.organizations ?? [])
const invitations = computed(() => list.value?.invitations ?? [])
const organization = computed(() => organizations.value.find(org => org.slug === route.query.org))
const title = computed(() => organization.value?.slug ?? current.value?.name ?? "")
const organizationLinks = computed(() => {
  const org = organization.value
  if (!org) return []
  return [
    { label: "Skills", icon: "i-mingcute-book-6-line" },
    { label: "Members", icon: "i-lucide-users" },
    ...(org.role === "member" ? [] : [{ label: "Agents", icon: "i-lucide-bot" }]),
  ].map(link => ({ ...link, onSelect: () => openOrganization(org.slug, link.label) }))
})
const section = computed(() => organizationLinks.value.find(link => link.label === route.query.tab)?.label ?? "Skills")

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
    if (!id || organization.value) return null
    const path = `/api/workspaces/${id}`
    const previous = cached.value
    if (previous?.id !== id) return requestFetch<WorkspaceDetail>(path, { signal })
    const update = await requestFetch<WorkspaceUpdate & { inventory: Inventory }>(path, { signal, query: { since: previous.revision } })
    return { ...update, items: update.items ?? previous.items }
  },
  { watch: [workspaceId, () => organization.value?.slug] },
)

const workspace = computed(() => !organization.value && detail.value?.id === workspaceId.value ? detail.value : null)

provideComputerScope(workspace)
const view = computed(() => organization.value ? "home" : workspaceView(route.path, props.user.views))
const itemId = computed(() => resolvePromptItemId(workspace.value, route.query.workspace, route.query.item, view.value))
const linkedMachineId = computed(() => linkedTargetId(workspace.value?.id, route.query.workspace, route.query.machineId))
const linkedAppId = computed(() => linkedTargetId(workspace.value?.id, route.query.workspace, route.query.appId))
const itemReplay = ref(0)
const itemTargetKey = computed(() => route.query.item === undefined ? "" : JSON.stringify([route.query.workspace, route.query.item, itemReplay.value]))
const main = ref<HTMLElement>()
watch([view, workspaceId, () => organization.value?.slug, section], () => main.value?.scrollTo(0, 0))

const computers = computed(() => view.value === "computers" && !!workspace.value && !error.value)
const desktop = useMediaQuery(() => computers.value ? "(min-width: 661px)" : "(min-width: 64rem)", { ssrWidth: 1280 })
const explorer = computed(() => ["skills", "connections", "scripts", "instructions"].includes(view.value))
const sidebarOpen = ref(false)
const sidebar = ref<HTMLElement>()
const openMenu = ref<{ $el: HTMLElement }>()
watch(desktop, () => { sidebarOpen.value = false })
watch(sidebarOpen, async (open) => {
  await nextTick()
  if (open) sidebar.value?.querySelector<HTMLButtonElement>("nav button")?.focus()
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

async function visit(next: View, action: () => void) {
  if (!await finishEditing()) return
  const id = workspaceId.value
  const run = () => {
    if (workspaceId.value === id && view.value === next) action()
  }
  if (await go(next) === "back") {
    watch(() => route.path, run, { once: true, flush: "post" })
  } else {
    await nextTick()
    run()
  }
}

function followBreadcrumb(next: "home" | "skills") {
  return visit(next, () => main.value?.querySelector("h1")?.focus({ preventScroll: true }))
}

const count = (kind: Kind) => workspace.value?.items.filter((item) => item.kind === kind).length ?? 0
const connections = computed(() => workspace.value?.items.filter(item => item.kind === "connection") ?? [])
const inventory = computed(() => inventoryDisplay(workspace.value?.inventory, connections.value))
const { data: catalog, status: catalogStatus, execute: loadCatalog } = useFetch<CatalogApp[]>("/executor-catalog.json", {
  server: false, deep: false, transform: connectionCatalog, immediate: false,
})
const needsCatalog = computed(() => inventory.value.length > 0 || (view.value === "connections" && (connections.value.length > 0 || !!linkedAppId.value)))
function loadCatalogIfNeeded() {
  if (needsCatalog.value && catalogStatus.value === "idle") void loadCatalog()
}
onMounted(loadCatalogIfNeeded)
watch(needsCatalog, loadCatalogIfNeeded)
const rows = computed(() => connectionRows(connections.value, inventory.value, catalog.value ?? []))
const permitted = (link: { view: View }) => props.user.views.includes(link.view)
const library = computed(() => [
  { view: "skills" as const, label: "Skills", icon: "i-mingcute-book-6-line", count: count("skill") },
  { view: "connections" as const, label: "Connections", icon: "i-mingcute-plugin-2-line", count: rows.value.length },
  { view: "models" as const, label: "Models", icon: "i-lucide-brain-circuit", count: workspace.value?.modelRules?.length ?? 0 },
  { view: "teleproxy" as const, label: "Teleproxy", icon: "i-lucide-server", count: 0 },
  { view: "scripts" as const, label: "Scripts", icon: "i-mingcute-terminal-box-line", count: count("script") },
  { view: "instructions" as const, label: "Instructions", icon: "i-mingcute-document-line", count: count("instruction") },
].filter(permitted))
const sections = computed(() => ([
  { view: "home", label: "Home", icon: "i-mingcute-home-3-line", count: 0 },
  { view: "computers", label: "Computers", icon: "i-mingcute-computer-line", count: workspace.value?.machines.length ?? 0 },
] as const).filter(permitted))
const privateGroups = computed(() => organization.value ? [] : [sections.value, library.value])
const activeSection = computed(() => view.value === "add-skill" ? "skills" : view.value)

const searchOpen = ref(false)
const desktopSearch = ref<{ $el: HTMLElement }>()
let searchOpener: HTMLElement | null = null
let searchFromSidebar = false
const mac = ref(true)
onMounted(() => { mac.value = /Mac|iPhone|iPad/.test(navigator.userAgent) })
useEventListener("keydown", (event: KeyboardEvent) => {
  if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
  if (event.isComposing || (!searchOpen.value && document.querySelector('[role="dialog"]'))) return
  event.preventDefault()
  if (searchOpen.value) searchOpen.value = false
  else openSearch()
})
function openSearch(event?: MouseEvent) {
  searchFromSidebar = sidebarOpen.value
  const trigger = event?.currentTarget ?? document.activeElement
  searchOpener = trigger instanceof HTMLElement ? trigger : null
  sidebarOpen.value = false
  searchOpen.value = true
}
function restoreSearchFocus() {
  if (document.activeElement && document.activeElement !== document.body) return
  const opener = searchFromSidebar ? openMenu.value?.$el : searchOpener
  if (opener?.isConnected && opener !== document.body && !opener.closest("[inert]")) {
    opener.focus({ preventScroll: true })
    if (document.activeElement === opener) return
  }
  const trigger = desktop.value ? desktopSearch.value : openMenu.value
  trigger?.$el.focus({ preventScroll: true })
}
watch([view, workspaceId, itemTargetKey], () => {
  const active = document.activeElement
  if (active === document.body || active === searchOpener || active === openMenu.value?.$el)
    main.value?.focus({ preventScroll: true })
}, { flush: "post" })
const searchPages = computed(() => [
  ...sections.value,
  ...library.value,
  { view: "usage" as const, label: "Usage", icon: "i-mingcute-chart-line-line" },
  { view: "doctor" as const, label: "Doctor", icon: "i-mingcute-stethoscope-line" },
  { view: "feedback" as const, label: "Feedback", icon: "i-mingcute-comment-line" },
].filter(permitted))
const computersView = useTemplateRef("computersView")
const connectionsView = useTemplateRef("connectionsView")
// This view loads asynchronously. Keep its requested tab until the component mounts.
const teleproxyActivity = ref(false)
watch([view, workspaceId], () => { teleproxyActivity.value = false })

function shortcut(view: View, label: string, icon: string, action?: () => void) {
  return { view, label, icon, onSelect: () => action ? visit(view, action) : go(view) }
}
const [ActivityTemplate, ActivityShortcuts] = createReusableTemplate()
const [LogoTemplate, WorkspaceLogo] = createReusableTemplate()
const activity = computed(() => organization.value ? [] : [
  shortcut("usage", "Usage", "i-mingcute-chart-line-line"),
  ...(workspace.value?.machines.length ? [shortcut("computers", "Sessions", "i-lucide-history", () => computersView.value?.showSessions())] : []),
  ...(count("skill") ? [shortcut("skills", "Skill activity", "i-lucide-chart-no-axes-column", () => skillsView.value?.showActivity())] : []),
  shortcut("teleproxy", "Teleproxy activity", "i-lucide-activity", () => { teleproxyActivity.value = true }),
].filter(permitted))

const connectionRequest = shallowRef<Exclude<PaletteTarget, { view: View }>>()
async function openTarget(target: PaletteTarget) {
  if (!await finishEditing()) return
  if (!("view" in target)) {
    connectionRequest.value = target
    if (view.value !== "connections") await go("connections")
    return
  }
  if (!target.item) return go(target.view)
  if (await openWorkspaceItem(router, target.view, workspaceId.value, target.item)) itemReplay.value++
}

// Machines report in on their own, so the page asks again while it is visible.
const visible = useDocumentVisibility()
const checking = computed(() => view.value === "doctor" && workspace.value?.machines.some(m =>
  m.doctor && !m.doctor.result && Date.now() - m.doctor.requestedAt < 90_000,
))
useIntervalFn(() => visible.value === "visible" && workspaceId.value && !organization.value && refresh(), () => checking.value ? 4000 : 20_000)

const dialog = shallowRef<"create" | "cli" | OrganizationList["invitations"][number]>()
const organizationAccessOpen = ref(false)
const verificationProviders = computed(() => [
  ...(props.providers?.github ? ["GitHub"] : []),
  ...(props.providers?.google ? ["Google"] : []),
].join(" or "))
function showOrganizationAccess() {
  sidebarOpen.value = false
  organizationAccessOpen.value = true
}
function showDialog(value: NonNullable<typeof dialog.value>) {
  if (!props.user.emailVerified) return showOrganizationAccess()
  sidebarOpen.value = false
  dialog.value = value
}
function openOrganization(slug: string, tab = "Skills") {
  sidebarOpen.value = false
  return openOrganizationRoute(router, slug, tab, workspaceId.value)
}
async function joined(slug: string, created: boolean) {
  dialog.value = undefined
  await refreshList()
  await openOrganization(slug, created ? "Members" : "Skills")
}
async function membershipChanged() {
  await refreshList()
  if (!organization.value) await go("home")
}

const editingWorkspace = ref(false)
async function workspaceSaved() {
  editingWorkspace.value = false
  await Promise.all([refreshList(), refresh()])
}

const editWorkspace = { label: "Library settings", icon: "i-lucide-pencil", onSelect: () => { editingWorkspace.value = true } }
const newOrganization = { label: "New organization", icon: "i-mingcute-add-line", onSelect: () => showDialog("create") }
const cli = { label: "Organization CLI", icon: "i-lucide-terminal", onSelect: () => showDialog("cli") }
const organizationAccess = { label: "Verify email for organizations", icon: "i-lucide-mail", onSelect: showOrganizationAccess }
const settings = { label: "Settings", icon: "i-mingcute-settings-2-line", onSelect: () => emit("account") }
const workspaceItems = computed(() => [
  [
    { label: "Private", type: "label" as const },
    ...workspaces.value.map((w) => ({
      label: w.name,
      image: w.image,
      icon: w.personal ? "i-mingcute-home-3-line" : "i-mingcute-briefcase-line",
      checked: !organization.value && w.id === workspaceId.value,
      type: "checkbox" as const,
      onUpdateChecked: () => go("home", w.id),
    })),
    ...(desktop.value && current.value && !organization.value ? [editWorkspace] : []),
  ],
  [
    { label: "Organizations", type: "label" as const },
    ...organizations.value.map(org => ({
      label: org.slug, icon: "i-lucide-building-2", type: "checkbox" as const,
      checked: org.slug === organization.value?.slug, onUpdateChecked: () => openOrganization(org.slug),
    })),
    ...invitations.value.map(invite => ({
      label: "Join " + invite.slug, icon: "i-lucide-mail", onSelect: () => showDialog(invite),
    })),
    props.user.emailVerified ? newOrganization : organizationAccess,
  ],
])
const docs = { label: "Documentation", icon: "i-lucide-book-open-text", onSelect: () => navigateTo("/docs", { external: true }) }
const changelog = computed(() => ({ label: `What's new · v${latestRelease.version}`, icon: "i-mingcute-gift-line", dot: unread.value, onSelect: () => { changelogOpen.value = true } }))
const theme = computed(() => ({
  label: colorMode.value === "dark" ? "Light mode" : "Dark mode",
  icon: colorMode.value === "dark" ? "i-mingcute-sun-line" : "i-mingcute-moon-line",
  onSelect: () => { colorMode.preference = colorMode.value === "dark" ? "light" : "dark" },
}))
const personalActions = computed(() => [
  ...activity.value.filter(link => link.view !== "usage"),
  ...[
    shortcut("add-skill", "Add a skill", "i-lucide-plus"),
    shortcut("computers", "Add computer", "i-lucide-plus", () => computersView.value?.pair()),
    shortcut("connections", "Add custom connection", "i-lucide-plus", () => connectionsView.value?.edit()),
    shortcut("scripts", "New script", "i-lucide-plus", () => itemsView.value?.create()),
    shortcut("instructions", "New instructions", "i-lucide-plus", () => itemsView.value?.create()),
  ].filter(permitted),
  ...(current.value ? [editWorkspace] : []),
])
const searchActions = computed(() => [
  ...(organization.value ? organizationLinks.value : personalActions.value),
  ...workspaces.value.filter(w => organization.value || w.id !== workspaceId.value).map(w => ({
    label: `Switch to ${w.name} · Private`, icon: "i-lucide-layers", onSelect: () => go("home", w.id),
  })),
  ...organizations.value.filter(org => org.slug !== organization.value?.slug).map(org => ({
    label: "Switch to " + org.slug + " · Organization", icon: "i-lucide-building-2", onSelect: () => openOrganization(org.slug),
  })),
  ...(props.user.emailVerified ? [newOrganization, cli] : [organizationAccess]),
  settings,
  theme.value,
  changelog.value,
  docs,
])
const accountMenu = computed(() => [
  [
    { label: "Account", type: "label" as const },
    settings,
    props.user.emailVerified ? cli : organizationAccess,
  ],
  [
    { label: "Help", type: "label" as const },
    docs,
    ...(props.user.views.includes("doctor") ? [{ label: "Doctor", icon: "i-mingcute-stethoscope-line", onSelect: () => go("doctor") }] : []),
    ...(props.user.views.includes("feedback") ? [{ label: "Feedback", icon: "i-mingcute-comment-line", onSelect: () => go("feedback") }] : []),
    changelog.value,
  ],
  [
    theme.value,
  ],
  [
    { label: "Sign out", icon: "i-mingcute-exit-line", onSelect: () => emit("logout") },
  ],
])
</script>

<template>
  <div class="everyplace flex h-dvh overflow-hidden bg-default text-default">
    <LogoTemplate>
      <UiAvatar v-if="current?.image" :src="current.image" :alt="current.name" size="sm" class="rounded-lg" />
      <span v-else class="grid size-7 shrink-0 place-items-center rounded-lg bg-inverted text-inverted">
        <UiIcon :name="current?.personal ? 'i-mingcute-home-3-line' : 'i-mingcute-briefcase-line'" />
      </span>
    </LogoTemplate>
    <ActivityTemplate>
      <div v-if="activity.length" class="flex justify-around border-t border-default pt-2">
        <UiTooltip v-for="link in activity" :key="link.view" v-slot="{ trigger }" :text="link.label">
          <UiButton v-bind="trigger" class="size-11" variant="ghost" :icon="link.icon" :aria-label="link.label"
            :aria-current="link.view === 'usage' && view === 'usage' ? 'page' : undefined" @click="link.onSelect()" />
        </UiTooltip>
      </div>
    </ActivityTemplate>
    <PrimitiveRail v-if="desktop" label="Main" :class="computers ? 'max-[661px]:hidden' : 'max-lg:hidden'">
      <template #header="{ expanded }">
        <UiDropdownMenu v-slot="{ trigger }" v-if="current" :items="workspaceItems" @update:open="$event && refreshList()" :content="{ align: 'start', side: 'bottom' }">
          <PrimitiveRailItem v-bind="trigger" @pointerdown.stop :label="title" :aria-label="`Switch account or organization, ${title}`">
            <UiIcon v-if="organization" name="i-lucide-building-2" />
            <WorkspaceLogo v-else />
            <span v-if="invitations.length" class="absolute ml-5 -mt-5 size-2 rounded-full bg-action" aria-label="Pending invitations" />
            <template #label>
              <span class="flex items-center gap-2">
                <span class="truncate font-semibold">{{ title }}</span>
                <UiIcon name="i-mingcute-selector-vertical-line" class="ml-auto shrink-0" />
              </span>
            </template>
          </PrimitiveRailItem>
        </UiDropdownMenu>
        <ComputerScope v-if="workspace?.machines.length" :collapsed="!expanded" :workspace="workspace" />
      </template>
      <PrimitiveRailItem ref="desktopSearch" label="Search" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" @click="openSearch">
        <UiIcon name="i-lucide-search" />
        <template #label><span class="flex items-center">Search<kbd class="everyplace-kbd">{{ mac ? "⌘K" : "Ctrl K" }}</kbd></span></template>
      </PrimitiveRailItem>
      <PrimitiveRailGroup v-if="organization">
        <PrimitiveRailItem v-for="link in organizationLinks" :key="link.label" :current="link.label === section" :label="link.label" @click="link.onSelect()">
          <UiIcon :name="link.icon" />
        </PrimitiveRailItem>
      </PrimitiveRailGroup>
      <PrimitiveRailGroup v-for="(group, index) in privateGroups" :key="index">
        <PrimitiveRailItem v-for="link in group" :key="link.view" :current="activeSection === link.view" :label="link.label">
          <UiIcon :name="link.icon" />
          <template #render="{ props: attrs, children }">
            <a v-bind="attrs" :href="href(link.view)" @click.exact.prevent="go(link.view)"><component :is="() => children" /></a>
          </template>
        </PrimitiveRailItem>
      </PrimitiveRailGroup>
      <template #footer="{ expanded }">
        <ActivityShortcuts v-if="expanded" />
        <UpdateReady rail />
        <UiDropdownMenu :items="accountMenu" :content="{ align: 'start', side: 'top' }">
          <template #header>
            <div class="flex items-center gap-2.5 p-3">
              <UiAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" aria-hidden="true" />
              <span class="min-w-0">
                <span class="block truncate text-sm font-medium text-highlighted">{{ user.name }}</span>
                <span class="block truncate text-xs text-muted">{{ user.email }}</span>
              </span>
            </div>
          </template>
          <template #default="{ trigger }">
            <PrimitiveRailItem v-bind="trigger" @pointerdown.stop label="Settings and help">
              <UiAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" />
              <template #label>{{ user.name }}</template>
              <span v-if="unread" class="absolute ml-4 -mt-4 size-1.5 rounded-full bg-action" />
            </PrimitiveRailItem>
          </template>
        </UiDropdownMenu>
      </template>
    </PrimitiveRail>
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-30 bg-inverted/30 dark:bg-default/75"
      aria-hidden="true"
      @click="sidebarOpen = false"
    />
    <aside
      v-if="!desktop"
      id="everyplace-sidebar"
      class="everyplace-sidebar fixed inset-y-0 left-0 z-40 flex w-64 shrink-0 flex-col border-r border-default bg-muted transition-transform duration-200"
      :class="sidebarOpen ? 'translate-x-0' : '-translate-x-full'"
      ref="sidebar"
      :inert="!sidebarOpen"
      aria-label="Sidebar"
      @keydown.esc="sidebarOpen = false"
    >
      <div class="flex h-14 shrink-0 items-center gap-2 px-5 text-sm">
        <span aria-hidden="true" class="everyplace-mark size-5" />
        <span class="text-lg font-semibold tracking-[-0.05em]">Everyplace</span>
        <UiTooltip v-slot="{ trigger }" text="What's new">
          <button v-bind="trigger"
            ref="versionButton"
            type="button"
            class="group rounded-md font-mono text-xs text-muted hover:text-highlighted"
            :aria-label="`What's new in Everyplace v${latestRelease.version}`"
            aria-haspopup="dialog"
            @click="changelogOpen = true"
          >
            <span class="rounded-md bg-elevated px-1.5 py-0.5 group-hover:bg-accented">v{{ latestRelease.version }}</span>
          </button>
        </UiTooltip>
        <UiButton
          class="-mr-3 ml-auto min-h-11 min-w-11"
          icon="i-mingcute-close-line"
          variant="ghost"
          size="sm"
          aria-label="Close sidebar"
          @click="sidebarOpen = false"
        />
      </div>

      <nav class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-3 pb-3" aria-label="Main">
        <div v-if="current" class="mb-2 flex items-center gap-1 border-b border-default pb-2">
          <UiDropdownMenu v-slot="{ trigger }" :items="workspaceItems" @update:open="$event && refreshList()" :content="{ align: 'start', side: 'bottom' }">
            <button v-bind="trigger" type="button" class="everyplace-nav min-h-11 min-w-0 flex-1" :aria-label="`Switch account or organization, ${title}`">
              <UiIcon v-if="organization" name="i-lucide-building-2" />
              <WorkspaceLogo v-else />
              <span class="truncate font-medium text-default">{{ title }}</span>
              <span v-if="invitations.length" class="size-2 shrink-0 rounded-full bg-action" aria-label="Pending invitations" />
              <UiIcon name="i-mingcute-selector-vertical-line" class="ml-auto shrink-0" />
            </button>
          </UiDropdownMenu>
          <UiButton v-if="!organization" variant="ghost" icon="i-lucide-pencil" aria-label="Library settings" @click="editingWorkspace = true" />
        </div>
        <ComputerScope v-if="workspace?.machines.length" :workspace="workspace" />
        <button type="button" class="everyplace-nav mb-1 min-h-11" aria-label="Search" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" @click="openSearch">
          <UiIcon name="i-lucide-search" /> <span>Search</span>
          <kbd class="everyplace-kbd pointer-coarse:hidden">{{ mac ? "⌘K" : "Ctrl K" }}</kbd>
        </button>
        <template v-if="organization">
          <button v-for="link in organizationLinks" :key="link.label" type="button" class="everyplace-nav min-h-11"
            :aria-current="link.label === section ? 'page' : undefined" @click="link.onSelect()">
            <UiIcon :name="link.icon" /> {{ link.label }}
          </button>
        </template>
        <template v-for="(group, index) in privateGroups" :key="index">
          <p v-if="index" class="everyplace-section">Library</p>
          <a
            v-for="link in group" :key="link.view" :href="href(link.view)" :title="link.label"
            class="everyplace-nav" :aria-current="activeSection === link.view ? 'page' : undefined"
            @click.exact.prevent="go(link.view)"
          >
            <UiIcon :name="link.icon" /> <span>{{ link.label }}</span>
            <span v-if="link.count" class="everyplace-count">{{ link.count }}</span>
          </a>
        </template>

        <ActivityShortcuts class="mt-auto" />
      </nav>

      <div class="shrink-0 px-3 pb-3">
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
          <span class="ml-auto size-1.5 rounded-full bg-action" aria-hidden="true" />
        </button>
        <UpdateReady />
        <div class="flex items-center gap-1">
          <UiDropdownMenu v-slot="{ trigger }" :items="accountMenu" :content="{ align: 'start', side: 'top' }">
            <button v-bind="trigger"
              type="button"
              class="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm hover:bg-accented active:bg-accented"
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
        </div>
      </div>
    </aside>

    <main ref="main" tabindex="-1" :inert="sidebarOpen" class="min-w-0 flex-1 overflow-y-auto">
      <ComputersView
        v-if="computers && workspace" ref="computersView" :key="workspace.id" :workspace="workspace" :refresh="refresh"
        :machine-id="typeof route.query.item === 'string' ? route.query.item : undefined"
        :linked-machine-id="linkedMachineId"
        @home="followBreadcrumb('home')"
      >
        <UiButton
          ref="openMenu" class="-ml-3 min-h-11 min-w-11" icon="i-lucide-panel-left" variant="ghost"
          aria-label="Open sidebar" aria-controls="everyplace-sidebar" :aria-expanded="sidebarOpen" @click="sidebarOpen = true"
        />
      </ComputersView>
      <div
        v-else
        :class="view === 'teleproxy'
          ? 'flex h-full flex-col'
          : ['mx-auto flex min-h-full w-full flex-col px-5 pt-2 pb-10', explorer ? 'max-w-4xl lg:h-full lg:max-w-none lg:p-0' : 'max-w-(--breakpoint-2xl) lg:px-10 lg:py-8']"
      >
        <div class="mb-3 flex items-center gap-2" :class="{ 'lg:hidden': explorer || view === 'home' || view === 'teleproxy', 'px-5 pt-2': view === 'teleproxy' }">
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
          <nav v-if="view !== 'home' && current" class="flex min-w-0 items-center gap-1.5 text-sm text-dimmed" aria-label="Breadcrumb">
            <button type="button" class="truncate hover:text-default" @click="followBreadcrumb('home')">{{ current.name }}</button>
            <template v-if="view === 'add-skill'">
              <UiIcon name="i-mingcute-right-line" />
              <button type="button" class="hover:text-default" @click="followBreadcrumb('skills')">Skills</button>
            </template>
          </nav>
        </div>

        <OrganizationView
          v-if="organization && current" :key="[organization.slug, organization.role, section, current.id].join('/')"
          :organization="organization" :workspace="current" :section="section"
          @installed="openWorkspaceItem(router, 'skills', current.id, $event)" @changed="membershipChanged"
          @members="openOrganization(organization.slug, 'Members')" @cli="showDialog('cli')"
        />
        <div v-else-if="route.query.org && current" class="everyplace-empty">
          <p class="font-medium">Organization unavailable</p>
          <UiButton :label="'Back to ' + current.name" @click="go('home')" />
        </div>
        <div v-else-if="error" class="everyplace-empty">
          <UiIcon name="i-mingcute-wifi-off-line" class="text-xl text-muted" />
          <p class="font-medium">This library didn't load</p>
          <p class="text-sm text-muted">Check your connection, then try again.</p>
          <UiButton class="rounded-full" variant="outline" label="Try again" @click="refresh()" />
        </div>
        <p v-else-if="!workspace && workspaceId" role="status" class="text-sm text-muted">Loading library…</p>
        <div v-else-if="!workspace" class="everyplace-empty">
          <UiIcon name="i-mingcute-layers-line" class="text-xl text-muted" />
          <p class="font-medium">Couldn’t load your account</p>
          <UiButton label="Try again" @click="refreshList()" />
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
            v-else-if="view === 'connections'" ref="connectionsView"
            :key="`c-${workspace.id}-${itemTargetKey}`"
            :workspace="workspace"
            :inventory="inventory"
            :rows="rows"
            :catalog="catalog"
            :catalog-status="catalogStatus"
            :item-id="itemId"
            :linked-app-id="linkedAppId"
            :request="connectionRequest"
            @handled="connectionRequest = undefined"
            @load-catalog="loadCatalog()"
            @refresh="refresh"
            @search="openSearch"
          />
          <ItemsView
            v-else-if="view === 'scripts' || view === 'instructions'" ref="itemsView"
            :key="`${view}-${workspace.id}-${itemTargetKey}`"
            :kind="view === 'scripts' ? 'script' : 'instruction'"
            :workspace="workspace"
            :item-id="itemId"
            @refresh="refresh"
          />
          <ModelsView v-else-if="view === 'models'" :key="workspace.id" :workspace="workspace" :refresh="refresh" />
          <TeleproxyView v-else-if="view === 'teleproxy'" v-model:activity="teleproxyActivity" :key="workspace.id" :workspace="workspace" :refresh="refresh" @computers="go('computers')" />
          <UsageView v-else-if="view === 'usage'" :key="workspace.id" :workspace="workspace" @refresh="refresh()" />
          <DoctorView v-else-if="view === 'doctor'" :key="`d-${workspace.id}`" :workspace="workspace" :refresh="refresh" @go="go" />
          <FeedbackView v-else :workspace="workspace" />
        </template>
      </div>
    </main>

    <WorkspaceSettings v-if="editingWorkspace && current" :key="current.id" :workspace="current" :agent-access="workspace?.agentAccess" @close="editingWorkspace = false" @saved="workspaceSaved" @access="refresh()" />
    <Changelog v-model:open="changelogOpen" />
    <CommandPalette
      v-model:open="searchOpen" :workspace="workspace" :pages="organization ? [] : searchPages" :actions="searchActions" :rows="rows" :catalog="catalog" :catalog-status="catalogStatus"
      @select="openTarget" @load-catalog="loadCatalog()" @restore-focus="restoreSearchFocus"
    />
    <OrganizationDialog v-if="dialog && current && user.emailVerified" :key="current.id" :dialog="dialog" :workspace="current" @close="dialog = undefined" @joined="joined" />
    <UiModal v-model:open="organizationAccessOpen" title="Verify your email" description="Creating an organization, accepting invitations and using the Organization CLI require a verified email.">
      <template #body>
        <div v-if="verificationProviders" class="space-y-4 text-sm">
          <p>In Settings, connect {{ verificationProviders }} using the same verified email as your Everyplace account. Then sign out and sign back in with that provider.</p>
          <UiButton label="Open Settings" @click="organizationAccessOpen = false; emit('account')" />
        </div>
        <p v-else class="text-sm">Email verification is not configured on this deployment. Organizations are unavailable to accounts with unverified emails.</p>
      </template>
    </UiModal>
  </div>
</template>
