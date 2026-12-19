<script setup lang="ts">
import { formatAccountQuotaHint } from "../../../shared/account-selection"
import type { Machine, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ machine: Machine; workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const toast = useToast()
const busy = ref(false)
const clock = useClock(30_000)
const now = computed(() => clock.value.getTime())
const claudeQuotas = computed(() => new Map((props.machine.setup?.claudeQuotas ?? []).map(q => [q.alias, q])))
const providers = computed(() => [
  { id: "claude" as const, name: "Claude Code", aliases: props.machine.setup?.claudeAccounts ?? [] },
  { id: "codex" as const, name: "Codex", aliases: props.machine.setup?.codexAccounts ?? [] },
].filter(provider => provider.aliases.length || props.machine.accountSelection?.[provider.id]))
const needsService = computed(() => props.machine.setup?.teleproxyService === false && providers.value.some(p => p.id === "claude"))

// A pick the computer no longer has still shows, so it can be changed back.
function items(provider: (typeof providers.value)[number]) {
  const picked = props.machine.accountSelection?.[provider.id]
  const list = !picked || provider.aliases.includes(picked) ? provider.aliases : [...provider.aliases, picked]
  return [
    { label: provider.id === "claude" ? "Auto (rotation)" : "Auto (default)", icon: "i-lucide-refresh-cw", value: "auto" },
    ...list.map(alias => ({
      label: alias,
      icon: "i-lucide-user",
      value: alias,
      hint: provider.id === "claude" ? formatAccountQuotaHint(claudeQuotas.value.get(alias), now.value) : undefined,
    })),
  ]
}

async function choose(provider: "claude" | "codex", choice: string) {
  const { [provider]: _, ...others } = props.machine.accountSelection ?? {}
  busy.value = true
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
  <div v-if="providers.length && !machine.skillsOnly" class="border-b border-default py-5">
    <h2 class="text-base font-semibold">Accounts</h2>
    <p class="mt-1.5 text-sm text-muted">
      Pick the account new sessions use on this computer. A fixed account stops rotation and quota handoff for that provider until you choose Auto.
      Sessions already running keep their account.
    </p>
    <div v-for="provider in providers" :key="provider.id" class="mt-4 flex flex-wrap items-center justify-between gap-3">
      <span class="font-medium">{{ provider.name }}</span>
      <UiTabs
        :model-value="machine.accountSelection?.[provider.id] ?? 'auto'"
        :items="items(provider)"
        :label="`${provider.name} account`"
        :disabled="busy"
        @update:model-value="choose(provider.id, String($event))"
      />
    </div>
    <p v-if="needsService" class="mt-3 text-sm text-muted">Auto needs the Teleproxy service on this computer. A fixed account works without it.</p>
  </div>
</template>
