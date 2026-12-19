<script setup lang="ts">
import type { Machine, WorkspaceDetail } from "../Workspace.vue"

type Provider = "claude" | "codex"
const props = defineProps<{ machine: Machine; workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const toast = useToast()
const busy = ref(false)
const needsService = computed(() => props.machine.setup?.teleproxyService === false)
const providers = computed(() => ([
  { key: "claude", title: "Claude Code account", name: "Claude", auto: "Auto (rotation)", aliases: props.machine.setup?.claudeAccounts ?? [] },
  { key: "codex", title: "Codex account", name: "Codex", auto: "Auto", aliases: props.machine.setup?.codexAccounts ?? [] },
] as const).map(provider => {
  const picked = props.machine.accountSelection?.[provider.key] ?? "auto"
  // A pick the computer no longer has still shows, so it can be changed back.
  const aliases = picked === "auto" || provider.aliases.includes(picked) ? provider.aliases : [...provider.aliases, picked]
  return { ...provider, picked, items: [
    { label: provider.auto, icon: "i-lucide-refresh-cw", value: "auto" },
    ...aliases.map(alias => ({ label: alias, icon: "i-lucide-user", value: alias })),
  ] }
}))
async function choose(provider: Provider, choice: string) {
  busy.value = true
  const { [provider]: _, ...others } = props.machine.accountSelection ?? {}
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, {
      method: "PATCH",
      body: { accountSelection: choice === "auto" ? others : { ...others, [provider]: choice } },
    })
    await props.refresh()
    toast.add({ title: "Account saved", description: "New sessions on this computer use it after the next sync." })
  } catch {
    toast.add({ title: "Couldn't save the account", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="!machine.skillsOnly">
    <div v-for="provider in providers" :key="provider.key" class="border-b border-default py-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 flex-[1_1_16rem]">
          <h2 class="text-base font-semibold">{{ provider.title }}</h2>
          <p v-if="provider.aliases.length && provider.key === 'claude'" class="mt-1.5 text-sm text-muted">
            New sessions on this computer use it after the next sync. Sessions already running keep their account.
            A fixed account stops rotation, quota handoff and the model fallback rule here until you choose Auto. When it runs out of quota, its sessions stop until you pick another account.
          </p>
          <p v-else-if="provider.aliases.length" class="mt-1.5 text-sm text-muted">
            New Codex sessions started from <code>everyplace/accounts/codex/launch.mjs</code> on this computer use it after the next sync, and go straight to ChatGPT instead of through a proxy. Auto leaves Codex as it is set up. When a fixed account runs out of quota, its sessions stop until you pick another account.
          </p>
          <p v-else class="mt-1.5 text-sm text-muted">
            No {{ provider.name }} accounts are signed in on this computer. To add one, run <code>everyplace accounts login {{ provider.key }} &lt;name&gt;</code> there, then pick it here after the next sync.
          </p>
        </div>
        <UiTabs v-if="provider.aliases.length" :model-value="provider.picked" :items="provider.items" :disabled="busy" @update:model-value="choose(provider.key, String($event))" />
      </div>
      <p v-if="provider.key === 'claude' && provider.aliases.length && needsService" class="mt-3 text-sm text-muted">Auto needs the Teleproxy service on this computer. A fixed account works without it.</p>
    </div>
  </div>
</template>
