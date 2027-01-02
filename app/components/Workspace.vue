<script lang="ts">
export type { Item, Kind, Machine, TailscalePeer, View, WorkspaceDetail } from "../../shared/workspace"
</script>

<script setup lang="ts">
import type { Ref } from "vue"
import { applyWorkspacePoll, encodeMachineBlobs, encodeMachineTargets, type Kind, type WorkspaceDetail, type WorkspacePoll } from "../../shared/workspace"
import LoadError from "./everyplace/LoadError.vue"
import type { OrganizationList } from "../../shared/organizations"
import { PrimitiveRail, PrimitiveRailGroup, PrimitiveRailItem } from "vite-hub/ui/primitive-rail"
import { useDocumentVisibility, useEventListener, useIntervalFn, useMediaQuery } from "@vueuse/core"
import { workspaceView, type View } from "../../shared/workspace-routes"
import { resolvePromptItemId } from "../utils/action-prompt"
import { hasNewRelease, latestRelease } from "../utils/releases"
import { linkedTargetId, navigateWorkspace, openOrganizationRoute, openWorkspaceItem, replaceWithCreatedSkill, workspaceDestination } from "../utils/workspace-navigation"
import type { CatalogApp, CatalogSnapshot } from "../utils/connection-catalog"
import type { ConnectionInventoryApp, ConnectionRow } from "../utils/connection-migration"
import "./everyplace/workspace.css"
import type { PaletteTarget } from "./everyplace/CommandPalette.vue"
import type ComputersViewType from "./everyplace/ComputersView.vue"
import type ConnectionsViewType from "./everyplace/ConnectionsView.vue"
import type ItemsViewType from "./everyplace/ItemsView.vue"
import type SkillsViewType from "./everyplace/SkillsView.vue"
import type { Workflow } from "../utils/workflows"

const HomeView = defineAsyncComponent(() => import("./everyplace/HomeView.vue"))
const WorkflowsView = defineAsyncComponent(() => import("./everyplace/WorkflowsView.vue"))

const WorkspaceSettings = defineAsyncComponent(() => import("./everyplace/WorkspaceSettings.vue"))
const Changelog = defineAsyncComponent(() => import("./everyplace/Changelog.vue"))
const CommandPalette = defineAsyncComponent(() => import("./everyplace/CommandPalette.vue"))
const OrganizationDialog = defineAsyncComponent(() => import("./everyplace/OrganizationDialog.vue"))
const OrganizationView = defineAsyncComponent(() => import("./everyplace/OrganizationView.vue"))
const PluginsView = defineAsyncComponent(() => import("./everyplace/PluginsView.vue"))
const Guide = defineAsyncComponent(() => import("./everyplace/Guide.vue"))
const GuidedSkill = defineAsyncComponent(() => import("./everyplace/GuidedSkill.vue"))
const SkillsView = defineAsyncComponent(() => import("./everyplace/SkillsView.vue"))
const ItemsView = defineAsyncComponent(() => import("./everyplace/ItemsView.vue"))
const ConnectionsView = defineAsyncComponent(() => import("./everyplace/ConnectionsView.vue"))
const ModelsView = defineAsyncComponent(() => import("./everyplace/ModelsView.vue"))
const ComputerMenu = defineAsyncComponent(() => import("./everyplace/ComputerMenu.vue"))
const ComputersView = defineAsyncComponent(() => import("./everyplace/ComputersView.vue"))
const UsageView = defineAsyncComponent(() => import("./everyplace/UsageView.vue"))
const HistoryView = defineAsyncComponent(() => import("./everyplace/HistoryView.vue"))
const DoctorView = defineAsyncComponent(() => import("./everyplace/DoctorView.vue"))
const WebhooksView = defineAsyncComponent(() => import("./everyplace/WebhooksView.vue"))
const TasksView = defineAsyncComponent(() => import("./everyplace/TasksView.vue"))
const FeedbackView = defineAsyncComponent(() => import("./everyplace/FeedbackView.vue"))
const TeleproxyView = defineAsyncComponent(() => import("./everyplace/TeleproxyView.vue"))
const LinkView = defineAsyncComponent(() => import("./everyplace/LinkView.vue"))
const props = defineProps<{ user: SessionUser; providers: AuthProviders | null }>()
const emit = defineEmits<{ account: [section?: "Profile"]; logout: [] }>()
const skillsView = ref<InstanceType<typeof SkillsViewType>>()
const itemsView = useTemplateRef<InstanceType<typeof ItemsViewType>>("itemsView")
const railMotionRoot = useTemplateRef<HTMLDivElement>("railMotionRoot")
const finishEditing = () => skillsView.value?.finishEditing() ?? itemsView.value?.finishEditing() ?? Promise.resolve(true)
defineExpose({ finishEditing })

// The rail surface is a ViteHub motion panel: load and scope the motion layer on first rail interaction,
// and skip it completely when the user prefers reduced motion.
let stopRailMotion: (() => void) | undefined
let railMotionLoading = false
let workspaceUnmounted = false
function ensureRailMotion() {
  if (import.meta.server || workspaceUnmounted || stopRailMotion || railMotionLoading) return
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
  const root = railMotionRoot.value
  if (!root) return
  railMotionLoading = true
  void import("vite-hub/ui/motion/core").then(({ installMotion, panelEffect }) => {
    railMotionLoading = false
    if (workspaceUnmounted) return
    stopRailMotion = installMotion(root, { effects: [panelEffect] })
  }, () => {
    railMotionLoading = false
  })
}
onBeforeUnmount(() => {
  workspaceUnmounted = true
  stopRailMotion?.()
  stopRailMotion = undefined
})

