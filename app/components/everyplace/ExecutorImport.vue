<script setup lang="ts">
import { migrationGuidePath } from "../../utils/action-prompt"
import { useFileDialog } from "@vueuse/core"
import CopyPrompt from "./CopyPrompt.vue"
import { currentConnection } from "~/utils/connection-migration"
import { addImportItem, executorOrigin, ImportProfileError, importSource, importStatus, indexImportItems, legacySkillUpdate, reviewImport, reviewInventory } from "~/utils/executor-import"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: []; find: [slug: string] }>()
const inventory = shallowRef<ReturnType<typeof reviewInventory> & { version: number; profile: string }>()
const toast = useToast()
const accountLabels = {
  saved: "Saved in Executor",
  reconnect: "Sign in again",
  unavailable: "Account unavailable",
  credentials_rejected: "Sign-in rejected",
  forbidden: "Check permissions",
  upstream_unavailable: "Service unavailable",
  check_failed: "Check failed",
}
const open = ref(false)
const { open: choose, onChange } = useFileDialog({ accept: ".json,application/json", multiple: false, reset: true })
const failure = ref("")
const busy = ref(false)
type Entry = ReturnType<typeof reviewImport>["rows"][number] & {
  normalizedHref?: string
  update?: Pick<Item, "id" | "version">
}
const entries = shallowRef<Entry[]>([])
const profile = ref<string>()
const skipped = ref<number[]>([])
const pending = shallowRef<unknown>()
const origin = ref("")
const hydratedItems = shallowRef(new Map<string, Item>())
const itemCacheKey = (item: Pick<Item, "id" | "version">) => `${item.id}:${item.version}`
class HydrateImportError extends Error {}

async function hydrateCollidingItems(value: unknown, server = ""): Promise<ReturnType<typeof reviewImport> | undefined> {
  if (!Array.isArray(value)) return undefined
  const result = reviewImport(value, server, props.workspace.importProfile)
  if (result.selfHosted && !server) return result
  const rowKeys = new Set<string>()
  for (const row of result.rows) {
    if (row.kind === "skill" || row.kind === "instruction") rowKeys.add(`${row.kind}\0${row.name}`)
  }
  if (!rowKeys.size) return result
  const colliding = props.workspace.items.filter(item =>
    item.bodyDeferred
    && (item.kind === "skill" || item.kind === "instruction")
    && rowKeys.has(`${item.kind}\0${item.name}`)
    && !hydratedItems.value.has(itemCacheKey(item)),
  )
  if (!colliding.length) return result
  const workspaceId = props.workspace.id
  const next = new Map(hydratedItems.value)
  try {
    if (colliding.length > 12) {
      const full = await $fetch<WorkspaceDetail>(`/api/workspaces/${workspaceId}`, { query: { files: "paths" } })
      const byId = new Map(full.items.map(item => [item.id, item]))
      for (const item of colliding) {
        const fetched = byId.get(item.id)
        if (!fetched || fetched.id !== item.id || fetched.version !== item.version || fetched.bodyDeferred) throw new HydrateImportError("Incomplete item body")
        next.set(itemCacheKey(item), fetched)
      }
    } else {
      const queue = colliding.slice()
      const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
        while (queue.length) {
          const item = queue.shift()!
          const fetched = await $fetch<Item>(`/api/workspaces/${workspaceId}/items/${item.id}`)
          if (!fetched || fetched.id !== item.id || fetched.version !== item.version || fetched.bodyDeferred) throw new HydrateImportError("Incomplete item body")
          next.set(itemCacheKey(item), fetched)
        }
      })
      await Promise.all(workers)
    }
  } catch (error) {
    if (error instanceof HydrateImportError) throw error
    throw new HydrateImportError("Couldn't load existing library items to check for duplicates. Try again.")
  }
  hydratedItems.value = next
  return result
}

