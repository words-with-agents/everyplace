<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import type { WorkspaceDetail } from "../../../shared/workspace"
import type { ProxyAccount } from "../../../shared/teleproxy-quota"
import TeleproxyFallback from "./TeleproxyFallback.vue"
import TeleproxyEndpoint from "./TeleproxyEndpoint.vue"
import { cliPrefix } from "../../utils/action-prompt"

const props = defineProps<{ workspace: WorkspaceDetail; accounts: ProxyAccount[]; now: number; hasReader?: boolean; refresh: () => Promise<void> }>()
const emit = defineEmits<{ computers: []; readerChanged: [] }>()
const { busy, changePrimary } = usePrimaryComputer(props)
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const seen = computed(() => primary.value ? formatTimeAgo(new Date(primary.value.lastSeen), {}, new Date(props.now)) : "")
// A computer with its own Claude pool can only take over a session with the accounts signed in there.
const missingAccounts = computed(() => {
  const expected = primary.value?.setup?.claudeAccounts ?? []
  return props.workspace.machines.flatMap((machine) => {
    const own = machine.setup?.claudeAccounts
    const missing = own && machine.id !== primary.value?.id ? expected.filter(alias => !own.includes(alias)) : []
    return missing.length ? [{ id: machine.id, name: machine.name, missing }] : []
  })
})
const origin = useRequestURL().origin
const { everyplaceCliArchive } = useRuntimeConfig().public
const providers = [
  { id: "claude", label: "Claude Code", icon: "i-simple-icons-claude" },
  { id: "codex", label: "Codex", icon: "i-simple-icons-openai" },
]
const command = (provider: string) => `${cliPrefix(origin, everyplaceCliArchive)} teleproxy login ${provider} --machine ${primary.value?.id}`
const allowResets = ref(false)
const share = computed(() => `${cliPrefix(origin, everyplaceCliArchive)} teleproxy share --machine ${primary.value?.id} --watch${allowResets.value ? " --allow-resets" : ""}`)
watch(() => primary.value?.id, () => { allowResets.value = false })
const token = ref<string | null>(null)
const changing = ref(false)
const toast = useToast()
async function changeReader(action: "create" | "revoke") {
  changing.value = true
  try {
    const result = await $fetch(`/api/workspaces/${props.workspace.id}/teleproxy-reader`, { method: "POST", body: { action } })
    token.value = result.token
  } catch (error) {
    toast.add({ title: "Couldn't update the key", description: problemText(error), color: "error" })
  } finally {
    changing.value = false
    emit("readerChanged")
  }
}
</script>