let dropdownPromise: Promise<unknown> | undefined
function preloadDropdown() {
  if (import.meta.server) return Promise.resolve()
  if (!dropdownPromise) {
    dropdownPromise = import("./ui/DropdownMenu.vue").catch((err) => {
      dropdownPromise = undefined
      throw err
    })
  }
  return dropdownPromise
}
const workspaceMenuMounted = ref(false)
const accountMenuMounted = ref(false)
let pendingMenu: typeof workspaceMenuMounted | undefined
const menuOpenedByKeys = ref(false)
function openDeferredMenu(target: typeof workspaceMenuMounted, keys = false) {
  if (target.value || pendingMenu === target) return
  menuOpenedByKeys.value = keys
  if (target === workspaceMenuMounted) void refreshList()
  const loading = !!pendingMenu
  pendingMenu = target
  if (loading) return
  void preloadDropdown().then(() => {
    if (!workspaceUnmounted && pendingMenu) pendingMenu.value = true
    pendingMenu = undefined
  }, () => {
    pendingMenu = undefined
  })
}
const openWorkspaceMenu = (keys?: boolean) => openDeferredMenu(workspaceMenuMounted, keys)
const openAccountMenu = (keys?: boolean) => openDeferredMenu(accountMenuMounted, keys)
function onMenuTriggerKeydown(event: KeyboardEvent, open: (keys: boolean) => void) {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return
  event.preventDefault()
  open(true)
}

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
const changelogMounted = ref(changelogOpen.value)
watch(changelogOpen, open => { if (open) changelogMounted.value = true })
function markRead() {
  if (changelogOpen.value && unread.value) seenVersion.value = latestRelease.version
}
onMounted(markRead)
watch(changelogOpen, markRead)
const updateReady = useState<boolean>("everyplace-update-ready")
// A new deployment may have retired this tab's lazy chunks.
function confirmUpdate() {
  if (window.confirm("Reload Everyplace? Save your edits first. Reloading will discard any unsaved changes.")) reloadNuxtApp()
}

type WorkspaceIndexResponse = Omit<OrganizationList, "cliTokens"> & {
  workspaces: { id: string; name: string; logo: string | null; personal: boolean }[]
  workspace?: WorkspaceDetail | null
}

const savedId = useCookie<string | null>("everyplace-workspace", { sameSite: "lax", maxAge: 60 * 60 * 24 * 365 })
const detailKey = `everyplace-workspace-${props.user.id}`
const { data: cached } = useNuxtData<WorkspaceDetail>(detailKey)
let initialListFetch = true
let bootstrappedWorkspace: WorkspaceDetail | null = null

const { data: list, refresh: refreshList } = await useAsyncData(`everyplace-workspaces-${props.user.id}`, async () => {
  const includeWorkspace = initialListFetch && !cached.value && !route.query.org
  initialListFetch = false
  if (!includeWorkspace) return requestFetch<WorkspaceIndexResponse>("/api/workspaces")
  const requested = typeof route.query.workspace === "string" && route.query.workspace
    ? route.query.workspace
    : savedId.value || undefined
  const response = await requestFetch<WorkspaceIndexResponse>("/api/workspaces", {
    query: { include: "workspace", files: "paths", body: "summary", ...(requested && { workspace: requested }) },
  })
  const { workspace: initial, ...index } = response
  bootstrappedWorkspace = initial ?? null
  return index
})
const workspaces = computed(() => list.value?.workspaces ?? [])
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

let lastWorkspaceRefresh = Date.now()
const {
  data: detail,
  refresh,
  error,
  status: detailStatus,
} = await useAsyncData(
  detailKey,
  async (_, { signal }) => {
    const initial = bootstrappedWorkspace
    bootstrappedWorkspace = null
    const id = workspaceId.value
    if (!id || organization.value) return null
    if (initial && initial.id === id) {
      lastWorkspaceRefresh = Date.now()
      return initial
    }
    const path = `/api/workspaces/${id}`
    const previous = cached.value
    if (previous?.id !== id) {
      const next = await requestFetch<WorkspaceDetail>(path, { signal, query: { files: "paths", body: "summary" } })
      lastWorkspaceRefresh = Date.now()
      return next
    }
    const blobs = encodeMachineBlobs(previous.machines, previous.blobTags)
    const targets = encodeMachineTargets(previous.machines, previous.targetTags)
    try {
      const update = await requestFetch<WorkspacePoll>(path, {
        signal,
        query: { have: previous.revision, files: "paths", body: "summary", ...(blobs && { blobs }), ...(targets && { targets }) },
      })
      let next = applyWorkspacePoll(previous, update)
      if (!next) {
        const full = await requestFetch<WorkspaceDetail>(path, { signal, query: { files: "paths", body: "summary" } })
        next = applyWorkspacePoll(previous, full) ?? full
      }
      lastWorkspaceRefresh = Date.now()
      return next
    } catch (cause) {
      // An error here empties the page, with whatever was typed on it. Only losing the library itself is worth that.
      if ([401, 403, 404].includes((cause as { statusCode?: number }).statusCode ?? 0)) throw cause
      return cached.value
    }
  },
  { watch: [workspaceId, () => organization.value?.slug], deep: false },
)

const workspace = computed(() => !organization.value && detail.value?.id === workspaceId.value ? detail.value : null)

// The server renders "Loading…" for a deferred body, so a fast answer waits until that markup is hydrated.
const nuxtApp = useNuxtApp()
const hydrated = import.meta.client && nuxtApp.isHydrating
  ? new Promise<void>(resolve => nuxtApp.hooks.hookOnce("app:suspense:resolve", () => resolve()))
  : undefined
const inFlightHydrations = new Map<string, Promise<Item | null>>()

function applyHydratedItem(id: string, version: number, files?: Record<string, string>, body?: string) {
  const currentDetail = detail.value
  if (!currentDetail) return
  const index = currentDetail.items.findIndex(item => item.id === id && item.version === version)
  if (index < 0) return
  const existing = currentDetail.items[index]!
  const nextBody = body !== undefined ? body : existing.body
  const nextFiles = files !== undefined ? files : existing.files
  const nextDeferred = body !== undefined ? false : Boolean(existing.bodyDeferred)
  if (existing.body === nextBody && existing.files === nextFiles && Boolean(existing.bodyDeferred) === nextDeferred) return
  const nextItems = currentDetail.items.slice()
  const { bodyDeferred: _deferred, bodyLength: _length, ...rest } = existing
  nextItems[index] = {
    ...rest,
    body: nextBody,
    ...(nextFiles !== undefined && { files: nextFiles }),
    ...(nextDeferred ? { bodyDeferred: true, ...(existing.bodyLength !== undefined && { bodyLength: existing.bodyLength }) } : {}),
  }
  detail.value = { ...currentDetail, items: nextItems }
}

