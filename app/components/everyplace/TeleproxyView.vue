<script setup lang="ts">
import LoadError from "./LoadError.vue"
import { formatTimeAgo, useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { computersUsingAlias } from "../../../shared/account-selection"
import { currentLimitingQuota, limitingQuota, quotaStale, remainingTime, savedResets, type ProxyAccount } from "../../../shared/teleproxy-quota"
import { formatPercent } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../../../shared/workspace"
import { accountStates, visibleLimit } from "../../utils/quota-window"
import QuotaForecast from "./QuotaForecast.vue"

const TeleproxyActivity = defineAsyncComponent(() => import("./TeleproxyActivity.vue"))
const TeleproxyHistory = defineAsyncComponent(() => import("./TeleproxyHistory.vue"))
const TeleproxyLimits = defineAsyncComponent(() => import("./TeleproxyLimits.vue"))
const TeleproxySettings = defineAsyncComponent(() => import("./TeleproxySettings.vue"))
const EMPTY_STRINGS: string[] = []
const EMPTY_ACCOUNTS: ProxyAccount[] = []

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
defineEmits<{ computers: [] }>()
const providers = {
  codex: { label: "Codex", icon: "i-simple-icons-openai" },
  claude: { label: "Claude Code", icon: "i-simple-icons-claude" },
  anthropic: { label: "Anthropic API", icon: "i-simple-icons-anthropic" },
  antigravity: { label: "Antigravity", icon: "i-simple-icons-google" },
}
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const path = `/api/workspaces/${props.workspace.id}/teleproxy` as const
const { data, error, status, refresh: reload } = useFetch(path, { server: false, deep: false, watch: [() => primary.value?.id] })
const loading = computed(() => status.value === "idle" || status.value === "pending")
const report = computed(() => data.value?.report?.machineId === primary.value?.id ? data.value?.report : null)
let lastAccountsKey = ""
const accounts = computed<ProxyAccount[]>((previous) => {
  const current = report.value
  if (!current) {
    lastAccountsKey = ""
    return EMPTY_ACCOUNTS
  }
  const key = current.snapshot ? `${current.machineId}\0${current.snapshot}` : ""
  if (key && key === lastAccountsKey && previous) return previous
  lastAccountsKey = key
  return current.accounts
})
const clock = useClock(60_000)
// Polls can cross the reset cutoff between shared clock ticks.
const now = ref(Date.now())
watch([clock, data], () => { now.value = Date.now() })
const checked = computed(() => formatTimeAgo(new Date(report.value?.updatedAt ?? 0), {}, new Date(now.value)))
const reset = computed(() => report.value?.reset)
const pending = computed(() => reset.value && now.value - reset.value.requestedAt < 180_000 &&
  (reset.value.state === "queued" || reset.value.state === "running"))
const visibility = useDocumentVisibility()
const pollIntervalMs = computed(() => pending.value ? 3000 : 30_000)
const canPoll = computed(() => Boolean(primary.value) && visibility.value === "visible")
let lastPollAt = Date.now()
watch(data, () => { lastPollAt = Date.now() })
function pollReload() {
  if (!canPoll.value || status.value === "pending") return
  lastPollAt = Date.now()
  void reload({ dedupe: "defer" })
}
const poll = useIntervalFn(pollReload, pollIntervalMs, { immediate: false })
watch(visibility, (state, prev) => {
  if (state === "visible" && prev === "hidden" && primary.value) {
    now.value = Date.now()
    if (Date.now() - lastPollAt >= pollIntervalMs.value) pollReload()
  }
})
watch(canPoll, (active) => {
  if (active && !import.meta.server) poll.resume()
  else poll.pause()
}, { immediate: true })

const page = ref<"All accounts" | "Usage" | "History">("All accounts")
const table = ref(false)
const filter = ref("")
const search = ref("")
const selected = ref("")
const peek = ref("")
const settings = ref(false)
const desktop = ref(false)
const release = "https://github.com/words-with-agents/everyplace/releases/latest"
const installers = [
  { label: "Mac with Apple silicon", file: "Everyplace-mac-arm64.dmg" },
  { label: "Mac with Intel", file: "Everyplace-mac-x64.dmg" },
  { label: "Windows x64", file: "Everyplace-win-x64.exe" },
]
const menu = ref(false)
const reportedLimitById = computed(() => new Map(accounts.value.map(a => [a.id, limitingQuota(a)])))
const limitingById = computed(() => {
  const at = now.value
  return new Map(accounts.value.map(a => {
    const limit = reportedLimitById.value.get(a.id)
    return [a.id, limit?.renews != null && limit.renews <= at ? currentLimitingQuota(a, at) : limit]
  }))
})
const aliasMatchesById = computed(() => {
  const machines = props.workspace.machines
  return new Map(accounts.value.map(a => [a.id, computersUsingAlias(machines, a.provider, a.name)]))
})
const staleById = computed(() => {
  const at = now.value
  return new Map(accounts.value.map(a => [a.id, quotaStale(a, at)]))
})
const blockedModelById = computed(() => {
  const at = now.value
  return new Map(accounts.value.map(a => [a.id, a.models.find(m => m.left === 0 && (m.renews === null || m.renews > at))]))
})
const stateById = computed(() => {
  const staleMap = staleById.value
  const limitMap = limitingById.value
  const map = new Map<string, string>()
  for (const a of accounts.value) {
    if (a.state !== "ready") {
      map.set(a.id, accountStates[a.state])
      continue
    }
    if (staleMap.get(a.id)) {
      map.set(a.id, "Out of date")
      continue
    }
    const limit = limitMap.get(a.id) ?? null
    if (!limit && reportedLimitById.value.get(a.id) && !blockedModelById.value.get(a.id)) {
      map.set(a.id, "Updating")
      continue
    }
    if (a.provider !== "antigravity" && limit?.left === 0) {
      map.set(a.id, limit === a.week ? "Weekly limit" : "5h limit")
      continue
    }
    const blocked = blockedModelById.value.get(a.id)
    map.set(a.id, blocked ? blocked.name + " limited" : accountStates.ready)
  }
  return map
})
const resetsById = computed(() => {
  const at = now.value
  return new Map(accounts.value.map(a => [a.id, savedResets(a, at)]))
})
const detail = computed(() => accounts.value.find(a => a.id === selected.value))
const detailResets = computed(() => detail.value ? resetsById.value.get(detail.value.id) ?? null : null)
const limits = computed(() => accounts.value.find(a => a.id === peek.value))
const groups = computed(() => Object.entries(providers).map(([id, provider]) => ({
  ...provider,
  rows: accounts.value.filter(a => a.provider === id).map(a => ({
    a,
    // Read the clock during render so polls keep the same groups until the snapshot changes.
    get quota() {
      const limit = limitingById.value.get(a.id) ?? null
      return visibleLimit(a, limit, now.value) ? limit : null
    },
  })),
})).filter(group => group.rows.length))
const visible = computed(() => accounts.value.filter(a => (!filter.value || a.provider === filter.value)
  && a.name.toLowerCase().includes(search.value.trim().toLowerCase())))
const visibleRows = computed(() => visible.value.map(a => ({ a, resets: resetsById.value.get(a.id) ?? null })))
const confirmation = ref<{ account: ProxyAccount; snapshot: string }>()
const busy = ref(false)
const toast = useToast()
const aliasMatches = (a: ProxyAccount) => aliasMatchesById.value.get(a.id) ?? EMPTY_STRINGS
const resetWindowOpen = computed(() => Boolean(report.value && now.value - report.value.updatedAt < 240_000 && !reset.value && !error.value))
const canReset = (a: ProxyAccount) => a.eligible && (resetsById.value.get(a.id)?.count ?? 0) > 0 && resetWindowOpen.value
const state = (a: ProxyAccount) => stateById.value.get(a.id) ?? accountStates[a.state]
function open(id = "") {
  selected.value = id
  peek.value = ""
  menu.value = false
}
defineExpose({ open })
watch(() => primary.value?.id, () => {
  open()
  confirmation.value = undefined
  filter.value = search.value = ""
})
async function applyReset() {
  const request = confirmation.value
  if (!request || busy.value) return
  busy.value = true
  try {
    await $fetch(path, { method: "POST", body: { snapshot: request.snapshot, account: request.account.id } })
  } catch {
    toast.add({ title: "Couldn't confirm the reset. Check the latest report before trying again.", color: "error" })
  } finally {
    confirmation.value = undefined
    await reload()
    busy.value = false
  }
}
</script>

<template>
  <div class="flex min-h-0 flex-1 text-sm tabular-nums">
    <aside class="explorer-list min-h-0 w-full flex-col border-r border-default bg-(--sidebar) md:flex md:w-64 md:shrink-0" :class="menu ? 'flex' : 'hidden'" aria-label="Teleproxy accounts" @keydown.esc="menu = false">
      <div class="explorer-bar shrink-0 px-4 font-semibold">
        <span class="truncate font-normal">{{ workspace.name }}</span>
        <span aria-hidden="true" class="font-normal text-dimmed">/</span> Teleproxy
        <UiButton class="ml-auto md:hidden" icon="i-lucide-x" aria-label="Close accounts" variant="ghost" @click="menu = false" />
      </div>
      <nav class="min-h-0 flex-1 overflow-y-auto p-2" aria-label="Teleproxy">
        <button v-for="name in (['All accounts', 'Usage', 'History'] as const)" :key="name" class="everyplace-nav" :aria-current="!detail && page === name ? 'page' : undefined" @click="page = name; open()">
          <UiIcon :name="name === 'Usage' ? 'i-lucide-chart-no-axes-column' : name === 'History' ? 'i-lucide-history' : 'i-lucide-list'" />
          {{ name }} <span v-if="name === 'All accounts'" class="everyplace-count">{{ accounts.length }}</span>
        </button>
        <details v-for="g in groups" :key="g.label" open class="mt-4">
          <summary class="flex cursor-pointer items-center gap-1.5 px-2 py-2 text-xs font-medium text-muted">
            <UiIcon :name="g.icon" /> {{ g.label }}
            <template v-if="g.rows.some(row => row.quota)">
              <span class="ml-auto text-xs">Left</span>
              <span class="w-16 text-right text-xs">Renews in</span>
            </template>
          </summary>
          <div class="ml-3 border-l border-default pl-1">
            <div v-for="{ a, quota } in g.rows" :key="a.id" class="flex items-center rounded-md hover:bg-accented" :class="detail?.id === a.id && 'bg-accented'">
              <button class="min-h-10 min-w-0 flex-1 truncate px-2 text-left text-sm" :title="a.name" :aria-current="detail?.id === a.id ? 'page' : undefined" @click="open(a.id)">
                {{ a.name }}
                <span v-if="aliasMatches(a).length" class="block truncate text-xs text-muted">Same alias selected on {{ aliasMatches(a).join(', ') }}</span>
                <span v-if="blockedModelById.get(a.id)" class="block truncate text-xs text-warning">{{ state(a) }}</span>
              </button>
              <button v-if="quota" class="flex min-h-10 items-center gap-1.5 rounded-md px-2 text-right text-xs hover:bg-accented" :class="quota.left === 0 && 'font-medium text-warning'" :aria-label="`${a.name}, ${a.provider === 'antigravity' ? 'model group' : quota === a.week ? 'weekly' : '5-hour'} limit, ${quota.left}% left, view limits`" @click="peek = a.id">
                <span class="w-9">{{ formatPercent(quota.left / 100) }}
                  <span class="mt-0.5 block h-0.5 overflow-hidden rounded-full bg-accented"><span class="block h-full bg-success" :style="{ width: quota.left + '%' }" /></span>
                </span>
                <span class="w-16">{{ remainingTime(quota.renews, now) }}</span>
              </button>
              <span v-else class="pr-2 text-xs text-muted">{{ state(a) }}</span>
            </div>
          </div>
        </details>
      </nav>
      <button class="flex min-h-11 items-center gap-3 px-4 text-left hover:bg-accented" @click="desktop = true">
        <UiIcon name="i-lucide-download" />
        Get desktop app
      </button>
      <button class="flex items-center gap-3 p-4 text-left hover:bg-accented" @click="settings = true">
        <UiIcon name="i-lucide-settings" />
        <span class="min-w-0">Teleproxy settings<span class="block truncate text-xs text-muted">{{ primary ? 'Server · ' + primary.name : 'Choose a server' }}</span></span>
      </button>
    </aside>

    <div class="min-w-0 flex-1 flex-col md:flex" :class="menu ? 'hidden' : 'flex'">
      <header class="flex min-h-(--explorer-bar-height) shrink-0 items-center gap-2 border-b border-default px-4 lg:px-7">
        <UiButton class="md:hidden" icon="i-lucide-panel-left" aria-label="Show accounts" variant="ghost" @click="menu = true" />
        <UiButton v-if="detail" variant="ghost" icon="i-lucide-arrow-left" :aria-label="`Back to ${page}`" @click="open()" />
        <h1 class="min-w-0 flex-1 truncate text-lg font-semibold">{{ detail?.name ?? page }}</h1>
        <span v-if="report" class="hidden text-xs text-muted sm:inline">Reported {{ checked }}</span>
        <UiButton v-if="!error" icon="i-lucide-refresh-cw" variant="ghost" aria-label="Reload report" :loading="loading" @click="reload()" />
        <UiButton v-if="primary" icon="i-lucide-plus" aria-label="Add account" size="sm" variant="outline" @click="settings = true">
          <span class="hidden sm:inline">Add account</span>
        </UiButton>
      </header>
      <div :key="detail?.id ?? page" class="min-h-0 flex-1 space-y-6 overflow-auto p-4 lg:p-7">
        <TeleproxyHistory v-if="!detail && page === 'History'" :accounts="accounts" :primary-machine-id="workspace.primaryMachineId" :primary="primary?.name" />
        <LoadError v-else-if="error" title="Teleproxy report unavailable" label="Reload report" :loading="loading" @retry="reload()" />
        <p v-else-if="!data && loading" role="status">Loading accounts…</p>
        <div v-else-if="!accounts.length" class="everyplace-empty">
          <h2 class="text-xl font-semibold">{{ !primary ? 'Choose your primary server' : report ? 'No accounts reported' : 'Waiting for the first report' }}</h2>
          <p class="text-muted">{{ primary ? 'Connect an account and run account reporting on ' + primary.name + '.' : 'Pair a computer and choose where Teleproxy runs.' }}</p>
          <UiButton label="Teleproxy settings" icon="i-lucide-settings" @click="settings = true" />
        </div>
        <template v-else>
          <p v-if="reset" role="status" class="text-muted">
            {{ reset.state === 'applied' ? 'Reset applied.' : reset.state === 'not_applied' ? 'Codex did not apply the reset.' : reset.state === 'unconfirmed' || now - reset.requestedAt > 180000 ? 'Reset unconfirmed. Check the account on the primary server before trying again.' : 'Waiting for the primary server to confirm the reset…' }}
          </p>
          <template v-if="detail">
            <p class="flex flex-wrap items-center gap-2 font-medium">
              <span>{{ providers[detail.provider].label }} · {{ state(detail) }}</span>
              <UiBadge v-if="aliasMatches(detail).length" class="max-w-full whitespace-normal">Same alias selected on {{ aliasMatches(detail).join(', ') }}</UiBadge>
            </p>
            <TeleproxyLimits v-if="reportedLimitById.get(detail.id) || detail.models.length" :account="detail" :now="now" />
            <div v-if="detailResets" class="space-y-1">
              <p class="flex items-center gap-3">
                <span>
                  {{ detailResets.count }}
                  {{ detailResets.kind
                    ? `${detailResets.kind} ${detailResets.count === 1 ? 'reset' : 'resets'}`
                    : detailResets.count === 1 ? 'saved reset' : 'saved resets' }}
                </span>
                <UiButton v-if="canReset(detail) && report" label="Use reset" size="sm" variant="outline" @click="confirmation = { account: detail, snapshot: report.snapshot }" />
              </p>
              <p v-if="detailResets.expiries.length" class="text-xs text-muted" :title="new Date(detailResets.expiries[0]!).toLocaleString()">
                {{ detailResets.count === 1 ? 'Expires' : 'Next expiry' }} in {{ remainingTime(detailResets.expiries[0]!, now) }}
                · {{ new Date(detailResets.expiries[0]!).toLocaleString() }}
              </p>
            </div>
            <TeleproxyActivity :accounts="[detail]" />
            <TeleproxyHistory :accounts="[detail]" :account="detail.id" :primary-machine-id="workspace.primaryMachineId" :primary="primary?.name" />
          </template>
          <template v-else>
            <div class="flex flex-wrap gap-2">
              <input v-model="search" type="search" placeholder="Search accounts" aria-label="Search accounts" class="min-w-0 flex-1 rounded-md sm:max-w-52 border border-default bg-default px-3 py-1.5" />
              <UiButton v-if="page === 'All accounts'" class="order-last sm:ml-auto" variant="ghost" :icon="table ? 'i-lucide-chart-line' : 'i-lucide-table'" :label="table ? 'View chart' : 'View as table'" @click="table = !table" />
              <select v-model="filter" aria-label="Provider" class="rounded-md border border-default bg-default px-2 py-1.5">
                <option value="">All providers</option>
                <option v-for="(provider, id) in providers" :key="id" :value="id">{{ provider.label }}</option>
              </select>
            </div>
            <p v-if="!visible.length" class="text-muted">No matching accounts.</p>
            <TeleproxyActivity v-else-if="page === 'Usage'" :accounts="visible" @select="open" />
            <QuotaForecast v-else-if="!table" :accounts="visible" :primary="workspace.primaryMachineId" :now="now" @select="open" />
            <div v-else class="@container divide-y divide-default">
              <div class="account-row hidden pb-3 text-xs text-muted @2xl:grid">
                <span>Account</span><span>5h left</span><span>Weekly left</span><span>Status</span><span>Resets</span>
              </div>
              <div v-for="{ a, resets } in visibleRows" :key="a.id" class="account-row grid grid-cols-2 items-center gap-y-3 py-4">
                <button class="col-span-2 flex min-w-0 items-center gap-3 text-left hover:underline @2xl:col-span-1" @click="open(a.id)">
                  <UiIcon :name="providers[a.provider].icon" class="size-5 shrink-0" />
                  <span class="min-w-0">
                    <strong class="block truncate font-medium">{{ a.name }}</strong>
                    <span class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      <span>{{ providers[a.provider].label }}</span>
                      <UiBadge v-if="aliasMatches(a).length" class="max-w-full whitespace-normal">Same alias selected on {{ aliasMatches(a).join(', ') }}</UiBadge>
                    </span>
                  </span>
                </button>
                <div v-for="key in (['session', 'week'] as const)" :key="key" class="text-xs">
                  <span class="mb-1 block text-muted @2xl:hidden">{{ key === 'week' ? 'Weekly' : '5h' }} left</span>
                  <button v-if="a[key] && visibleLimit(a, a[key], now)" class="w-11/12 max-w-28 text-left" @click="peek = a.id">
                    {{ formatPercent(a[key].left / 100) }} <span class="text-muted">· {{ remainingTime(a[key].renews, now) }}</span>
                    <span class="mt-1 block h-1 overflow-hidden rounded-full bg-accented"><span class="block h-full bg-success" :style="{ width: a[key].left + '%' }" /></span>
                  </button>
                  <span v-else>—</span>
                </div>
                <span class="text-xs" :class="state(a) !== 'Available' && 'text-muted'">{{ state(a) }}</span>
                <div v-if="resets" class="text-xs text-muted">
                  <UiButton v-if="canReset(a) && report" size="sm" variant="outline" :label="`Use · ${resets.count} left`" @click="confirmation = { account: a, snapshot: report.snapshot }" />
                  <span v-else>{{ resets.count }} {{ resets.kind ?? 'saved' }}</span>
                  <span v-if="resets.expiries.length" class="block" :title="new Date(resets.expiries[0]!).toLocaleString()">
                    {{ resets.count === 1 ? 'Expires' : 'Next' }} in {{ remainingTime(resets.expiries[0]!, now) }}
                  </span>
                </div>
                <span v-else class="text-xs text-muted">—</span>
              </div>
            </div>
          </template>
        </template>
      </div>
    </div>

    <LazyUiModal v-if="desktop" v-model:open="desktop" title="Everyplace Desktop" description="See remaining quotas, renewal times and saved resets in your Mac menu bar or Windows tray.">
      <template #body>
        <div class="divide-y divide-default text-sm">
          <a
            v-for="item in installers" :key="item.file" :href="release + '/download/' + item.file" rel="noreferrer"
            class="flex min-h-12 items-center gap-3 hover:underline"
          >
            <UiIcon name="i-lucide-download" />
            <span class="flex-1">{{ item.label }}</span>
            <span class="text-xs text-muted">{{ item.file.endsWith('.dmg') ? 'DMG' : 'EXE' }}</span>
          </a>
        </div>
        <p class="mt-4 text-sm">Connect with a read-only key from Teleproxy settings.</p>
        <p class="mt-2 text-xs text-muted">
          macOS builds aren’t notarized. The Windows installer is unsigned.
          <a :href="release" class="underline" target="_blank" rel="noopener noreferrer">Release notes and checksums</a>
        </p>
      </template>
    </LazyUiModal>
    <LazyUiModal v-if="settings" v-model:open="settings" title="Teleproxy settings" hide-description description="Choose a primary server, share quotas or add an account.">
      <template #body><TeleproxySettings v-if="settings" :accounts="accounts" :now="now" :has-reader="data?.hasReader" @reader-changed="reload()" :workspace="workspace" :refresh="refresh" @computers="$emit('computers')" /></template>
    </LazyUiModal>
    <LazyUiModal v-if="limits" :open="!!limits" :title="limits.name" :description="limits.provider === 'antigravity' ? 'The sidebar shows the lowest model group quota.' : 'The sidebar shows the lower of the 5-hour and weekly quotas.'" @update:open="peek = ''">
      <template #body><TeleproxyLimits :account="limits" :now="now" /></template>
      <template #footer><UiButton label="Open account" @click="open(limits.id)" /></template>
    </LazyUiModal>
    <LazyUiModal v-if="confirmation" :open="!!confirmation" title="Use one Codex reset?" description="The primary server will check that the account is still eligible." @update:open="confirmation = undefined">
      <template #body>
        <p>This spends one of {{ (resetsById.get(confirmation.account.id) ?? savedResets(confirmation.account, now))?.count }} saved resets for <strong>{{ confirmation.account.name }}</strong> on {{ primary?.name }}. You can't undo it.</p>
      </template>
      <template #footer>
        <UiButton variant="ghost" label="Cancel" @click="confirmation = undefined" />
        <UiButton label="Use one reset" :loading="busy" :disabled="confirmation.snapshot !== report?.snapshot || !canReset(confirmation.account)" @click="applyReset" />
      </template>
    </LazyUiModal>
  </div>
</template>

<style scoped>
@container (min-width: 42rem) {
  .account-row {
    grid-template-columns: minmax(0, 1.5fr) repeat(3, minmax(0, 1fr)) 7.5rem;
    column-gap: 1rem;
  }
}
</style>
