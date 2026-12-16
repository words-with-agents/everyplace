<script setup lang="ts">
// The numbers worth watching while trying the link: how fast pairing connects, how fast a new transcript
// line shows, what made the connection drop, and which route carries it.
import { mixedContentNote, routeName } from "../../../utils/link-status"
import { formatMs } from "../../../utils/link-trace"

const { checks, selected } = useLinkMachines()
const route = computed(() => selected.value?.status.route ?? null)
const median = computed(() => {
  const sorted = checks.writtenToShownMs.toSorted((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null
})
const note = computed(() => mixedContentNote(location.protocol, route.value, selected.value?.status.error?.code ?? null))
const causes = computed(() => [...new Set(checks.reconnects.map(r => r.cause))].join(", "))
</script>

<template>
  <section aria-label="Checks" class="flex flex-col gap-2 border-y border-default py-3">
    <dl class="flex flex-wrap gap-x-8 gap-y-2 text-xs">
      <div class="flex gap-2">
        <dt class="text-muted">Link to connected</dt>
        <dd class="font-mono tabular-nums">{{ checks.pairToConnectedMs === null ? "–" : formatMs(checks.pairToConnectedMs) }}</dd>
      </div>
      <div class="flex gap-2">
        <dt class="text-muted">Line written to shown</dt>
        <dd class="font-mono tabular-nums">
          {{ median === null ? "–" : formatMs(median) }}<span v-if="checks.writtenToShownMs.length > 1" class="font-sans text-muted"> median of {{ checks.writtenToShownMs.length }}</span>
        </dd>
      </div>
      <div class="flex gap-2">
        <dt class="text-muted">Reconnects this visit</dt>
        <dd class="font-mono tabular-nums">{{ checks.reconnects.length }}<span v-if="causes" class="text-muted"> ({{ causes }})</span></dd>
      </div>
      <div class="flex gap-2">
        <dt class="text-muted">Route</dt>
        <dd>{{ route ? `${routeName(route.route)}, envelope ${route.needsEnvelope ? "on" : "off"}` : "–" }}</dd>
      </div>
    </dl>
    <p v-if="note" class="text-xs text-error">{{ note }}</p>
  </section>
</template>
