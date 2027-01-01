<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { firstPairingMethod, pairedSyncCommand, pairingCommand, supportsTailscalePairing } from "../../utils/action-prompt"
import type { TailscalePeer, WorkspaceDetail } from "../../../shared/workspace"

const open = defineModel<boolean>("open", { required: true })
const props = defineProps<{ workspace: WorkspaceDetail; target?: { peer: TailscalePeer; source: string } }>()
const emit = defineEmits<{ refresh: []; joined: [id: string] }>()
const toast = useToast()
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
const known = ref(new Set<string>())
const now = useClock(1000)
const peers = computed(() => props.workspace.machines.flatMap(({ id, name, tailscale }) => {
  if (!tailscale?.checkedAt || now.value.getTime() - tailscale.checkedAt > 120_000) return []
  return tailscale.peers?.filter(peer => peer.online).map(peer => ({ id, source: name, peer })) ?? []
}))
watch(open, (value) => {
  if (!value) return
  method.value = firstPairingMethod(origin, Boolean(props.target || peers.value.length))
  selected.value = props.target
  known.value = new Set(props.workspace.machines.map((m) => m.id))
  skillsOnly.value = false
}, { immediate: true })

const visibility = useDocumentVisibility()
const { pause, resume } = useIntervalFn(() => emit("refresh"), 3000, { immediate: false })
watch([open, visibility], ([isOpen, state], prev) => {
  if (isOpen && state === "visible") {
    if (prev?.[1] === "hidden") emit("refresh")
    if (!import.meta.server) resume()
  } else {
    pause()
  }
}, { immediate: true })
const joined = computed(() => (open.value ? props.workspace.machines.find((m) => !known.value.has(m.id)) : undefined))
watch(joined, (machine) => {
  if (!machine) return
  toast.add({ title: `${machine.name} joined ${props.workspace.name}`, description: method.value === "tailscale" ? "Run sync --watch on the paired computer to keep it up to date." : "It stays up to date while the command runs." })
  emit("joined", machine.id)
  open.value = false
})

const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const commands = computed(() => {
  const tailscale = method.value === "tailscale"
  const pair = pairingCommand(origin, archive, { tailscale, peerId: activeTarget.value?.peer.id, skillsOnly: skillsOnly.value, watch: tailscale ? undefined : props.workspace.id })
  if (!tailscale) return [{ label: "Pair this computer and keep it in sync", command: pair }]
  return [
    { label: activeTarget.value ? `Pair ${activeTarget.value.peer.name} from ${activeTarget.value.source}` : "Find computers on Tailscale", command: pair },
    { label: "Keep syncing on the paired computer", command: pairedSyncCommand(origin, props.workspace.id, true, archive) },
  ]
})
</script>

<template>
  <LazyUiModal v-if="open" v-model:open="open" title="Add computer" :description="`Pair with ${workspace.name} using Node.js 22.20 or newer.`">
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
            Type yes to confirm, then open the page it prints here and approve the computer.
            <button type="button" class="underline" @click="selected = undefined">Choose another computer</button>
          </p>
          <p v-else-if="method === 'tailscale'" class="text-sm text-muted">
            Open Terminal here. Run the first command, choose a trusted computer by number, then open the page it prints and approve the computer.
            Both computers need Tailscale and Node.js. SSH access must already work.
          </p>
          <p v-else class="text-sm text-muted">
            Open Terminal on the computer you want to add and run the command. It prints a page to open here, where you approve it.
            Leave it running: it checks for changes every 30 seconds.
          </p>
        </div>

        <label class="flex items-start gap-2 text-sm">
          <UiCheckbox v-model="skillsOnly" class="mt-0.5" />
          <span>
            <strong class="font-medium">Skills only</strong>
            <span class="block text-xs text-muted">Keep MCP connections, instructions, scripts and model settings off this computer.</span>
          </span>
        </label>
        <p class="text-xs text-muted">Everyplace reports free memory and disk space. Add <code>--jobs</code> to the {{ commands.length > 1 ? "sync command" : "command" }} to share running fleetjobs project names.</p>
        <ol class="flex flex-col gap-4">
          <li v-for="(step, index) in commands" :key="step.command" class="flex min-w-0 flex-col gap-1.5 wrap-anywhere">
            <p class="text-sm font-medium">{{ commands.length > 1 ? `${index + 1}. ` : "" }}{{ step.label }}</p>
            <div class="flex items-center gap-2 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
              <code class="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-nowrap">{{ step.command }}</code>
              <CopyButton :value="step.command" :copy-label="`Copy: ${step.label}`" :duration="1500" />
            </div>
          </li>
        </ol>
        <p v-if="!skillsOnly" class="text-xs text-muted">
          To link instructions and MCP settings too, run the {{ commands.length > 1 ? "second command" : "command" }} in a trusted project with
          <code>--project .</code> <a class="underline" href="/docs#computers" target="_blank" rel="noreferrer">See which files change</a>
        </p>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <CopyPrompt action="pair" :skills-only="skillsOnly" :workspace="workspace" :tailscale="method === 'tailscale'" :peer-id="activeTarget?.peer.id" />
          <p class="flex items-center gap-2 text-xs text-muted">
            <UiIcon name="i-lucide-loader-circle" class="animate-spin motion-reduce:animate-none" />
            Waiting for the computer to join…
          </p>
        </div>
      </div>
    </template>
  </LazyUiModal>
</template>
