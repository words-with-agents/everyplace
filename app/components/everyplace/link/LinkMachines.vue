<script setup lang="ts">
// Paired machines: how each one is reached and whether it answers. Empty, it says how to pair.
import { formatTimeAgo } from "@vueuse/core"
import { describeStatus, networkAccessNote, routeName, statusDot } from "../../../utils/link-status"
import type { MachineView } from "../../../composables/useLinkMachines"
import LinkApps from "./LinkApps.vue"
import LinkFailureNote from "./LinkFailureNote.vue"

defineEmits<{ trace: [traceId: string] }>()
// On the Drop connect page, the empty state names only the command that page needs.
defineProps<{ forDrop?: boolean }>()
const { machines, selectedId, pairing, offer, answerOffer, networkAccess, forget, reconnect } = useLinkMachines()
const now = useClock(1000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "week" }, now.value)
const forgetting = ref<MachineView>()
const trying = computed(() => pairing.value?.steps.some(step => step.state !== "done") || machines.value.some(machine => machine.status.state !== "open"))
const note = computed(() => trying.value ? networkAccessNote(networkAccess.value) : null)
const stepIcon = { waiting: "i-mingcute-loading-line", done: "i-lucide-check", failed: "i-lucide-x" } as const

async function confirmForget() {
  await forget(forgetting.value!.id)
  forgetting.value = undefined
}
</script>

<template>
  <section aria-labelledby="link-machines" class="flex flex-col gap-3">
    <h2 id="link-machines" class="font-medium text-highlighted">Machines</h2>

    <p v-if="note" class="text-xs" role="status">{{ note }}</p>

    <div v-if="offer" class="flex flex-col gap-3 rounded-lg border border-default p-3" role="group" aria-labelledby="link-offer">
      <p id="link-offer" class="font-medium">Pair this browser with {{ offer.label ?? "this computer" }}?</p>
      <p class="text-xs text-muted">Continue only if you made this link yourself on that computer. Someone else's link would connect you to their computer.</p>
      <div class="flex gap-2">
        <UiButton size="sm" label="Pair" @click="answerOffer(true)" />
        <UiButton size="sm" variant="ghost" label="Not mine" @click="answerOffer(false)" />
      </div>
    </div>

    <div v-if="pairing" class="flex flex-col gap-2 rounded-lg border border-default p-3" aria-live="polite">
      <p class="font-medium">Pairing{{ pairing.label ? ` with ${pairing.label}` : "" }}</p>
      <ol class="flex flex-col gap-1 text-xs">
        <li v-for="step in pairing.steps" :key="step.name" class="flex items-start gap-2">
          <UiIcon
            :name="stepIcon[step.state]" class="mt-0.5 shrink-0"
            :class="{ 'text-muted motion-safe:animate-spin': step.state === 'waiting' && !pairing.failure, 'text-dimmed': step.state === 'waiting' && pairing.failure, 'text-error': step.state === 'failed' }"
          />
          <span :class="step.state === 'waiting' && 'text-muted'">{{ step.name }}<span v-if="step.detail" class="text-muted"> · {{ step.detail }}</span></span>
        </li>
      </ol>
      <LinkFailureNote v-if="pairing.failure" v-bind="pairing.failure" @trace="$emit('trace', $event)" />
    </div>

    <div v-if="!machines.length && !pairing && !offer" class="everyplace-empty">
      <template v-if="forDrop">
        <p class="text-muted">No computer is paired with this browser yet. On the computer, run this and paste the link it prints below.</p>
        <p><code class="font-mono text-xs">everyplace link pair --drop</code></p>
      </template>
      <p v-else class="text-muted">On the machine, run one of these and open the link it prints in this browser.</p>
      <dl v-if="!forDrop" class="flex flex-col gap-2 text-xs">
        <div><dt class="text-muted">Watch sessions</dt><dd><code class="font-mono">everyplace link pair</code></dd></div>
        <div><dt class="text-muted">Watch and send messages</dt><dd><code class="font-mono">everyplace link pair --send</code></dd></div>
      </dl>
    </div>

    <ul v-if="machines.length" class="flex flex-col">
      <li v-for="machine in machines" :key="machine.id" class="flex flex-col gap-2 border-t border-default py-3 last:border-b">
        <div class="flex items-start justify-between gap-2">
          <button
            type="button" class="flex min-w-0 items-center gap-2 text-left font-medium hover:text-highlighted"
            :aria-pressed="selectedId === machine.id" @click="selectedId = machine.id"
          >
            <span class="everyplace-dot" :data-state="statusDot(machine.status)" :class="!statusDot(machine.status) && 'border border-current text-muted'" />
            <span class="truncate" :class="selectedId === machine.id && 'underline decoration-1 underline-offset-4'">{{ machine.label }}</span>
          </button>
          <div class="flex shrink-0 gap-1">
            <UiButton size="sm" variant="ghost" icon="i-lucide-refresh-cw" :aria-label="`Reconnect ${machine.label}`" @click="reconnect(machine.id)" />
            <UiButton size="sm" variant="ghost" icon="i-lucide-trash-2" :aria-label="`Forget ${machine.label}`" @click="forgetting = machine" />
          </div>
        </div>
        <p class="text-xs" :class="machine.status.state === 'blocked' ? 'text-error' : 'text-default'" aria-live="polite">{{ describeStatus(machine.status, now.getTime()) }}</p>
        <LinkFailureNote
          v-if="machine.status.error && machine.status.state !== 'open'"
          :code="machine.status.error.code" :message="machine.status.error.message" :trace-id="machine.status.error.traceId"
          @trace="$emit('trace', $event)"
        />
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
          <dt class="text-muted">Route</dt>
          <dd>{{ machine.status.route ? routeName(machine.status.route.route) : "–" }}</dd>
          <dt class="text-muted">Envelope</dt>
          <dd>{{ machine.status.route ? (machine.status.route.needsEnvelope ? "On" : "Off") : "–" }}</dd>
          <dt class="text-muted">Last answered</dt>
          <dd>{{ machine.lastAnsweredAt ? ago(machine.lastAnsweredAt) : "Not yet" }}</dd>
          <dt class="text-muted">Scopes</dt>
          <dd class="flex gap-1"><UiBadge v-for="scope in machine.scopes" :key="scope" :label="scope" size="sm" /></dd>
        </dl>
        <LinkApps v-if="!forDrop" :machine="machine" />
      </li>
    </ul>

    <UiModal v-if="forgetting" :open="true" title="Forget this machine?" :description="`This browser drops its key and credential for ${forgetting.label}. Pair again with everyplace link pair; revoke it on the machine with everyplace link revoke.`" @update:open="forgetting = undefined">
      <template #footer>
        <div class="flex justify-end gap-2">
          <UiButton variant="ghost" label="Keep it" @click="forgetting = undefined" />
          <UiButton color="error" label="Forget machine" @click="confirmForget" />
        </div>
      </template>
    </UiModal>
  </section>
</template>
