<script setup lang="ts">
// The session a link from another app asked for: which computer runs it, its project, and how to resume it in a terminal.
import { resumeCommand } from "../../../utils/link-resume"
import type { SessionItem } from "../../../composables/useLinkMachines"

const props = defineProps<{ id: string, session: SessionItem | null, machine: string | null, listed: boolean }>()
const command = computed(() => resumeCommand(props.id, props.session?.folder ?? null))
const known = computed(() => resumeCommand(props.id, null) !== null)
</script>

<template>
  <section aria-label="Requested session" class="flex flex-col gap-2 rounded-lg border border-default p-3 text-xs">
    <template v-if="session">
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
        <dt class="text-muted">Computer</dt>
        <dd>{{ machine }}</dd>
        <dt class="text-muted">Project</dt>
        <dd class="truncate" :title="session.folder ?? undefined">{{ session.folder ?? "–" }}</dd>
      </dl>
      <div v-if="command" class="flex items-center gap-2">
        <code class="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 font-mono" :title="command">{{ command }}</code>
        <UiCopyButton :value="command" label="Copy resume command" size="sm" variant="outline" icon-only />
      </div>
    </template>
    <p v-else-if="listed && !known">
      <code class="font-mono">{{ id }}</code> <span class="text-muted">runs in another app. Open it there.</span>
    </p>
    <p v-else-if="listed" class="text-muted">This session is no longer on this computer.</p>
    <p v-else class="text-muted">Looking for this session on the paired computer.</p>
  </section>
</template>
