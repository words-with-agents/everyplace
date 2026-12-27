<script setup lang="ts">
// Every hop of one trace on one time axis: what this browser recorded and what the machine did, merged.
import { formatTimeAgo } from "@vueuse/core"
import { formatMs, slowestLine, timeline } from "../../../utils/link-trace"
import LinkFailureNote from "./LinkFailureNote.vue"

const emit = defineEmits<{ select: [traceId: string] }>()
const { items, selected, merged, machineError } = useLinkTraces()
const now = useClock(5000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "week" }, now.value)
const axis = computed(() => timeline(merged.value))
const summary = computed(() => slowestLine(merged.value, axis.value.total))
const hasMachine = computed(() => merged.value.some(span => span.side === "machine"))
const kindIcon = { pair: "i-lucide-link", connect: "i-lucide-plug", request: "i-lucide-arrow-right-left", send: "i-lucide-send-horizontal" } as const
const percent = (ms: number) => axis.value.total ? (ms / axis.value.total) * 100 : 0
</script>

<template>
  <section aria-labelledby="link-trace" class="flex min-w-0 flex-col gap-3">
    <h2 id="link-trace" class="font-medium text-highlighted">Trace</h2>

    <div v-if="selected" class="flex flex-col gap-3 rounded-lg border border-default p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="font-medium">{{ selected.label }}</p>
        <div class="flex items-center gap-1">
          <UiCopyButton :value="selected.id" :label="selected.id.slice(0, 12)" size="xs" variant="ghost" class="font-mono" />
          <UiButton size="sm" variant="ghost" icon="i-lucide-refresh-cw" aria-label="Load the machine's spans again" @click="emit('select', selected.id)" />
        </div>
      </div>
      <p v-if="summary" class="text-xs">{{ summary }}</p>
      <LinkFailureNote v-if="machineError" :code="machineError.code" message="Couldn’t load the machine's spans" :trace-id="machineError.traceId" />
      <p v-else-if="!hasMachine" class="text-xs text-muted">Only this browser's hops so far; the machine recorded none for this trace or has not answered.</p>
      <div class="flex gap-4 text-xs text-muted" aria-hidden="true">
        <span class="inline-flex items-center gap-1.5"><span class="h-2 w-3 rounded-sm bg-inverted" />This browser</span>
        <span class="inline-flex items-center gap-1.5"><span class="h-2 w-3 rounded-sm bg-(--quiet)" />Machine</span>
      </div>
      <ol class="flex flex-col text-xs" aria-label="Hops">
        <li v-for="row in axis.rows" :key="row.span.spanId" class="flex flex-col">
          <p v-if="row.gap >= 1" class="py-0.5 font-mono text-dimmed" :style="{ paddingInlineStart: `${row.depth * 0.5 + 0.25}rem` }">gap {{ formatMs(row.gap) }}</p>
          <div class="grid grid-cols-[minmax(0,12.5rem)_minmax(0,1fr)_3.5rem] items-center gap-2 py-1">
            <span class="truncate font-mono" :style="{ paddingInlineStart: `${row.depth * 0.5}rem` }" :title="`${row.span.name} · ${row.span.side} · ${row.span.hop}`">
              {{ row.span.name }}
            </span>
            <span class="relative h-2.5 rounded-sm bg-muted">
              <span
                class="absolute inset-y-0 min-w-0.5 rounded-sm" :class="row.span.side === 'device' ? 'bg-inverted' : 'bg-(--quiet)'"
                :style="{ left: `${percent(row.offset)}%`, width: `${percent(row.duration)}%` }"
              />
            </span>
            <span class="truncate text-right font-mono tabular-nums" :class="row.span.code !== 'ok' && 'text-error'" :title="row.span.code">
              {{ row.span.code === "ok" ? formatMs(row.duration) : row.span.code }}
            </span>
          </div>
        </li>
      </ol>
    </div>
    <p v-else class="text-xs text-muted">Choose a trace below, or a trace link on a message or an error.</p>

    <h3 class="text-xs font-medium text-muted">Last {{ items.length }} traces</h3>
    <p v-if="!items.length" class="text-xs text-muted">Connections, requests and sends show up here as they happen.</p>
    <ul v-else class="-mx-2 flex max-h-80 flex-col overflow-y-auto text-xs">
      <li v-for="item in items" :key="item.id">
        <button
          type="button" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-(--ui-border-inverted)"
          :class="selected?.id === item.id && 'bg-muted'" :aria-current="selected?.id === item.id || undefined" @click="emit('select', item.id)"
        >
          <UiIcon :name="item.kind ? kindIcon[item.kind] : 'i-lucide-circle-dashed'" class="shrink-0 text-muted" />
          <span class="min-w-0 truncate" :class="selected?.id === item.id && 'text-highlighted'">{{ item.label }}</span>
          <span v-if="item.error" class="shrink-0 font-mono text-error">{{ item.error }}</span>
          <span class="ms-auto shrink-0 text-muted tabular-nums">{{ ago(item.startMs) }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>