async function hydrateItem(id: string): Promise<Item | null> {
  if (import.meta.server) return null
  const currentDetail = detail.value
  if (!currentDetail) return null
  const existing = currentDetail.items.find(item => item.id === id)
  if (!existing) return null
  const needsBody = Boolean(existing.bodyDeferred)
  const needsFiles = existing.files === undefined && Boolean(existing.filePaths?.length)
  if (!needsBody && !needsFiles) return existing
  const snapshotWorkspaceId = currentDetail.id
  const key = `${snapshotWorkspaceId}:${existing.id}:${existing.version}`
  let pending = inFlightHydrations.get(key)
  if (!pending) {
    const request = $fetch<Item>(`/api/workspaces/${snapshotWorkspaceId}/items/${existing.id}`)
    pending = Promise.allSettled([request, hydrated])
      .then(() => request)
      .then(fetched => {
        if (detail.value?.id !== snapshotWorkspaceId) return null
        if (fetched.version !== existing.version) {
          void refresh()
          return fetched
        }
        if (fetched.bodyDeferred) {
          throw new Error("Incomplete item body")
        }
        if (needsFiles && (!fetched.files || existing.filePaths?.some(path => !Object.hasOwn(fetched.files!, path)))) {
          throw new Error("Incomplete supporting files")
        }
        applyHydratedItem(fetched.id, fetched.version, fetched.files, fetched.body)
        return fetched
      })
      .finally(() => {
        inFlightHydrations.delete(key)
      })
    inFlightHydrations.set(key, pending)
  }
  return pending
}

const computerId = provideComputerScope(workspace)
const selectedComputer = computed(() => workspace.value?.machines.find(m => m.id === computerId.value))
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
const guided = ref(false)
const workflow = shallowRef<Workflow>()
const skipped = new Set<string>()
watch([view, () => workspace.value?.id], ([page, id]) => {
  workflow.value = undefined
  const profile = workspace.value
  guided.value = !!id && !!profile && props.user.views.includes("connections") && (
    page === "add-skill" || (page === "home" && !skipped.has(id) && !profile.items.length && !profile.machines.length
      && props.user.views.includes("add-skill") && props.user.views.includes("computers"))
  )
}, { immediate: true })
function startWorkflow(entry: Workflow) {
  return visit("workflows", () => {
    workflow.value = entry
    main.value?.scrollTo(0, 0)
  })
}
function exitGuide() {
  workflow.value = undefined
  if (workspace.value && view.value === "home") skipped.add(workspace.value.id)
  guided.value = false
}
const explorer = computed(() => ["skills", "connections", "scripts", "instructions"].includes(view.value))
const sidebarOpen = ref(false)
watch(sidebarOpen, (open) => {
  if (open) ensureRailMotion()
})
const openMenu = ref<{ $el: HTMLElement }>()

function href(next: View) {
  return router.resolve(workspaceDestination(route, next, workspaceId.value)).href
}

function go(next: View, targetWorkspace?: string) {
  sidebarOpen.value = false
  if (next === "workflows") workflow.value = undefined
  return navigateWorkspace(router, window, next, workspaceId.value, targetWorkspace)
}

function skillCreated(itemId: string) {
  if (view.value === "add-skill" && workspaceId.value)
    return replaceWithCreatedSkill(router, workspaceId.value, itemId)
}

let cancelVisit: (() => void) | undefined
onScopeDispose(() => cancelVisit?.())

async function visit<T>(next: View, action: (instance?: T) => void, target?: Ref<T | null | undefined>) {
  if (!await finishEditing()) return
  cancelVisit?.()
  cancelVisit = undefined
  const id = workspaceId.value
  const run = () => {
    if (workspaceId.value !== id || view.value !== next) return
    if (!target || target.value) return action(target?.value ?? undefined)
    const stop = watch([target, workspaceId, view], ([instance, currentId, currentView]) => {
      if (currentId !== id || currentView !== next) {
        stop()
        cancelVisit = undefined
        return
      }
      if (!instance) return
      stop()
      cancelVisit = undefined
      action(instance)
    }, { flush: "post" })
    cancelVisit = stop
  }
  if (await go(next) === "back") {
    const stop = watch(() => route.path, () => {
      cancelVisit = undefined
      run()
    }, { once: true, flush: "post" })
    cancelVisit = stop
  } else {
    await nextTick()
    run()
  }
}

function openComputer(id: string) {
  return openWorkspaceItem(router, "computers", workspaceId.value, id)
}

function followBreadcrumb(next: "home" | "skills" | "plugins") {
  return visit(next, () => main.value?.querySelector("h1")?.focus({ preventScroll: true }), next === "skills" ? skillsView : undefined)
}

const teleproxyView = useTemplateRef("teleproxyView")
const openAccount = (id?: string) => visit("teleproxy", view => view?.open(id), teleproxyView)
const openActions = () => visit("computers", view => view?.showActions(), computersView)
const openSessions = () => visit("computers", view => view?.showSessions(), computersView)

const items = computed(() => workspace.value?.items)
const itemCounts = computed(() => {
  const counts: Record<Kind, number> = { skill: 0, connection: 0, script: 0, instruction: 0 }
  for (const item of items.value ?? []) counts[item.kind]++
  return counts
})
const count = (kind: Kind) => itemCounts.value[kind]
type ConnectionMigrationModule = typeof import("../utils/connection-migration")
type ConnectionCatalogModule = typeof import("../utils/connection-catalog")

const EMPTY_INVENTORY: ConnectionInventoryApp[] = []
const EMPTY_ROWS: ConnectionRow<Item>[] = []
const migrationMod = shallowRef<ConnectionMigrationModule>()
const catalogMod = shallowRef<ConnectionCatalogModule>()
let migrationPromise: Promise<ConnectionMigrationModule> | undefined
let catalogModPromise: Promise<ConnectionCatalogModule> | undefined