function review(value: unknown, server = "", parsed?: ReturnType<typeof reviewImport>) {
  if (!Array.isArray(value)) {
    const { importProfile, items, inventory: previous } = props.workspace
    inventory.value = { ...reviewInventory(value, importProfile, items), profile: importProfile, version: previous?.version ?? 0 }
    return
  }
  const result = parsed ?? reviewImport(value, server, props.workspace.importProfile)
  if (result.selfHosted && !server) {
    pending.value = value
    return
  }
  pending.value = undefined
  profile.value = result.profile
  const legacySkills = result.profile ? new Map<string, Item>() : undefined
  if (legacySkills) {
    for (const item of workspaceItems.value) {
      if (item.kind === "skill" && item.source === "file:skillrc-local" && !legacySkills.has(item.name)) {
        legacySkills.set(item.name, item)
      }
    }
  }
  entries.value = result.rows.map(row => ({
    ...row,
    normalizedHref: row.kind === "connection" && row.body && URL.canParse(row.body) ? new URL(row.body).href : undefined,
    update: legacySkills ? legacySkillUpdate(row, legacySkills, result.profile) : undefined,
  }))
  skipped.value = result.skipped
  if (!result.rows.length) failure.value = "No items could be imported. Check the file format and remove unsupported fields."
}

async function useServer() {
  const server = executorOrigin(origin.value)
  if (!server || busy.value) return
  failure.value = ""
  busy.value = true
  try {
    const parsed = await hydrateCollidingItems(pending.value, server)
    review(pending.value, server, parsed)
  } catch (error) {
    failure.value = error instanceof HydrateImportError
      ? "Couldn't load existing library items to check for duplicates. Try again."
      : "This server would create duplicate connections. Check the file and server address."
  } finally {
    busy.value = false
  }
}
const selected = ref<boolean[]>([])
let addedIndex = indexImportItems([])
const addedVersion = ref(0)
const source = "file:everyplace-executor.json"
const workspaceItems = computed(() => {
  if (!hydratedItems.value.size) return props.workspace.items
  return props.workspace.items.map(item => hydratedItems.value.get(itemCacheKey(item)) ?? item)
})
const reviewStale = computed(() => {
  if (!entries.value.length) return false
  const keys = new Set(entries.value.map(row => `${row.kind}\0${row.name}`))
  return workspaceItems.value.some(item => item.bodyDeferred && keys.has(`${item.kind}\0${item.name}`))
})
const workspaceIndex = computed(() => entries.value.length && !reviewStale.value ? indexImportItems(workspaceItems.value) : undefined)
const imported = computed(() => workspaceItems.value.filter(item => item.kind === "connection" && item.source === source))
const viaExecutor = computed(() => imported.value.filter(item => {
  const url = new URL(item.body)
  return url.pathname === "/mcp" && url.searchParams.has("connection")
}).length)
const rows = computed(() => {
  void addedVersion.value
  const index = workspaceIndex.value
  if (!index) return []
  return entries.value.map((row, rowIndex) => {
    const status = importStatus(row, index, addedIndex)
    const upgrade = row.update && status === "Name in use"
    return { ...row, index: rowIndex, status: upgrade ? "Update file list" : status, selectable: upgrade || status === "Available" }
  })
})
const saved = computed(() => rows.value.filter(row => row.status === "Saved").length)
const batch = computed(() => rows.value.filter(row => row.selectable && selected.value[row.index]))

function close() {
  if (busy.value) return
  open.value = false
  reset()
}

function reset() {
  failure.value = ""
  profile.value = undefined
  inventory.value = undefined
  skipped.value = []
  pending.value = undefined
  origin.value = ""
  selected.value = []
  entries.value = []
  hydratedItems.value = new Map()
  addedIndex = indexImportItems([])
  addedVersion.value++
}

