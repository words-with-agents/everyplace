<script setup lang="ts">
import type { Machine, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ machine: Machine; workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const toast = useToast()
const busy = ref(false)
const aliases = computed(() => props.machine.setup?.claudeAccounts ?? [])
const needsService = computed(() => props.machine.setup?.teleproxyService === false)
const picked = computed(() => props.machine.accountSelection?.claude ?? "auto")
// A pick the computer no longer has still shows, so it can be changed back.
const items = computed(() => [
  { label: "Auto (rotation)", icon: "i-lucide-refresh-cw", value: "auto" },
  ...(picked.value === "auto" || aliases.value.includes(picked.value) ? aliases.value : [...aliases.value, picked.value]).map(alias => ({ label: alias, icon: "i-lucide-user", value: alias })),
])
async function choose(choice: string) {
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, {
      method: "PATCH",
      body: { accountSelection: choice === "auto" ? {} : { claude: choice } },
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
  <div v-if="aliases.length && !machine.skillsOnly" class="border-b border-default py-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0 flex-[1_1_16rem]">
        <h2 class="text-base font-semibold">Claude Code account</h2>
        <p class="mt-1.5 text-sm text-muted">
          New sessions on this computer use it after the next sync. Sessions already running keep their account.
          A fixed account stops rotation and quota handoff here until you choose Auto.
        </p>
      </div>
      <UiTabs :model-value="picked" :items="items" :disabled="busy" @update:model-value="choose(String($event))" />
    </div>
    <p v-if="needsService" class="mt-3 text-sm text-muted">Auto needs the Teleproxy service on this computer. A fixed account works without it.</p>
  </div>
</template>
