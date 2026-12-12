<script setup lang="ts">
// Doctor reads only what the workspace already knows, what computers last reported and what the library holds, and
// ranks what needs a person first. Context cost estimates tokens as characters / 4.
import LocalReport from "./LocalReport.vue"
import { useNow } from "@vueuse/core"
import type { View, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ go: [view: View] }>()
const now = useNow({ interval: 30_000 })

const GB = 1024 ** 3
const hours = (ms: number) => {
  const h = ms / 3_600_000
  return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`
}
const descriptionOf = (body: string) => body.match(/^description:\s*(.*)$/m)?.[1]?.trim() ?? ""

type Finding = { level: "act" | "watch"; icon: string; title: string; detail: string; view: View; action: string }
const findings = computed<Finding[]>(() => {
  const list: Finding[] = []
  const t = now.value.getTime()
  for (const m of props.workspace.machines) {
    const away = t - m.lastSeen
    const online = away < 120_000
    if (m.conflict)
      list.push({ level: "act", icon: "i-lucide-files", title: `${m.name} kept local changes`, detail: "Run loadout sync there to see which files need your attention. Back up or move them to let Loadout update them.", view: "computers", action: "Open computers" })
    else if (m.revision < 0)
      list.push({ level: "act", icon: "i-lucide-refresh-cw-off", title: `${m.name} hasn't synced yet`, detail: "Run loadout sync --watch on it so it receives the library.", view: "computers", action: "Open computers" })
    else if (online && m.revision < props.workspace.revision)
      list.push({ level: "act", icon: "i-lucide-refresh-cw", title: `${m.name} is online but behind`, detail: `It runs r${m.revision}; the workspace is at r${props.workspace.revision}. Restart loadout sync --watch on it.`, view: "computers", action: "Open computers" })
    else if (!online && away > 7 * 86_400_000)
      list.push({ level: "watch", icon: "i-lucide-moon", title: `${m.name} has been away for ${hours(away)}`, detail: "It catches up when it reconnects. Remove it if you no longer use it.", view: "computers", action: "Open computers" })
    if (m.diskFree != null && m.diskFree < 10 * GB)
      list.push({ level: m.diskFree < 2 * GB ? "act" : "watch", icon: "i-lucide-hard-drive", title: `${m.name} is low on disk`, detail: `${(m.diskFree / GB).toFixed(1)} GB free. Builds and caches start failing near zero.`, view: "computers", action: "Open computers" })
    if (m.memoryFree != null && m.memoryFree < GB)
      list.push({ level: "watch", icon: "i-lucide-memory-stick", title: `${m.name} is short on memory`, detail: `${Math.round(m.memoryFree / 1024 ** 2)} MB free when it last reported. Jobs there may wait or slow down.`, view: "computers", action: "Open computers" })
  }
  for (const item of props.workspace.items) {
    if (item.kind === "skill" && !descriptionOf(item.body))
      list.push({ level: "act", icon: "i-lucide-text-cursor-input", title: `${item.name} has no description`, detail: "Agents decide when to load a skill from its description. Without one it may never be used.", view: "skills", action: "Open skills" })
    if (item.kind === "skill" && item.body.length > 40_000)
      list.push({ level: "watch", icon: "i-lucide-file-text", title: `${item.name} is long`, detail: `About ${Math.round(item.body.length / 4 / 1000)}k tokens each time it loads. Move reference material into separate files.`, view: "skills", action: "Open skills" })
  }
  return list.sort((a, b) => (a.level === b.level ? 0 : a.level === "act" ? -1 : 1))
})

// What every session pays up front: each skill's description, plus instructions in full.
const startup = computed(() => {
  const rows = props.workspace.items
    .filter((item) => item.kind === "skill" || item.kind === "instruction")
    .map((item) => ({
      name: item.name,
      kind: item.kind,
      tokens: Math.ceil((item.kind === "skill" ? descriptionOf(item.body).length + item.name.length : item.body.length) / 4),
    }))
    .sort((a, b) => b.tokens - a.tokens)
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  return { rows: rows.slice(0, 8), total, max: rows[0]?.tokens ?? 1, more: Math.max(0, rows.length - 8) }
})
</script>

<template>
  <div class="flex flex-col gap-8">
    <div>
      <h1 class="text-3xl font-semibold tracking-tight">Doctor</h1>
      <p class="mt-1.5 text-sm text-muted">Checks this workspace's computers and library, from what each computer last reported.</p>
    </div>

    <section class="flex flex-col gap-3">
      <h2 class="text-sm font-semibold">Findings</h2>
      <div v-if="!findings.length" class="loadout-empty">
        <UIcon name="i-lucide-circle-check" class="size-6 text-muted" />
        <p class="font-medium">Nothing needs attention</p>
        <p class="text-sm text-muted">
          {{ workspace.machines.length ? "No problems in the latest reports." : "Pair a computer to check its disk, memory and sync." }}
        </p>
      </div>
      <ul v-else class="loadout-card divide-y divide-default">
        <li v-for="finding in findings" :key="finding.title" class="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 py-4">
          <UIcon :name="finding.icon" class="mt-0.5 size-4 shrink-0" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
          <div class="min-w-0 flex-1 basis-60">
            <p class="text-sm font-medium">{{ finding.title }}</p>
            <p class="text-sm text-muted">{{ finding.detail }}</p>
          </div>
          <UButton class="rounded-full" color="neutral" variant="outline" size="sm" :label="finding.action" @click="emit('go', finding.view)" />
        </li>
      </ul>
    </section>

    <section v-if="startup.rows.length" class="flex flex-col gap-3">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 class="text-sm font-semibold">Context at startup</h2>
        <p class="text-xs text-muted tabular-nums">About {{ startup.total.toLocaleString("en") }} tokens before the first message</p>
      </div>
      <div class="loadout-card flex flex-col gap-2.5 p-5">
        <div v-for="row in startup.rows" :key="row.kind + row.name" class="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3 text-sm">
          <span class="truncate" :class="row.kind === 'skill' && 'font-mono text-[13px]'">{{ row.name }}</span>
          <span class="h-2 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
            <span class="block h-full rounded-full bg-inverted/70" :style="{ width: `${Math.max(2, (row.tokens / startup.max) * 100)}%` }" />
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ row.tokens.toLocaleString("en") }}</span>
        </div>
        <p v-if="startup.more" class="text-xs text-dimmed">and {{ startup.more }} more</p>
        <p class="border-t border-default pt-3 text-xs text-muted">
          Skills cost their name and description until an agent opens one. Instructions load in full every session.
        </p>
      </div>
    </section>
    <LocalReport />
  </div>
</template>
