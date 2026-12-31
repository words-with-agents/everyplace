<script setup lang="ts">
import type { Row } from "../../../utils/link-transcript"

defineProps<{ row: Row, hasTrace: boolean }>()
const emit = defineEmits<{ trace: [traceId: string] }>()

const textExpanded = ref(false)
const expandedTools = shallowRef<Set<string> | null>(null)
const openedTools = shallowRef<Set<string> | null>(null)

const who = (role: string) => role === "user" ? "User" : role === "assistant" ? "Agent" : role

function isToolOpen(id: string) {
  return openedTools.value?.has(id) ?? false
}

function onToolToggle(id: string, event: Event) {
  const target = event.target
  const open = typeof target === "object" && target !== null && "open" in target ? Boolean(target.open) : false
  if (open === isToolOpen(id)) return
  const next = new Set(openedTools.value)
  if (open) next.add(id)
  else next.delete(id)
  openedTools.value = next.size ? next : null
}

function isToolExpanded(id: string) {
  return expandedTools.value?.has(id) ?? false
}

function toggleTool(id: string) {
  const next = new Set(expandedTools.value)
  if (!next.delete(id)) next.add(id)
  expandedTools.value = next.size ? next : null
}
</script>

<template>
  <article class="flex flex-col gap-1.5">
    <header class="flex items-center gap-2 text-xs text-muted">
      <span class="font-medium" :class="row.role === 'user' ? 'text-highlighted' : ''">{{ who(row.role) }}</span>
      <time :datetime="row.iso" class="tabular-nums">{{ row.timeText }}</time>
      <button v-if="hasTrace && row.traceId" type="button" class="font-mono underline decoration-dotted underline-offset-2 hover:text-default" @click="emit('trace', row.traceId)">trace</button>
    </header>
    <template v-if="row.textClip">
      <p class="whitespace-pre-wrap wrap-anywhere">{{ textExpanded ? row.text : row.textClip.short }}</p>
      <button v-if="row.textClip.cut" type="button" class="self-start text-xs text-muted underline underline-offset-2 hover:text-default" @click="textExpanded = !textExpanded">
        {{ textExpanded ? "Show less" : "Show all" }}
      </button>
    </template>
    <details v-for="tool in row.tools" :key="tool.id" class="group rounded-md bg-muted text-xs" @toggle="onToolToggle(tool.id, $event)">
      <summary class="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5 [&::-webkit-details-marker]:hidden">
        <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-dimmed transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none" />
        <span class="shrink-0 font-mono font-medium">{{ tool.name }}</span>
        <span class="min-w-0 truncate font-mono text-muted">{{ tool.summary }}</span>
        <UiIcon v-if="tool.result?.error" name="i-lucide-circle-alert" class="ms-auto shrink-0 text-error" aria-label="Failed" />
      </summary>
      <div v-if="isToolOpen(tool.id)" class="flex flex-col gap-2 border-t border-default px-2 py-2">
        <pre class="font-mono whitespace-pre-wrap wrap-anywhere text-muted">{{ tool.input }}</pre>
        <template v-if="tool.result">
          <pre class="font-mono whitespace-pre-wrap wrap-anywhere" :class="tool.result.error && 'text-error'">{{ isToolExpanded(tool.id) ? tool.result.text : (tool.resultClip?.short ?? tool.result.text) }}</pre>
          <button v-if="tool.resultClip?.cut" type="button" class="self-start text-muted underline underline-offset-2 hover:text-default" @click="toggleTool(tool.id)">
            {{ isToolExpanded(tool.id) ? "Show less" : "Show the whole result" }}
          </button>
        </template>
        <p v-else class="text-muted">No result yet.</p>
      </div>
    </details>
  </article>
</template>