onChange(async files => {
  const file = files?.[0]
  if (!file) return
  reset()
  if (file.size > 1024 ** 2) {
    failure.value = "Choose a file under 1 MB. Ask your agent to split a larger import."
    return
  }
  busy.value = true
  try {
    const value: unknown = JSON.parse(await file.text())
    const parsed = await hydrateCollidingItems(value)
    review(value, "", parsed)
  } catch (error) {
    failure.value = error instanceof ImportProfileError
      ? error.message
      : error instanceof HydrateImportError
        ? "Couldn't load existing library items to check for duplicates. Try again."
        : "Check the file with your agent. Use the JSON format in the prompt, with unique names and no extra fields."
  } finally {
    busy.value = false
  }
})

async function saveInventory() {
  const report = inventory.value
  if (!report || busy.value) return
  const { id, items, inventory: previous } = props.workspace
  const previousBySlug = new Map<string, NonNullable<WorkspaceDetail["inventory"]>["apps"][number]>()
  if (previous) {
    for (const app of previous.apps) {
      if (!previousBySlug.has(app.slug)) previousBySlug.set(app.slug, app)
    }
  }
  const connectionById = new Map<string, Item>()
  for (const item of items) {
    if (item.kind === "connection" && !connectionById.has(item.id)) connectionById.set(item.id, item)
  }
  const apps = report.apps.map(({ slug, accounts }) => {
    const connection = previousBySlug.get(slug)?.connection
    return { slug, accounts, connection: currentConnection(connection, connectionById) }
  })
  busy.value = true
  failure.value = ""
  try {
    await $fetch(`/api/workspaces/${id}/inventory`, {
      method: "POST",
      body: { profile: report.profile, version: report.version, apps },
    })
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) {
      failure.value = "This profile changed. Review the latest inventory and choose the file again."
      emit("refresh")
    } else failure.value = "Couldn’t save the inventory. Try again."
    return
  } finally {
    busy.value = false
  }
  toast.add({ title: `Inventory saved in ${props.workspace.name}` })
  emit("refresh")
  close()
}

type BatchEntryResult = { ok: true; item: Item } | { ok: false; status: number; message: string }
type BatchResponse = { results: BatchEntryResult[]; revision?: number }
const BATCH_CHUNK_LIMIT = 200
const BATCH_CHUNK_BODY_LIMIT = 3_500_000

function errorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  if ("data" in error && error.data && typeof error.data === "object" && "message" in error.data && typeof error.data.message === "string") {
    return error.data.message
  }
  return undefined
}

async function save() {
  const toSave = batch.value.slice()
  if (!toSave.length) return
  busy.value = true
  failure.value = ""
  let changed = false
  const failedRows: { name: string; message: string }[] = []
  try {
    let cursor = 0
    while (cursor < toSave.length) {
      const chunk: typeof toSave = []
      let bodySize = 0
      while (cursor < toSave.length && chunk.length < BATCH_CHUNK_LIMIT) {
        const candidate = toSave[cursor]!
        if (chunk.length > 0 && bodySize + candidate.body.length > BATCH_CHUNK_BODY_LIMIT) break
        chunk.push(candidate)
        bodySize += candidate.body.length
        cursor++
      }
      try {
        const response = await $fetch<BatchResponse>(`/api/workspaces/${props.workspace.id}/items/batch`, {
          method: "POST",
          body: {
            ...(profile.value !== undefined ? { profile: profile.value } : {}),
            items: chunk.map(row => ({
              ...row.update,
              kind: row.kind,
              name: row.name,
              body: row.body,
              source: ("localFiles" in row ? importSource(row) : undefined) ?? source,
            })),
          },
        })
        for (let i = 0; i < chunk.length; i++) {
          const row = chunk[i]!
          const outcome = response.results[i]
          if (outcome?.ok) {
            addImportItem(addedIndex, outcome.item)
            changed = true
            selected.value[row.index] = false
          } else {
            failedRows.push({ name: row.name, message: outcome && !outcome.ok ? outcome.message : "" })
          }
        }
      } catch (error) {
        const message = errorMessage(error)
        failure.value = message || `Couldn’t save ${chunk[0]!.name}. Review the remaining selection and try again.`
        break
      }
    }
    if (!failure.value && failedRows.length) {
      const first = failedRows[0]!
      const detail = first.message ? ` ${first.message}` : ""
      failure.value = failedRows.length === 1
        ? `Couldn’t save ${first.name}.${detail} Review the remaining selection and try again.`
        : `Couldn’t save ${failedRows.length} items (starting with ${first.name}).${detail} Review the remaining selection and try again.`
    }
  } finally {
    if (changed) addedVersion.value++
    emit("refresh")
    busy.value = false
  }
}
</script>

