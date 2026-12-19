<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
import { useCopy } from "vite-hub/ui"
import { useIntervalFn } from "@vueuse/core"
import { pairedSyncCommand, pairingCommand, supportsTailscalePairing } from "../../utils/action-prompt"
import type { TailscalePeer, WorkspaceDetail } from "../Workspace.vue"

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{ workspace: WorkspaceDetail; target?: { peer: TailscalePeer; source: string } }>()
const emit = defineEmits<{ refresh: []; joined: [id: string] }>()
const toast = useToast()
const { copy, copied, failed: copyFailed } = useCopy({ duration: 1500 })
const copiedCode = ref("")
const origin = useRequestURL().origin
const supportsTailscale = supportsTailscalePairing(origin)

const methods = [
  { label: "Tailscale", icon: "i-lucide-network", value: "tailscale" },
  { label: "Manual", icon: "i-lucide-terminal", value: "local" },
]
const method = shallowRef("local")
const selected = shallowRef<typeof props.target>()
const activeTarget = computed(() => method.value === "tailscale" ? selected.value : undefined)
const skillsOnly = ref(false)
const pairing = ref<{ code: string; expiresAt: number; skillsOnly: boolean } | null>(null)
const loading = ref(false)
const failed = ref(false)
const known = ref(new Set<string>())
const now = useClock(1000)
const peers = computed(() => props.workspace.machines.flatMap(({ id, name, tailscale }) => {
  if (!tailscale?.checkedAt || now.value.getTime() - tailscale.checkedAt > 120_000) return []
  return tailscale.peers?.filter(peer => peer.online).map(peer => ({ id, source: name, peer })) ?? []
}))
const left = computed(() => (pairing.value ? Math.max(0, pairing.value.expiresAt - now.value.getTime()) : 0))
// A computer on this one runs the command and approves in the browser. Only an SSH pairing still takes a code.
const needsCode = computed(() => method.value === "tailscale")
const expired = computed(() => !!pairing.value && left.value === 0)
const clock = computed(() => {
  const seconds = Math.ceil(left.value / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
})

async function newCode() {
  loading.value = true
  failed.value = false
  try {
    const result = await $fetch<{ code: string; expiresAt: number; skillsOnly: boolean }>(`/api/workspaces/${props.workspace.id}/pair`, {
      method: "POST", query: { skillsOnly: skillsOnly.value },
    })
    if (result.skillsOnly !== skillsOnly.value) throw new Error("Pairing scope changed")
    pairing.value = result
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
  failed.value = false
  skillsOnly.value = false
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
  {
    label: activeTarget.value ? `Pair ${activeTarget.value.peer.name} from ${activeTarget.value.source}`
      : method.value === "tailscale" ? "Find computers on Tailscale" : "Pair this computer",
    command: pairingCommand(origin, archive, { tailscale: method.value === "tailscale", peerId: activeTarget.value?.peer.id, skillsOnly: skillsOnly.value }),
  },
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
            Open Terminal on the computer you want to add and run the first command. It prints a page to open here, where you approve it.
          </p>
        </div>

        <label class="flex items-start gap-2 text-sm">
          <UiCheckbox v-model="skillsOnly" class="mt-0.5" :disabled="loading || !!pairing" />
          <span>
            <strong class="font-medium">Skills only</strong>
            <span class="block text-xs text-muted">Keep MCP connections, instructions, scripts and model settings off this computer.</span>
          </span>
        </label>
        <p class="text-xs text-muted">Everyplace reports free memory and disk space. Add <code>--jobs</code> to the sync command to share running fleetjobs project names.</p>
        <div v-if="needsCode" class="flex flex-col items-center gap-1 py-1 text-center">
          <p v-if="pairing" class="text-sm font-medium text-muted">Pairing code</p>
          <p v-if="failed" class="text-sm text-error">Couldn't create a code. Try again.</p>
          <button
            v-else-if="pairing"
            type="button"
            class="cursor-pointer select-all rounded-lg px-2 font-mono text-3xl font-semibold tracking-[0.2em] tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inverted"
            :class="expired && 'text-dimmed line-through'"
            :disabled="expired"
            :aria-label="`Copy code ${pairing.code}`"
            @click="copiedCode = pairing.code; copy(pairing.code)"
          >
            {{ pairing.code }}
          </button>
          <p class="text-xs text-muted" aria-live="polite">
            <template v-if="expired">This code expired.</template>
            <template v-else-if="copyFailed && pairing?.code === copiedCode">Select and copy the code manually.</template>
            <template v-else-if="pairing">{{ copied && copiedCode === pairing.code ? "Copied" : `Works once, for ${clock}` }}</template>
          </p>
          <UiButton
            v-if="!pairing || expired"
            class="rounded-full"
            variant="outline"
            size="sm"
            icon="i-lucide-refresh-cw"
            :label="expired ? 'New code' : 'Create pairing code'"
            :loading="loading"
            @click="newCode"
          />
        </div>

        <ol v-if="pairing || !needsCode" class="flex flex-col gap-4">
          <li v-for="(step, index) in commands" :key="step.command" class="flex min-w-0 flex-col gap-1.5 wrap-anywhere">
            <p class="text-sm font-medium">{{ index + 1 }}. {{ step.label }}</p>
            <div class="flex items-center gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
              <code class="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">{{ step.command }}</code>
              <CopyButton :value="step.command" :copy-label="`Copy: ${step.label}`" :duration="1500" />
            </div>
          </li>
        </ol>
        <p v-if="(pairing || !needsCode) && !skillsOnly" class="text-xs text-muted">
          To link instructions and MCP settings too, run the second command in a trusted project with
          <code>--project .</code> <a class="underline" href="/docs#computers" target="_blank" rel="noreferrer">See which files change</a>
        </p>
        <div v-if="pairing || !needsCode" class="flex flex-wrap items-center justify-between gap-2">
          <CopyPrompt action="pair" :skills-only="skillsOnly" :workspace="workspace" :tailscale="method === 'tailscale'" :peer-id="activeTarget?.peer.id" />
          <p class="flex items-center gap-2 text-xs text-muted">
            <UiIcon name="i-lucide-loader-circle" class="animate-spin motion-reduce:animate-none" />
            Waiting for the computer to join…
          </p>
        </div>
      </div>
    </template>
  </UiModal>
</template>