function loadMigrationModule() {
  if (migrationMod.value) return Promise.resolve(migrationMod.value)
  if (!migrationPromise) {
    migrationPromise = import("../utils/connection-migration").then((mod) => {
      migrationMod.value = mod
      return mod
    }, (err) => {
      migrationPromise = undefined
      throw err
    })
  }
  return migrationPromise
}

function loadCatalogModule() {
  if (catalogMod.value) return Promise.resolve(catalogMod.value)
  if (!catalogModPromise) {
    catalogModPromise = import("../utils/connection-catalog").then((mod) => {
      catalogMod.value = mod
      return mod
    }, (err) => {
      catalogModPromise = undefined
      throw err
    })
  }
  return catalogModPromise
}

const searchOpen = ref(false)
const searchMounted = ref(false)
const needsConnectionHelpers = computed(() =>
  view.value === "connections"
  || view.value === "plugins"
  || searchMounted.value
  || guided.value
  || Boolean(workflow.value),
)
watch(needsConnectionHelpers, (needed) => {
  if (needed && !import.meta.server) void loadMigrationModule()
}, { immediate: true })

const connections = computed(() => items.value?.filter(item => item.kind === "connection") ?? [])
const rawInventory = computed(() => workspace.value?.inventory)
const inventory = computed(() => migrationMod.value ? migrationMod.value.inventoryDisplay(rawInventory.value, connections.value) : EMPTY_INVENTORY)
const catalog = shallowRef<CatalogApp[]>()
const catalogStatus = ref<"idle" | "pending" | "success" | "error">("idle")
let catalogFetch: Promise<void> | undefined
function loadCatalog() {
  if (import.meta.server || catalogStatus.value === "pending") return catalogFetch
  catalogStatus.value = "pending"
  catalogFetch = (async () => {
    try {
      const mod = await loadCatalogModule()
      const snapshot = await $fetch<CatalogSnapshot>(`/executor-catalog.v2.json?v=${mod.logoSpriteVersion}`)
      catalog.value = mod.connectionCatalog(snapshot)
      catalogStatus.value = "success"
    } catch {
      catalogStatus.value = "error"
    } finally {
      catalogFetch = undefined
    }
  })()
  return catalogFetch
}
const catalogIndex = computed(() => catalog.value && migrationMod.value ? migrationMod.value.indexCatalog(catalog.value) : undefined)
const needsCatalog = computed(() =>
  (view.value === "connections" || view.value === "plugins")
  && ((rawInventory.value?.apps.length ?? 0) > 0 || connections.value.length > 0 || !!linkedAppId.value),
)
function loadCatalogIfNeeded() {
  if (needsCatalog.value && catalogStatus.value === "idle") void loadCatalog()
}
onMounted(loadCatalogIfNeeded)
watch(needsCatalog, loadCatalogIfNeeded)
const rows = computed(() => migrationMod.value ? migrationMod.value.connectionRows(connections.value, inventory.value, catalogIndex.value ?? []) : EMPTY_ROWS)
const connectionCount = computed(() => {
  // Catalog URLs and setup names can merge saved connections into inventory rows.
  if (!migrationMod.value || (!catalogIndex.value && connections.value.length && inventory.value.some(app => !app.url))) return 0
  return rows.value.length
})
const permitted = (link: { view: View }) => props.user.views.includes(link.view)
const library = computed(() => [
  { view: "skills" as const, label: "Skills", icon: "i-mingcute-book-6-line", count: count("skill") },
  { view: "connections" as const, label: "Connections", icon: "i-mingcute-plugin-2-line", count: connectionCount.value },
  { view: "instructions" as const, label: "Instructions", icon: "i-mingcute-document-line", count: count("instruction") },
].filter(permitted))
const sections = computed(() => ([
  { view: "home", label: "Home", icon: "i-mingcute-home-3-line", count: 0 },
  { view: "workflows", label: "Templates", icon: "i-lucide-workflow", count: 0 },
  { view: "plugins", label: "Library", icon: "i-mingcute-plugin-2-line", count: 0 },
] as const).filter(permitted))
const machineCount = computed(() => workspace.value?.machines.length ?? 0)
const modelRulesCount = computed(() => workspace.value?.modelRules?.length ?? 0)
const tools = computed(() => ([
  { view: "computers", label: "Computers", icon: "i-mingcute-computer-line", count: machineCount.value },
  { view: "models", label: "Models", icon: "i-lucide-boxes", count: modelRulesCount.value },
  { view: "teleproxy", label: "Teleproxy", icon: "i-lucide-route", count: 0 },
  { view: "tasks", label: "Tasks", icon: "i-lucide-calendar-clock", count: 0 },
  { view: "webhooks", label: "Webhooks", icon: "i-lucide-webhook", count: 0 },
] as const).filter(permitted))
const shortcuts = useCookie<View[]>("everyplace-shortcuts", { default: () => [], maxAge: 365 * 24 * 60 * 60, sameSite: "lax" })
// Clearing cookies in an open tab sets a cookie ref to null, without its default.
const pinnedViews = computed(() => shortcuts.value ?? [])
const more = ref(false)
const privateGroups = computed(() => organization.value ? [] : [
  [...sections.value, ...tools.value.filter(link => pinnedViews.value.includes(link.view))],
  tools.value.filter(link => !pinnedViews.value.includes(link.view)),
])
watch(view, page => {
  if (privateGroups.value[1]?.some(link => link.view === page)) more.value = true
}, { immediate: true })
async function toggleShortcut(page: View) {
  if (pinnedViews.value.includes(page)) {
    more.value = true
    shortcuts.value = pinnedViews.value.filter(entry => entry !== page)
  } else shortcuts.value = [...pinnedViews.value, page]
  await nextTick()
  document.getElementById("pin-" + page)?.focus({ preventScroll: true })
}
const activeSection = computed(() => view.value === "add-skill" || library.value.some(link => link.view === view.value) ? "plugins" : view.value)

const hasSidebar = computed(() => explorer.value || ["computers", "teleproxy", "guide"].includes(view.value))
const singlePinned = useCookie("everyplace-pin", { default: () => true })
const doublePinned = useCookie("everyplace-pin-sidebar", { default: () => false })
const pinned = computed(() => hasSidebar.value ? doublePinned.value : singlePinned.value ?? true)
function togglePin() {
  const preference = hasSidebar.value ? doublePinned : singlePinned
  preference.value = !pinned.value
  if (!preference.value) ensureRailMotion()
}

