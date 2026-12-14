<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
import { useClipboard, useIntervalFn } from "@vueuse/core"
import { pairedSyncCommand, pairingCommand, supportsTailscalePairing } from "../../utils/action-prompt"
import type { TailscalePeer, WorkspaceDetail } from "../Workspace.vue"

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{ workspace: WorkspaceDetail; target?: { peer: TailscalePeer; source: string } }>()
const emit = defineEmits<{ refresh: []; joined: [id: string] }>()
const toast = useToast()
const { copy, copied, text: copiedText } = useClipboard({ legacy: true, copiedDuring: 1500 })
const origin = useRequestURL().origin
const supportsTailscale = supportsTailscalePairing(origin)

const methods = [
  { label: "Tailscale", icon: "i-lucide-network", value: "tailscale" },
  { label: "Manual", icon: "i-lucide-terminal", value: "local" },
]
const method = shallowRef("local")
const selected = shallowRef<typeof props.target>()
const activeTarget = computed(() => method.value === "tailscale" ? selected.value : undefined)
const pairing = ref<{ code: string; expiresAt: number } | null>(null)
const loading = ref(false)
const failed = ref(false)
const known = ref(new Set<string>())
const now = useClock(1000)
const peers = computed(() => props.workspace.machines.flatMap(({ id, name, tailscale }) => {
  if (!tailscale?.checkedAt || now.value.getTime() - tailscale.checkedAt > 120_000) return []
  return tailscale.peers?.filter(peer => peer.online).map(peer => ({ id, source: name, peer })) ?? []
}))
const left = computed(() => (pairing.value ? Math.max(0, pairing.value.expiresAt - now.value.getTime()) : 0))
const expired = computed(() => !!pairing.value && left.value === 0)
const clock = computed(() => {
  const seconds = Math.ceil(left.value / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
})

async function newCode() {
  loading.value = true
  failed.value = false
  try {
    pairing.value = await $fetch<{ code: string; expiresAt: number }>(`/api/workspaces/${props.workspace.id}/pair`, { method: "POST" })
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
watch(open, (value) => {
  if (!value) return
  method.value = supportsTailscale ? "tailscale" : "local"
  selected.value = props.target
  known.value = new Set(props.workspace.machines.map((m) => m.id))
  pairing.value = null
  newCode()
})

const { pause, resume } = useIntervalFn(() => emit("refresh"), 3000, { immediate: false })
watch(open, (value) => (value ? resume() : pause()), { immediate: true })
const joined = computed(() => (open.value ? props.workspace.machines.find((m) => !known.value.has(m.id)) : undefined))
watch(joined, (machine) => {
  if (!machine) return
  toast.add({ title: `${machine.name} joined ${props.workspace.name}`, description: "Run sync --watch on the paired computer to keep it up to date." })
  emit("joined", machine.id)
  open.value = false
})

const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const commands = computed(() => [
  activeTarget.value
    ? { label: `Pair ${activeTarget.value.peer.name} from ${activeTarget.value.source}`, command: pairingCommand(origin, archive, true, activeTarget.value.peer.id) }
    : method.value === "tailscale"
      ? { label: "Find computers on Tailscale", command: pairingCommand(origin, archive, true) }
      : { label: "Pair this computer", command: pairingCommand(origin, archive) },
  { label: "Keep syncing on the paired computer", command: pairedSyncCommand(origin, props.workspace.id, method.value === "tailscale", archive) },
])
</script>

<template>
  <UiModal v-model:open="open" title="Add computer" :description="`Pair with ${workspace.name} using Node.js 22.20 or newer.`">
    <template #body>
      <div class="flex flex-col gap-5">
        <div class="space-y-3">
          <UiTabs v-if="supportsTailscale" v-model="method" :items="methods" />
          <ul v-if="method === 'tailscale' && !activeTarget && peers.length" class="max-h-40 overflow-auto">
            <li v-for="entry in peers" :key="entry.id + entry.peer.id">
              <button type="button" class="everyplace-nav" @click="selected = entry">
                <UiIcon name="i-lucide-monitor" />
                <span>{{ entry.peer.name }}</span>
                <span class="ml-auto text-xs">via {{ entry.source }}</span>
                <UiIcon name="i-lucide-chevron-right" />
              </button>
            </li>
          </ul>
          <p v-if="activeTarget" class="wrap-anywhere text-sm text-muted">
            On {{ activeTarget.source }}, run the first command. Check that you trust {{ activeTarget.peer.name }} and already have SSH access.
            Type yes to confirm, then paste the code.
            <button type="button" class="underline" @click="selected = undefined">Choose another computer</button>
          </p>
          <p v-else-if="method === 'tailscale'" class="text-sm text-muted">
            Open Terminal here. Run the first command, choose a trusted computer by number and paste the code.
            Both computers need Tailscale and Node.js. SSH access must already work.
          </p>
          <p v-else class="text-sm text-muted">
            Open Terminal on the computer you want to add. Run the first command and paste the code when asked.
          </p>
        </div>

        <p class="text-xs text-muted">Everyplace reports free memory and disk space. Add <code>--jobs</code> to the sync command to share running fleetjobs project names.</p>
        <div class="flex flex-col items-center gap-1 py-1 text-center">
          <p class="text-[13px] font-medium text-muted">Pairing code</p>
          <p v-if="failed" class="text-sm text-error">Couldn't create a code. Try again.</p>
          <p v-else-if="!pairing" class="h-10 font-mono text-3xl text-dimmed">······</p>
          <button
            v-else
            type="button"
            class="cursor-pointer rounded-lg px-2 font-mono text-3xl font-semibold tracking-[0.2em] tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inverted/40"
            :class="expired && 'text-dimmed line-through'"
            :disabled="expired"
            :aria-label="`Copy code ${pairing.code}`"
            @click="copy(pairing.code)"
          >
            {{ pairing.code }}
          </button>
          <p class="text-xs text-muted" aria-live="polite">
            <template v-if="expired">This code expired.</template>
            <template v-else-if="pairing">{{ copied && copiedText === pairing.code ? "Copied" : `Works once, for ${clock}` }}</template>
          </p>
          <UiButton
            v-if="expired || failed"
            class="rounded-full"
            variant="outline"
            size="sm"
            icon="i-lucide-refresh-cw"
            label="New code"
            :loading="loading"
            @click="newCode"
          />
        </div>

        <ol class="flex flex-col gap-4">
          <li v-for="(step, index) in commands" :key="step.command" class="flex min-w-0 flex-col gap-1.5 wrap-anywhere">
            <p class="text-sm font-medium">{{ index + 1 }}. {{ step.label }}</p>
            <div class="flex items-center gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
              <code class="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">{{ step.command }}</code>
              <UiButton
                variant="ghost"
                size="sm"
                :icon="copied && copiedText === step.command ? 'i-lucide-check' : 'i-lucide-copy'"
                :aria-label="`Copy: ${step.label}`"
                @click="copy(step.command)"
              />
            </div>
          </li>
        </ol>
        <p class="text-xs text-muted">
          To link instructions and MCP settings too, run the second command in a trusted project with
          <code>--project .</code> <a class="underline" href="/docs#computers" target="_blank" rel="noreferrer">See which files change</a>
        </p>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <CopyPrompt action="pair" :workspace="workspace" :tailscale="method === 'tailscale'" :peer-id="activeTarget?.peer.id" />
          <p class="flex items-center gap-2 text-xs text-muted">
            <UiIcon name="i-lucide-loader-circle" class="animate-spin motion-reduce:animate-none" />
            Waiting for the computer to join…
          </p>
        </div>
      </div>
    </template>
  </UiModal>
</template>