<template>
  <div class="flex max-w-2xl flex-col gap-8">
    <section class="space-y-3">
      <div class="flex items-center justify-between">
        <h2 class="font-medium">Primary server</h2>
        <UiButton label="Computers" size="sm" variant="outline" icon="i-lucide-monitor" @click="$emit('computers')" />
      </div>
      <p v-if="!workspace.machines.length" class="text-sm text-muted">
        Pair a computer first.
      </p>
      <template v-else>
        <p class="text-sm text-muted">
          Switching servers won’t move the proxy or accounts.
        </p>
        <select
          aria-label="Primary server" data-slot="select-trigger" class="w-full cursor-pointer pointer-coarse:min-h-11"
          :value="workspace.primaryMachineId ?? ''" :disabled="busy"
          @change="changePrimary(($event.target as HTMLSelectElement).value || null)"
        >
          <option value="">No primary server</option>
          <option v-for="machine in workspace.machines" :key="machine.id" :value="machine.id">{{ machine.name }}</option>
        </select>
        <p v-if="primary" class="text-xs text-muted">Last synced {{ seen }}.</p>
        <p v-for="gap in missingAccounts" :key="gap.id" role="status" class="text-sm text-warning wrap-anywhere">
          {{ gap.name }} has no Claude account named {{ gap.missing.join(", ") }}. Sessions there stop when its other accounts run out. On {{ gap.name }}, run <code>everyplace teleproxy login claude &lt;name&gt;</code> for each.
        </p>
      </template>
    </section>

    <TeleproxyFallback v-if="primary && !primary.skillsOnly" :key="'fallback-' + primary.id" :workspace-id="workspace.id" :machine-id="primary.id" :accounts="accounts" :now="now" />

    <TeleproxyEndpoint v-if="primary" :key="primary.id" :workspace-id="workspace.id" :machine="primary" />

    <section v-if="primary" class="space-y-3 text-sm">
      <h2 class="font-medium">Account reporting</h2>
      <p class="text-muted">
        On {{ primary.name }}, set <code>TELEPROXY_POOL_DIR</code> to the private account folder.
        For CLIProxyAPI, set <code class="wrap-anywhere">EVERYPLACE_TELEPROXY_KEY_FILE</code> to the management key file.
      </p>
      <details>
        <summary class="cursor-pointer font-medium">What’s reported</summary>
        <p class="mt-2 text-muted">Reports include account aliases, available limits, saved resets and request counts every 5 minutes. Claude accounts report the latest limits shown in the Claude Code status line.</p>
      </details>
      <label class="flex items-center gap-2">
        <input v-model="allowResets" type="checkbox" />
        Allow confirmed Codex resets from this profile
      </label>
      <code class="block rounded-md bg-muted p-3 text-xs wrap-anywhere">{{ share }}</code>
      <CopyButton :key="share" :value="share" label="Copy command" variant="outline" :disabled="!everyplaceCliArchive || busy" />
    </section>

    <section class="space-y-3 text-sm">
      <h2 class="font-medium">Read-only API</h2>
      <p class="text-muted">Bearer tokens can read aliases, limits and activity.</p>
      <code class="block rounded-md bg-muted p-3 text-xs wrap-anywhere">{{ origin }}/api/teleproxy/v1/summary</code>
      <div v-if="token" class="space-y-2">
        <p>Copy now. This key is shown once.</p>
        <UiCopyButton :value="token" label="Copy key" size="sm" />
      </div>
      <UiButton v-if="hasReader || token" label="Revoke key" size="sm" variant="outline" :loading="changing" @click="changeReader('revoke')" />
      <UiButton v-else label="Create key" size="sm" variant="outline" :loading="changing" :disabled="hasReader === undefined" @click="changeReader('create')" />
    </section>

    <section class="space-y-3">
      <h2 class="font-medium">OAuth accounts</h2>
      <p v-if="primary" class="text-sm text-muted wrap-anywhere">
        Run the command in a private terminal on <strong>{{ primary.name }}</strong>. Choose an alias you can share with this profile. Credentials stay on that computer.
      </p>
      <p v-else class="text-sm text-muted">Choose a primary server first.</p>
      <p v-if="primary && !everyplaceCliArchive" class="text-sm text-muted">The CLI archive is not available on this deployment.</p>
      <ul class="divide-y divide-default">
        <li v-for="provider in providers" :key="provider.id" class="flex flex-wrap items-center gap-3 py-3">
          <UiIcon :name="provider.icon" class="text-lg" />
          <span class="flex-1 text-sm font-medium">{{ provider.label }}</span>
          <UiCopyButton
            :disabled="!primary || !everyplaceCliArchive || busy" variant="outline" size="sm"
            :value="command(provider.id)" label="Copy command" :aria-label="`Copy ${provider.label} sign-in command`"
          />
        </li>
      </ul>
      <details v-if="primary" class="text-sm">
        <summary class="cursor-pointer font-medium">Sign-in options</summary>
        <ul class="mt-3 list-disc space-y-2 pl-4 text-muted">
          <li>With <code>TELEPROXY_POOL_DIR</code> set, sign in through the installed Claude Code or Codex CLI. Point clients at the Everyplace Claude launcher (<code>claude/auto.mjs</code>) to pick a fixed account in computer Settings without running the service, or leave it on Auto for automatic rotation.</li>
          <li>With CLIProxyAPI, use stable 8.x from 8.1.23 and <code class="wrap-anywhere">EVERYPLACE_TELEPROXY_KEY_FILE</code> for terminal sign-in.</li>
          <li>For the CLIProxyAPI panel, open <code class="wrap-anywhere">http://127.0.0.1:8317/management.html#/oauth</code> on {{ primary.name }}. For remote access, forward port 8317 over SSH. Enter the management key and any failed callback URL only in this panel.</li>
        </ul>
      </details>
    </section>
  </div>
</template>
