<script setup lang="ts">
const results = ref<{title: string, detail: string}[]>([])
const message = ref("")
const busy = ref(false)

async function inspect(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  input.value = ""
  results.value = []
  busy.value = true
  try {
    if (file.size > 16 * 1024 * 1024) {
      message.value = "Choose a report smaller than 16 MB."
      return
    }
    const data = JSON.parse(await file.text())
    if (data?.schema === 1 && data.tool?.startsWith("loadsheet")) {
      const { parseReport } = await import("@loadsheet/schema")
      const { findings } = parseReport(data)
      results.value = findings.map(f => ({
        title: [f.item ?? f.pack, f.rule.replaceAll("-", " ")].filter(Boolean).join(" · "),
        detail: f.fixes.map(fix => fix.action.replaceAll("-", " ") + " " + fix.path).join(" · ") || f.level,
      }))
    } else {
      const { normalizeToolList, checkMcpToolList } = await import("is-mcp-ok")
      const list = normalizeToolList(data)
      results.value = checkMcpToolList(list).map(d => ({
        title: [d.tool, d.brief || d.message].filter(Boolean).join(" · "),
        detail: d.fix,
      }))
    }
    const count = results.value.length
    message.value = count ? count + (count === 1 ? " finding" : " findings") : "No issues found in this report."
  } catch {
    message.value = "Choose a Loadsheet report or an MCP tools/list response in JSON format."
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="flex flex-col gap-3">
    <h2 class="text-sm font-semibold">Check a report</h2>
    <div class="loadout-card p-5 text-sm">
      <p class="mb-3 text-muted">Open a Loadsheet report or a list of MCP tools. The file stays in this browser.</p>
      <details class="mb-3 text-muted">
        <summary class="cursor-pointer">How to get a report</summary>
        <p class="mt-2">Run <code>npx loadsheet --json &gt; report.json</code> on your computer. For an MCP server, save its <code>tools/list</code> response as JSON.</p>
      </details>
      <input type="file" accept=".json,application/json" aria-label="Choose diagnostic report" class="w-full cursor-pointer file:mr-3 file:cursor-pointer file:rounded-full file:bg-elevated file:px-4 file:py-3" :disabled="busy" @change="inspect" />
      <p v-if="busy || message" role="status" class="mt-3">{{ busy ? "Checking…" : message }}</p>
      <ul class="divide-y divide-default">
        <li v-for="(row, index) in results" :key="index" class="py-3 wrap-anywhere">
          <p class="font-medium">{{ row.title }}</p>
          <p class="text-muted">{{ row.detail }}</p>
        </li>
      </ul>
    </div>
  </section>
</template>
