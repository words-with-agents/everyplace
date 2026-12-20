<script setup lang="ts">
// Pairs this browser with a computer from the Computers page. The link's secret stays in this browser.
import { holdPairing } from "../../utils/link-pairing"
import { workspaceDestination } from "../../utils/workspace-navigation"
import type { WorkspaceDetail } from "../Workspace.vue"
import LinkPairing from "./link/LinkPairing.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const { pairing: current } = useLinkMachines()
const source = Symbol()
const pairing = computed(() => current.value?.source === source ? current.value : null)
const route = useRoute()
const traces = useLinkTraces()
const link = ref("")
const command = "everyplace link pair"
const busy = computed(() => Boolean(current.value && !current.value.failure && current.value.steps.some(step => step.state === "waiting")))

function pair() {
  if (busy.value || !link.value.trim()) return
  holdPairing(link.value.trim(), performance.now(), false, source)
  link.value = ""
}

function showTrace(traceId: string) {
  traces.selectedId.value = traceId
  void navigateTo(workspaceDestination(route, "link", props.workspace.id))
}
</script>

<template>
  <div class="mt-2 flex flex-col gap-2">
    <p>Run this on the computer, then paste the link it prints. Add <code>--send</code> to answer its agents from here.</p>
    <div class="flex items-center gap-2 rounded-md bg-muted p-2">
      <code class="min-w-0 flex-1 text-xs select-all">{{ command }}</code>
      <CopyButton :value="command" copy-label="Copy pairing command" />
    </div>
    <form class="flex gap-2" @submit.prevent="pair">
      <UiInput v-model="link" size="sm" class="min-w-0 flex-1" placeholder="Pairing link" aria-label="Pairing link" autocomplete="off" spellcheck="false" />
      <UiButton type="submit" size="sm" label="Pair" :disabled="!link.trim() || busy" />
    </form>
    <LinkPairing v-if="pairing" :pairing="pairing" @trace="showTrace" />
  </div>
</template>