<template>
  <UiButton variant="outline" icon="i-lucide-import" label="Import from Executor" @click="open = true" />
  <LazyUiModal
    v-if="open"
    :open="open"
    @update:open="close"
    :title="inventory ? 'Executor accounts' : 'Import from Executor'"
    :description="inventory
      ? `This preview stays local until you save the app names and account statuses in ${workspace.name}. Saving won’t sign you in or change your agents.`
      : `Choose what to sync to every computer in ${workspace.name}. Your Executor setup stays connected.`"
  >
    <template #body>
      <div class="space-y-4 text-sm">
        <template v-if="inventory">
          <p role="status" class="font-medium tabular-nums">
            {{ inventory.apps.length }} {{ inventory.apps.length === 1 ? 'app' : 'apps' }} ·
            {{ inventory.accounts }} {{ inventory.accounts === 1 ? 'account' : 'accounts' }} ·
            {{ inventory.attention }} to review
          </p>
          <p v-if="!inventory.apps.length" class="text-muted">This snapshot has no accounts. Saving it clears the profile inventory without removing any saved servers.</p>
          <ul v-else class="divide-y divide-default">
            <li v-for="app in inventory.apps" :key="app.slug" class="flex items-start gap-3 py-3">
              <div class="min-w-0 flex-1 wrap-anywhere">
                <p class="font-medium">{{ app.slug }}</p>
                <p class="text-xs text-muted">{{ app.setup }}</p>
                <details v-if="app.accounts.length > 1" class="mt-1">
                  <summary class="cursor-pointer" :class="{ 'text-warning': app.accounts.some(state => state !== 'saved') }">
                    {{ app.accounts.length }} accounts
                  </summary>
                  <ol class="list-inside list-decimal">
                    <li v-for="(state, index) in app.accounts" :key="index">{{ accountLabels[state] }}</li>
                  </ol>
                </details>
                <p v-else-if="app.accounts[0]" :class="{ 'text-warning': app.accounts[0] !== 'saved' }">{{ accountLabels[app.accounts[0]] }}</p>
                <p v-else class="text-muted">No linked account</p>
              </div>
              <UiButton variant="ghost" size="sm" label="Find app" :disabled="busy" :aria-label="`Find ${app.slug} in Connections`" @click="emit('find', app.slug)" />
            </li>
          </ul>
        </template>
        <template v-else-if="pending">
          <label for="executor-origin" class="block font-medium">Self-hosted Executor address</label>
          <p>Enter the HTTPS origin for this batch. Use a separate file for each installation.</p>
          <UiInput id="executor-origin" v-model="origin" type="url" placeholder="https://executor.example.com" />
          <p v-if="origin && !executorOrigin(origin)" role="alert" class="text-error">Enter the origin only. Leave out paths, credentials and query parameters.</p>
          <UiButton label="Review connections" :disabled="busy || !executorOrigin(origin)" :loading="busy" @click="useServer" />
        </template>
        <template v-else-if="!rows.length">
          <p v-if="imported.length" class="rounded-md bg-muted p-3">
            Imported servers · {{ imported.length - viaExecutor }} direct · {{ viaExecutor }} via Executor
            <span class="mt-1 block text-muted">Choose the same file to resume, or run the prompt again to check for new direct servers.</span>
          </p>
          <div class="space-y-2">
            <h3 class="font-medium">1. Ask your agent to prepare the import</h3>
            <p class="text-muted">Use an agent with Executor access. It checks recent use only with your permission and may suggest skill changes.</p>
            <div class="flex flex-wrap items-center gap-2">
              <CopyPrompt action="migrate-from-executor" :import-profile="workspace.importProfile" />
              <span class="text-xs text-muted">Executor profile · <strong class="text-default">{{ workspace.importProfile }}</strong></span>
            </div>
            <p class="text-xs text-muted">Agent can’t open the link? <a :href="migrationGuidePath" download class="underline">Download the migration guide</a> and attach it.</p>
          </div>
          <div class="space-y-2 border-t border-default pt-4">
            <h3 class="font-medium">2. Review the file here</h3>
            <p class="text-muted">Choose an account inventory or everyplace-executor.json. The file stays in this browser. Only selected items sync.</p>
          </div>
        </template>
        <template v-else>
          <p role="status" class="font-medium tabular-nums">{{ saved }} of {{ rows.length }} saved</p>
          <p v-if="!profile" class="text-muted">Everyplace cannot verify the permissions in this file. Check access in Executor and remove any secrets before importing. A direct server may grant different permissions.</p>
          <p v-if="rows.some(row => row.status === 'Update file list')" class="text-muted">
            Select “Update file list” to record which local files an existing skill needs. Its text stays the same.
          </p>
          <p v-if="rows.some(row => row.status === 'Name in use')" class="text-muted">
            A name in use has different content in Everyplace. To keep both, change the name in the file and choose it again.
          </p>
          <ul class="divide-y divide-default">
            <li v-for="row in rows" :key="row.index" class="py-3 wrap-anywhere">
              <label class="flex items-start gap-3">
                <UiCheckbox v-model="selected[row.index]" class="mt-1" :disabled="busy || !row.selectable" />
                <span class="min-w-0 flex-1">
                  <span class="font-medium">{{ row.name }}</span>
                  <span v-if="row.recent" class="ml-2 text-xs text-muted">Used in the last 30 days</span>
                  <span class="block text-xs text-muted">{{ row.detail }}</span>
                </span>
                <span v-if="row.status !== 'Available'" class="text-xs text-muted">{{ row.status }}</span>
              </label>
              <p v-if="row.kind === 'connection'" class="mt-1 pl-7 font-mono text-xs text-muted">{{ row.body }}</p>
              <pre v-else class="mt-2 max-h-40 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ row.body }}</pre>
            </li>
          </ul>
          <p v-if="saved && rows.some(row => row.kind === 'connection' && row.status === 'Saved')" class="text-muted">Check sign-in on saved servers. Copy the configuration from Connections, sign in with OAuth for each Executor scope and test a familiar task.</p>
        </template>
        <p v-if="skipped.length" role="alert" class="text-warning">
          Skipped invalid entries at positions {{ skipped.join(", ") }}. Correct those entries and choose the file again to retry.
        </p>
        <p v-if="reviewStale" role="alert" class="text-error">Library items changed. Choose the file again to review the latest versions.</p>
        <p v-else-if="failure && !rows.length && !inventory" role="alert" class="text-error">{{ failure }}</p>
        <UiButton variant="outline" icon="i-lucide-file-up" :disabled="busy" :label="rows.length || inventory ? 'Choose another file' : 'Choose file'" @click="choose()" />
      </div>
    </template>
    <template v-if="rows.length || inventory" #footer>
      <div class="flex w-full flex-wrap justify-end gap-2">
        <p v-if="failure" role="alert" class="w-full text-sm text-error">{{ failure }}</p>
        <UiButton variant="ghost" :disabled="busy" :label="saved ? 'Done' : 'Cancel'" @click="close" />
        <UiButton v-if="inventory" :loading="busy" :label="workspace.inventory?.apps.length ? 'Replace inventory' : 'Save inventory'" @click="saveInventory" />
        <UiButton
          v-else-if="batch.length"
          :loading="busy"
          :label="batch.length === 1 ? 'Import 1 item' : `Import ${batch.length} items`"
          @click="save"
        />
      </div>
    </template>
  </LazyUiModal>
</template>