const railSearch = ref<{ $el: HTMLElement }>()
let searchOpener: HTMLElement | null = null
let searchFromSidebar = false
const mac = ref(true)
onMounted(() => { mac.value = /Mac|iPhone|iPad/.test(navigator.userAgent) })
useEventListener("keydown", (event: KeyboardEvent) => {
  if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
  if (event.isComposing || (!searchOpen.value && document.querySelector('[role="dialog"]:not(:has(.everyplace-rail))'))) return
  event.preventDefault()
  if (searchOpen.value) searchOpen.value = false
  else openSearch()
})
function openSearch(event?: MouseEvent) {
  searchFromSidebar = sidebarOpen.value
  const trigger = event?.currentTarget ?? document.activeElement
  searchOpener = trigger instanceof HTMLElement ? trigger : null
  sidebarOpen.value = false
  searchMounted.value = true
  searchOpen.value = true
}
function restoreSearchFocus() {
  if (document.activeElement && document.activeElement !== document.body) return
  const opener = searchFromSidebar ? openMenu.value?.$el : searchOpener
  if (opener?.isConnected && opener !== document.body && !opener.closest("[inert]")) {
    opener.focus({ preventScroll: true })
    if (document.activeElement === opener) return
  }
  const trigger = desktop.value ? railSearch.value : openMenu.value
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
  ...tools.value,
  ...activity.value,
  { view: "doctor" as const, label: "Doctor", icon: "i-mingcute-stethoscope-line" },
  { view: "feedback" as const, label: "Feedback", icon: "i-mingcute-comment-line" },
].filter(permitted))
const computersView = useTemplateRef<InstanceType<typeof ComputersViewType>>("computersView")
function pairComputer() {
  return visit("computers", instance => instance?.pair(), computersView)
}
const connectionsView = useTemplateRef<InstanceType<typeof ConnectionsViewType>>("connectionsView")
function shortcut<T>(view: View, label: string, icon: string, action?: (instance?: T) => void, target?: Ref<T | null | undefined>) {
  return { view, label, icon, onSelect: () => action ? visit(view, action, target) : go(view) }
}
const activity = computed(() => organization.value ? [] : [
  shortcut("usage", "Usage", "i-lucide-chart-no-axes-column"),
  shortcut("history", "Logs", "i-lucide-scroll-text"),
  shortcut("scripts", "Scripts", "i-mingcute-terminal-box-line"),
  shortcut("guide", "Docs", "i-lucide-book-open-text"),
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
const DOCTOR_POLL_WINDOW_MS = 90_000
const DOCTOR_POLL_MS = 4000
const WORKSPACE_POLL_MS = 20_000
const visible = useDocumentVisibility()
const doctorTick = ref(0)
let doctorTimer: ReturnType<typeof setTimeout> | undefined
function clearDoctorTimer() {
  if (doctorTimer === undefined) return
  clearTimeout(doctorTimer)
  doctorTimer = undefined
}
const doctorDeadline = computed(() => {
  void doctorTick.value
  if (view.value !== "doctor") return null
  const at = Date.now()
  let earliest: number | null = null
  for (const machine of workspace.value?.machines ?? []) {
    if (!machine.doctor || machine.doctor.result) continue
    const expiresAt = machine.doctor.requestedAt + DOCTOR_POLL_WINDOW_MS
    if (expiresAt > at && (earliest === null || expiresAt < earliest)) earliest = expiresAt
  }
  return earliest
})
const checking = computed(() => doctorDeadline.value !== null)
watch([doctorDeadline, doctorTick], ([deadline]) => {
  clearDoctorTimer()
  if (import.meta.server || deadline === null) return
  doctorTimer = setTimeout(() => {
    doctorTimer = undefined
    doctorTick.value++
  }, Math.max(1, deadline - Date.now()))
}, { immediate: true })
onScopeDispose(clearDoctorTimer)

const pollIntervalMs = computed(() => checking.value ? DOCTOR_POLL_MS : WORKSPACE_POLL_MS)
const canPollWorkspace = computed(() => visible.value === "visible" && Boolean(workspaceId.value) && !organization.value)
function pollWorkspace() {
  if (!canPollWorkspace.value || detailStatus.value === "pending") return
  lastWorkspaceRefresh = Date.now()
  void refresh()
}
const workspacePoll = useIntervalFn(pollWorkspace, pollIntervalMs, { immediate: false })
watch(visible, (state, prev) => {
  if (state !== "visible" || prev !== "hidden") return
  if (doctorDeadline.value !== null && Date.now() >= doctorDeadline.value) doctorTick.value++
  if (canPollWorkspace.value && Date.now() - lastWorkspaceRefresh >= pollIntervalMs.value) pollWorkspace()
})
watch(canPollWorkspace, (active) => {
  if (active && !import.meta.server) workspacePoll.resume()
  else workspacePoll.pause()
}, { immediate: true })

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
const profile = { label: "Account", icon: "i-mingcute-user-3-line", onSelect: () => emit("account", "Profile") }
const settings = { label: "Settings", icon: "i-mingcute-settings-2-line", onSelect: () => emit("account") }
const workspaceItems = computed(() => [
  [
    { label: "Private", type: "label" as const },
    ...workspaces.value.map((w) => ({
      label: w.name,
      image: w.logo,
      icon: w.personal ? "i-mingcute-home-3-line" : "i-mingcute-briefcase-line",
      checked: !organization.value && w.id === workspaceId.value,
      type: "checkbox" as const,
      onUpdateChecked: () => go("home", w.id),
    })),
    ...(current.value && !organization.value ? [editWorkspace] : []),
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
const { data: session } = useEveryplaceSession()
const onlineServices = computed(() => session.value?.services
  ? [{ label: "Online services", icon: "i-lucide-globe", onSelect: () => navigateTo("/services", { external: true }) }]
  : [])
const createActions = [
  shortcut("add-skill", "Add a skill", "i-lucide-plus"),
  { view: "computers" as const, label: "Add computer", icon: "i-lucide-plus", onSelect: pairComputer },
  shortcut("connections", "Add connection", "i-lucide-plus", view => view?.browseApps(), connectionsView),
  shortcut("scripts", "New script", "i-lucide-plus", view => view?.create(), itemsView),
  shortcut("instructions", "New instructions", "i-lucide-plus", view => view?.create(), itemsView),
].filter(permitted)
const personalActions = computed(() => [
  ...createActions,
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
  profile,
  settings,
  ...onlineServices.value,
  theme.value,
  changelog.value,
  docs,
])
const accountMenu = computed(() => [
  [
    profile,
    settings,
    ...onlineServices.value,
    ...activity.value.filter(link => link.view !== "guide"),
    ...(!organization.value && props.user.views.includes("webhooks") ? [shortcut("webhooks", "Webhooks", "i-lucide-webhook")] : []),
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
    <div ref="railMotionRoot" class="contents" @pointerover="ensureRailMotion" @focusin="ensureRailMotion">
    <PrimitiveRail
      v-model:open="sidebarOpen"
      :drawer="!desktop"
      :label="desktop ? 'Main' : 'Everyplace'"
      close-label="Close sidebar"
      class="everyplace-rail"
      :class="{ 'rail-pinned': desktop && pinned }"
      @pointerenter="ensureRailMotion"
    >
      <template #header="{ expanded }">
        <div class="flex items-center">
          <LazyUiDropdownMenu v-if="current && workspaceMenuMounted" :default-open="true" :take-focus="menuOpenedByKeys" :items="workspaceItems" @update:open="$event && refreshList()" :content="{ align: 'start', side: 'bottom' }">
            <template #default="{ trigger }">
              <PrimitiveRailItem v-bind="trigger" @pointerdown.stop :label="title" :aria-label="`Switch profile or organization, ${title}`">
                <UiIcon v-if="organization" name="i-lucide-building-2" />
                <UiAvatar v-else-if="current.logo" :src="current.logo" :alt="current.name" size="sm" class="rounded-lg!" />
                <span v-else class="grid size-7 shrink-0 place-items-center rounded-lg bg-inverted text-inverted">
                  <UiIcon :name="current.personal ? 'i-mingcute-home-3-line' : 'i-mingcute-briefcase-line'" />
                </span>
                <span v-if="invitations.length" class="absolute ml-5 -mt-5 size-2 rounded-full bg-action" aria-label="Pending invitations" />
                <template #label>
                  <span class="flex items-center gap-2 ps-2">
                    <span class="min-w-0 flex-1">
                      <span class="block truncate font-semibold text-default">{{ title }}</span>
                      <span v-if="selectedComputer" class="block truncate text-xs text-muted">{{ selectedComputer.name }}</span>
                    </span>
                    <UiIcon name="i-lucide-chevrons-up-down" class="shrink-0 text-muted" />
                  </span>
                </template>
              </PrimitiveRailItem>
            </template>
            <template #footer>
              <ComputerMenu v-if="workspace?.machines.length" :workspace="workspace" :desktop="desktop" />
            </template>
          </LazyUiDropdownMenu>
          <PrimitiveRailItem
            v-else-if="current"
            aria-haspopup="menu"
            aria-expanded="false"
            :label="title"
            :aria-label="`Switch profile or organization, ${title}`"
            @pointerdown.stop
            @pointerenter="preloadDropdown()"
            @focus="preloadDropdown()"
            @click="openWorkspaceMenu()"
            @keydown="onMenuTriggerKeydown($event, openWorkspaceMenu)"
          >
            <UiIcon v-if="organization" name="i-lucide-building-2" />
            <UiAvatar v-else-if="current.logo" :src="current.logo" :alt="current.name" size="sm" class="rounded-lg!" />
            <span v-else class="grid size-7 shrink-0 place-items-center rounded-lg bg-inverted text-inverted">
              <UiIcon :name="current.personal ? 'i-mingcute-home-3-line' : 'i-mingcute-briefcase-line'" />
            </span>
            <span v-if="invitations.length" class="absolute ml-5 -mt-5 size-2 rounded-full bg-action" aria-label="Pending invitations" />
            <template #label>
              <span class="flex items-center gap-2 ps-2">
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-semibold text-default">{{ title }}</span>
                  <span v-if="selectedComputer" class="block truncate text-xs text-muted">{{ selectedComputer.name }}</span>
                </span>
                <UiIcon name="i-lucide-chevrons-up-down" class="shrink-0 text-muted" />
              </span>
            </template>
          </PrimitiveRailItem>
          <UiButton v-if="desktop && (expanded || pinned)" size="sm" variant="ghost" class="shrink-0"
            :aria-label="pinned ? 'Unpin sidebar' : 'Pin sidebar'" :icon="pinned ? 'i-lucide-panel-left-close' : 'i-lucide-pin'" @click="togglePin" />
        </div>
      </template>
      <PrimitiveRailItem ref="railSearch" label="Search" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" @click="openSearch">
        <UiIcon name="i-lucide-search" />
        <template #label><span class="flex items-center">Search<kbd class="everyplace-kbd pointer-coarse:hidden">{{ mac ? "⌘K" : "Ctrl K" }}</kbd></span></template>
      </PrimitiveRailItem>
      <PrimitiveRailGroup v-if="organization">
        <PrimitiveRailItem v-for="link in organizationLinks" :key="link.label" :current="link.label === section" :label="link.label" @click="link.onSelect()">
          <UiIcon :name="link.icon" />
        </PrimitiveRailItem>
      </PrimitiveRailGroup>
      <PrimitiveRailGroup v-for="(group, index) in privateGroups" v-show="!index || more" :key="index">
        <div v-for="link in group" :key="link.view" class="group relative">
          <PrimitiveRailItem :current="activeSection === link.view" :label="link.label">
            <UiIcon :name="link.icon" />
            <template v-if="!desktop && link.count" #label>
              <span class="flex items-center gap-2">{{ link.label }}<span class="everyplace-count">{{ link.count }}</span></span>
            </template>
            <template #render="{ props: attrs, children }">
              <a v-bind="attrs" :href="href(link.view)" @click.exact.prevent="go(link.view)"><component :is="() => children" /></a>
            </template>
          </PrimitiveRailItem>
          <UiButton v-if="index || pinnedViews.includes(link.view)" :id="'pin-' + link.view" variant="ghost" size="sm"
            class="rail-shortcut absolute! top-1/2 right-0 -translate-y-1/2 pointer-fine:opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            :icon="index ? 'i-lucide-pin' : 'i-lucide-pin-off'" :aria-label="(index ? 'Pin ' : 'Unpin ') + link.label" @click.stop="toggleShortcut(link.view)" />
        </div>
        <PrimitiveRailItem v-if="!index" label="More" :aria-expanded="more" @click.stop="more = !more">
          <UiIcon name="i-lucide-ellipsis" />
          <template #label><span class="flex items-center justify-between">More<UiIcon :name="more ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'" /></span></template>
        </PrimitiveRailItem>
      </PrimitiveRailGroup>
      <template #footer="{ expanded }">
        <div v-if="more && (expanded || pinned) && activity.length" class="flex justify-between border-t border-default pt-2">
          <LazyUiTooltip v-for="link in activity" :key="link.view" v-slot="{ trigger }" :text="link.label">
            <UiButton v-bind="trigger" class="size-9 shrink-0 pointer-coarse:size-11" variant="ghost" :icon="link.icon" :aria-label="link.label"
              :aria-current="link.view === view ? 'page' : undefined" @click="link.onSelect()" />
          </LazyUiTooltip>
        </div>
        <PrimitiveRailItem v-if="!desktop" :label="changelog.label" aria-haspopup="dialog" @click="changelog.onSelect">
          <UiIcon :name="changelog.icon" />
          <span v-if="unread" class="absolute ml-5 -mt-5 size-1.5 rounded-full bg-action" />
        </PrimitiveRailItem>
        <PrimitiveRailItem v-if="updateReady" label="Update ready" aria-haspopup="dialog" @click="confirmUpdate()">
          <UiIcon name="i-mingcute-refresh-2-line" />
        </PrimitiveRailItem>
        <LazyUiDropdownMenu v-if="accountMenuMounted" :default-open="true" :take-focus="menuOpenedByKeys" :items="accountMenu" :content="{ align: 'start', side: 'top' }">
          <template #default="{ trigger }">
            <PrimitiveRailItem v-bind="trigger" @pointerdown.stop :label="`Account and settings, ${user.name}`">
              <UiAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" class="ring-1 ring-default" />
              <template #label>
                <span class="flex items-center gap-2 ps-2">
                  <span class="min-w-0 flex-1">
                    <span class="block truncate font-medium text-default">{{ user.name }}</span>
                    <span class="block truncate text-xs text-muted">{{ user.email }}</span>
                  </span>
                  <UiIcon name="i-lucide-ellipsis" class="shrink-0 text-muted" />
                </span>
              </template>
              <span v-if="desktop && unread" class="absolute ml-5 -mt-5 size-1.5 rounded-full bg-action" />
            </PrimitiveRailItem>
          </template>
        </LazyUiDropdownMenu>
        <PrimitiveRailItem
          v-else
          aria-haspopup="menu"
          aria-expanded="false"
          :label="`Account and settings, ${user.name}`"
          @pointerdown.stop
          @pointerenter="preloadDropdown()"
          @focus="preloadDropdown()"
          @click="openAccountMenu()"
          @keydown="onMenuTriggerKeydown($event, openAccountMenu)"
        >
          <UiAvatar :src="user.image ?? undefined" :alt="user.name" size="sm" class="ring-1 ring-default" />
          <template #label>
            <span class="flex items-center gap-2 ps-2">
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium text-default">{{ user.name }}</span>
                <span class="block truncate text-xs text-muted">{{ user.email }}</span>
              </span>
              <UiIcon name="i-lucide-ellipsis" class="shrink-0 text-muted" />
            </span>
          </template>
          <span v-if="desktop && unread" class="absolute ml-5 -mt-5 size-1.5 rounded-full bg-action" />
        </PrimitiveRailItem>
      </template>
    </PrimitiveRail>
    </div>

    <main ref="main" tabindex="-1" class="min-w-0 flex-1 overflow-y-auto">
      <ComputersView
        v-if="computers && workspace" ref="computersView" :key="workspace.id" :workspace="workspace" :refresh="refresh"
        :machine-id="typeof route.query.item === 'string' ? route.query.item : undefined"
        :linked-machine-id="linkedMachineId"
        @home="followBreadcrumb('home')"
      >
        <UiButton
          ref="openMenu" class="-ml-3 min-h-11 min-w-11" icon="i-lucide-panel-left" variant="ghost"
          aria-label="Open sidebar" aria-haspopup="dialog" :aria-expanded="sidebarOpen" @click="sidebarOpen = true"
        />
      </ComputersView>
      <div
        v-else
        :class="view === 'teleproxy'
          ? 'flex h-full flex-col'
          : ['mx-auto flex min-h-full w-full flex-col px-5 pt-2 pb-10', explorer ? 'max-w-4xl lg:h-full lg:max-w-none lg:p-0' : 'max-w-(--breakpoint-2xl) lg:px-10 lg:py-8']"
      >
        <div class="mb-3 flex items-center gap-2" :class="{ 'lg:hidden': explorer || ['home', 'plugins', 'guide', 'teleproxy'].includes(view), 'px-5 pt-2': view === 'teleproxy' }">
          <UiButton
            ref="openMenu"
            class="-ml-3 min-h-11 min-w-11 lg:hidden"
            icon="i-mingcute-layout-leftbar-open-line"
            variant="ghost"
            aria-label="Open sidebar"
            aria-haspopup="dialog"
            :aria-expanded="sidebarOpen"
            @click="sidebarOpen = true"
          />
          <nav v-if="!['home', 'workflows', 'plugins', 'guide'].includes(view) && current" class="flex min-w-0 items-center gap-1.5 text-sm text-dimmed" aria-label="Breadcrumb">
            <button type="button" class="truncate hover:text-default" @click="followBreadcrumb('home')">{{ current.name }}</button>
            <template v-if="activeSection === 'plugins'">
              <UiIcon name="i-mingcute-right-line" />
              <button type="button" class="hover:text-default" @click="followBreadcrumb('plugins')">Library</button>
            </template>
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
        <LoadError v-else-if="error" title="Library unavailable" label="Retry library" @retry="refresh()" />
        <p v-else-if="!workspace && workspaceId" role="status" class="text-sm text-muted">Loading library…</p>
        <LoadError v-else-if="!workspace" title="Couldn’t load your account" @retry="refreshList()" />
        <template v-else>
          <LazyServicesPrompt v-if="session?.services && view === 'home' && !workflow" class="mx-auto mb-8 w-full max-w-2xl" />
          <GuidedSkill v-if="guided || workflow" :workflow="workflow" :key="workspace.id + view" :workspace="workspace" :welcome="view === 'home'"
            :catalog="catalog" :catalog-status="catalogStatus" :inventory="inventory"
            @load-catalog="loadCatalog()" @refresh="refresh" @exit="exitGuide"
            @pair="pairComputer"
            @created="workflow ? exitGuide() : replaceWithCreatedSkill(router, workspace.id, $event)" />
          <HomeView v-else-if="view === 'home'" @start="startWorkflow" :key="`h-${workspace.id}`" :workspace="workspace" :views="user.views" @go="go" @computer="openComputer" @sessions="openSessions" @actions="openActions" @account="openAccount" @refresh="refresh" />
          <WorkflowsView v-else-if="view === 'workflows'" :key="workspace.id" :workspace="workspace" @start="startWorkflow" />
          <Guide v-else-if="view === 'guide'" embedded />
          <PluginsView v-else-if="view === 'plugins'" :key="workspace.id" :workspace="workspace" :views="user.views"
            :catalog="catalog" :catalog-status="catalogStatus" @load-catalog="loadCatalog()" @refresh="refresh"
            @add="next => createActions.find(action => action.view === next)?.onSelect()" />
          <SkillsView
            v-else-if="view === 'skills' || view === 'add-skill'"
            :key="`s-${workspace.id}-${itemTargetKey}`"
            ref="skillsView"
            :workspace="workspace"
            :item-id="itemId"
            :adding="view === 'add-skill'"
            :hydrate-item="hydrateItem"
            @go="go"
            @created="skillCreated"
            @hydrated="applyHydratedItem"
            @refresh="refresh"
          />
          <ConnectionsView
            v-else-if="view === 'connections'" ref="connectionsView"
            :key="`c-${workspace.id}-${itemTargetKey}`"
            :workspace="workspace"
            :catalog="catalog"
            :catalog-status="catalogStatus"
            :item-id="itemId"
            :linked-app-id="linkedAppId"
            :request="connectionRequest"
            @handled="connectionRequest = undefined"
            @load-catalog="loadCatalog()"
            @refresh="refresh"
          />
          <ItemsView
            v-else-if="view === 'scripts' || view === 'instructions'" ref="itemsView"
            :key="`${view}-${workspace.id}-${itemTargetKey}`"
            :kind="view === 'scripts' ? 'script' : 'instruction'"
            :workspace="workspace"
            :item-id="itemId"
            :hydrate-item="hydrateItem"
            @hydrated="applyHydratedItem"
            @refresh="refresh"
          />
          <ModelsView v-else-if="view === 'models'" :key="workspace.id" :workspace="workspace" :refresh="refresh" />
          <TeleproxyView ref="teleproxyView" v-else-if="view === 'teleproxy'" :key="workspace.id" :workspace="workspace" :refresh="refresh" @computers="go('computers')" />
          <WebhooksView v-else-if="view === 'webhooks'" :key="workspace.id" :workspace="workspace" />
          <TasksView v-else-if="view === 'tasks'" :key="workspace.id" :workspace="workspace" />
          <UsageView v-else-if="view === 'usage'" :key="workspace.id" :workspace="workspace" @refresh="refresh()" />
          <HistoryView v-else-if="view === 'history'" @sessions="openSessions" :key="workspace.id" :workspace="workspace" :teleproxy="user.views.includes('teleproxy')" />
          <DoctorView v-else-if="view === 'doctor'" :key="`d-${workspace.id}`" :workspace="workspace" :refresh="refresh" @go="go" />
          <ClientOnly v-else-if="view === 'link'"><LinkView /></ClientOnly>
          <FeedbackView v-else :workspace="workspace" />
        </template>
      </div>
    </main>

    <WorkspaceSettings v-if="editingWorkspace && current" :key="current.id" :workspace="current" :agent-access="workspace?.agentAccess" :share-sessions="workspace?.shareSessions" :agent-memory="workspace?.agentMemory" @close="editingWorkspace = false" @saved="workspaceSaved" @access="refresh()" />
    <Changelog v-if="changelogMounted" v-model:open="changelogOpen" />
    <span class="sr-only" role="status">{{ updateReady ? "A new version of Everyplace is available." : "" }}</span>
    <CommandPalette
      v-if="searchMounted"
      v-model:open="searchOpen" :workspace="workspace" :pages="organization ? [] : searchPages" :actions="searchActions" :rows="rows" :catalog="catalog" :catalog-status="catalogStatus"
      @select="openTarget" @load-catalog="loadCatalog()" @restore-focus="restoreSearchFocus"
    />
    <OrganizationDialog v-if="dialog && current && user.emailVerified" :key="current.id" :dialog="dialog" :workspace="current" @close="dialog = undefined" @joined="joined" />
    <LazyUiModal v-if="organizationAccessOpen" v-model:open="organizationAccessOpen" title="Verify your email" description="Creating an organization, accepting invitations and using the Organization CLI require a verified email.">
      <template #body>
        <div v-if="verificationProviders" class="space-y-4 text-sm">
          <p>In Settings, connect {{ verificationProviders }} using the same verified email as your Everyplace account. Then sign out and sign back in with that provider.</p>
          <UiButton label="Open Settings" @click="organizationAccessOpen = false; emit('account')" />
        </div>
        <p v-else class="text-sm">Email verification is not configured on this deployment. Organizations are unavailable to accounts with unverified emails.</p>
      </template>
    </LazyUiModal>
  </div>
</template>
