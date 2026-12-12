import { estimateTokens } from "@loadsheet/core"
import type { Item, Machine } from "../server/utils/everyplace.ts"

type Report = { revision: number; items: Item[]; machines: Machine[] }

const GB = 1024 ** 3
const hours = (ms: number) => {
  const h = ms / 3_600_000
  return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`
}
const descriptionOf = (body: string) => body.match(/^description:\s*(.*)$/m)?.[1]?.trim() ?? ""

type Finding = { level: "act" | "watch"; icon: string; title: string; detail: string; view: "computers" | "skills"; action: string }
export function diagnose(workspace: Report, t = Date.now()) {
  const list: Finding[] = []
  for (const m of workspace.machines) {
    const away = t - m.lastSeen
    const online = away < 120_000
    if (m.conflict)
      list.push({ level: "act", icon: "i-lucide-files", title: `${m.name} kept local changes`, detail: "Run everyplace sync there to see which files need your attention. Back up or move them to let Everyplace update them.", view: "computers", action: "Open computers" })
    else if (m.revision < 0)
      list.push({ level: "act", icon: "i-lucide-refresh-cw-off", title: `${m.name} hasn't synced yet`, detail: "Run everyplace sync --watch on it so it receives the library.", view: "computers", action: "Open computers" })
    else if (online && m.revision < workspace.revision)
      list.push({ level: "act", icon: "i-lucide-refresh-cw", title: `${m.name} is online but behind`, detail: `It runs r${m.revision}; the workspace is at r${workspace.revision}. Restart everyplace sync --watch on it.`, view: "computers", action: "Open computers" })
    else if (!online && away > 7 * 86_400_000)
      list.push({ level: "watch", icon: "i-lucide-moon", title: `${m.name} has been away for ${hours(away)}`, detail: "It catches up when it reconnects. Remove it if you no longer use it.", view: "computers", action: "Open computers" })
    const result = m.doctor?.result
    if (result?.changed === null)
      list.push({ level: "act", icon: "i-lucide-files", title: `Couldn’t check files on ${m.name}`, detail: "Check that Everyplace can read its workspace folder, then run Doctor again.", view: "computers", action: "Open computers" })
    else if (result?.changed && !m.conflict)
      list.push({ level: "act", icon: "i-lucide-files", title: `${m.name} has changes on disk`, detail: `${result.changed} ${result.changed === 1 ? "file or link differs" : "files or links differ"} from the last sync. Back up your edits before syncing again.`, view: "computers", action: "Open computers" })
    if (m.diskFree != null && m.diskFree < 10 * GB)
      list.push({ level: m.diskFree < 2 * GB ? "act" : "watch", icon: "i-lucide-hard-drive", title: `${m.name} is low on disk`, detail: `${(m.diskFree / GB).toFixed(1)} GB free. Builds and caches start failing near zero.`, view: "computers", action: "Open computers" })
    if (m.memoryFree != null && m.memoryFree < GB)
      list.push({ level: "watch", icon: "i-lucide-memory-stick", title: `${m.name} is short on memory`, detail: `${Math.round(m.memoryFree / 1024 ** 2)} MB free when it last reported. Jobs there may wait or slow down.`, view: "computers", action: "Open computers" })
  }
  for (const item of workspace.items) {
    if (item.kind === "skill" && !descriptionOf(item.body))
      list.push({ level: "act", icon: "i-lucide-text-cursor-input", title: `${item.name} has no description`, detail: "Agents decide when to load a skill from its description. Without one it may never be used.", view: "skills", action: "Open skills" })
    if (item.kind === "skill" && item.body.length > 40_000)
      list.push({ level: "watch", icon: "i-lucide-file-text", title: `${item.name} is long`, detail: `About ${Math.round(estimateTokens(item.body.length) / 1000)}k tokens each time it loads. Move reference material into separate files.`, view: "skills", action: "Open skills" })
  }
  return list.sort((a, b) => (a.level === b.level ? 0 : a.level === "act" ? -1 : 1))
}

// What every session pays up front: each skill's description, plus instructions in full.
export function startupCost(workspace: Report) {
  const rows = workspace.items
    .filter((item) => item.kind === "skill" || item.kind === "instruction")
    .map((item) => ({
      name: item.name,
      kind: item.kind,
      tokens: estimateTokens(item.kind === "skill" ? descriptionOf(item.body).length + item.name.length : item.body.length),
    }))
    .sort((a, b) => b.tokens - a.tokens)
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  return { rows: rows.slice(0, 8), total, max: Math.max(1, rows[0]?.tokens ?? 0), more: Math.max(0, rows.length - 8) }
}
