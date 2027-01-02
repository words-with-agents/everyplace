import { agents, type Agent } from "./agents.ts"
import { skillDescription } from "./skill-fields.ts"
import type { Item, Machine } from "../server/utils/everyplace.ts"

/** Tokens estimated from characters, at four characters a token. */
export const estimateTokens = (chars: number) => Math.round(chars / 4)

export type DoctorItem = Item & { bodyLength?: number }
// Match SQLite length() for summaries, including astral characters.
export function itemBodyLength(item: DoctorItem) {
  if (item.bodyLength !== undefined) return item.bodyLength
  return item.body.length - (item.body.match(/[\u{10000}-\u{10FFFF}]/gu)?.length ?? 0)
}

type Report = { revision: number; items: DoctorItem[]; machines: Machine[] }

function instructionStatus(files: NonNullable<Machine["agentFiles"]>[number] | undefined) {
  if (files?.error && !files.memory) return "unreadable"
  const file = files?.instructions
  if (!file) return
  if (file.held) return file.held
  if (!file.exists) return "missing"
  return file.everyplace ? "managed" : "local"
}

export function agentSetup(machine: Machine) {
  const { setup, agentFiles, doctor } = machine
  return agents.flatMap(({ id, name }) => {
    const files = agentFiles?.find(entry => entry.agent === id)
    const skills = id === "gemini" ? undefined : setup?.skills[id]
    const mcp = id === "gemini" ? undefined : doctor?.result?.mcp?.[id]
    if (!files && !skills && !mcp?.configured && mcp !== null) return []
    return [{
      id, name, skills, mcp,
      route: id === "claude" || id === "codex" ? setup?.routing[id] : undefined,
      instructions: instructionStatus(files),
      memoryFiles: files?.memory?.files,
    }]
  })
}

const heldReasons = new Set(["symlink", "not-a-file", "removed", "edited"])
export type AgentCell = { id: Agent; name: string; state: "sync" | "behind" | "attention" | "none" | "unknown"; label: string; word?: string }

const exclusionCache = new WeakMap<Machine["exclusions"], Set<string>>()
function exclusionSet(exclusions: Machine["exclusions"]) {
  let set = exclusionCache.get(exclusions)
  if (!set) {
    set = new Set()
    for (let i = 0; i < exclusions.length; i++) {
      const e = exclusions[i]!
      set.add(`${e.itemId}\0${e.agent}`)
    }
    exclusionCache.set(exclusions, set)
  }
  return set
}

const instructionCache = new WeakMap<readonly Item[], Item[]>()
function instructionItems(items: readonly Item[]) {
  let list = instructionCache.get(items)
  if (!list) {
    list = items.filter(item => item.kind === "instruction")
    instructionCache.set(items, list)
  }
  return list
}

/** A file Everyplace left alone matters only when the library has an instruction this agent should get on this computer. */
function wantsInstructions(machine: Machine, agent: string, instructions: readonly Item[]) {
  if (!instructions.length) return false
  if (!machine.exclusions.length) return true
  const excluded = exclusionSet(machine.exclusions)
  for (let i = 0; i < instructions.length; i++) {
    if (!excluded.has(`${instructions[i]!.id}\0${agent}`)) return true
  }
  return false
}

/** One mark per agent on a computer: in sync, behind, needs a look, not found, or not reported yet. */
export function agentCells(machine: Machine, revision: number, items: Item[], setup = agentSetup(machine)): AgentCell[] {
  let instructions: Item[] | undefined
  const reported = machine.revision >= 0 && (machine.setup || machine.agentFiles)
  return agents.map(({ id, name }): AgentCell => {
    const row = setup.find(entry => entry.id === id)
    if (!reported) return { id, name, state: "unknown", label: "Not reported yet" }
    if (!row) return { id, name, state: "none", label: "Not installed" }
    if (row.mcp === null) return { id, name, state: "attention", word: "MCP unreadable", label: "Couldn't read its MCP settings" }
    if (row.instructions === "unreadable") return { id, name, state: "attention", word: "Unreadable", label: "Couldn't read its instructions" }
    if (row.instructions && heldReasons.has(row.instructions) && wantsInstructions(machine, id, instructions ??= instructionItems(items))) return { id, name, state: "attention", word: "Kept local", label: `Everyplace leaves its instructions alone (${row.instructions})` }
    if (machine.revision < revision) return { id, name, state: "behind", word: `r${machine.revision}`, label: `Has r${machine.revision}, the library is at r${revision}` }
    return { id, name, state: "sync", label: "In sync" }
  })
}
/** The same summary for Console and OAuth. Keep file contents, paths, peers and jobs out. */
export function doctorReport(workspace: Report, built?: number) {
  const computers = workspace.machines.map(machine => {
    const { id, name, revision, lastSeen, conflict, diskFree, memoryFree, setup, doctor } = machine
    return { id, name, revision, lastSeen, conflict, diskFree, memoryFree, setup, doctor, agents: agentSetup(machine) }
  })
  return { revision: workspace.revision, computers, findings: diagnose(workspace, Date.now(), built), startup: startupCost(workspace) }
}

const GB = 1024 ** 3
/** Below this, Doctor warns that a computer is low on disk. */
export const LOW_DISK = 10 * GB
const hours = (ms: number) => {
  const h = ms / 3_600_000
  return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))} min` : h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} days`
}

export type Finding = { level: "act" | "watch"; icon: string; title: string; detail: string; view: "computers" | "skills" | "instructions" | "connections" | "scripts"; action: string }

export function diagnoseItems(items: DoctorItem[]): Finding[] {
  const list: Finding[] = []
  for (const item of items) {
    if (item.kind !== "skill") continue
    if (!skillDescription(item.body).trim())
      list.push({ level: "act", icon: "i-lucide-text-cursor-input", title: `${item.name} has no description`, detail: "Agents decide when to load a skill from its description. Without one it may never be used.", view: "skills", action: "Open skills" })
    const length = itemBodyLength(item)
    if (length > 40_000)
      list.push({ level: "watch", icon: "i-lucide-file-text", title: `${item.name} is long`, detail: `About ${Math.round(estimateTokens(length) / 1000)}k tokens each time it loads. Move reference material into separate files.`, view: "skills", action: "Open skills" })
  }
  return list
}

const programs = { everyplace: "Everyplace sync", claude: "Claude's Teleproxy", codex: "Codex's Teleproxy", pool: "the Teleproxy account pool" }
/** Main changes daily, so a computer a few days behind is normal. */
const STALE_BUILD = 3 * 86_400_000

/** The programs on a computer that are more than a few days older than the site, which was built at `built`. */
function staleBuilds({ setup }: Machine, built: number) {
  if (!setup) return []
  const builds = setup.builds ?? { everyplace: null }
  return (Object.keys(programs) as (keyof typeof programs)[])
    .filter(key => builds[key] !== undefined && built - (builds[key] ?? 0) > STALE_BUILD)
    .map(key => builds[key] ? `${programs[key]} (${hours(built - builds[key])} behind)` : programs[key])
}

/** `built` is when the site itself was built. Without it, old programs aren't reported. */
export function diagnoseMachines(workspace: Report, t = Date.now(), built?: number): Finding[] {
  const list: Finding[] = []
  if (!workspace.machines.length) return list
  let instructions: Item[] | undefined
  for (const m of workspace.machines) {
    const away = t - m.lastSeen
    const online = away < 120_000
    if (m.conflict)
      list.push({ level: "act", icon: "i-lucide-files", title: `${m.name} kept local changes`, detail: "Run everyplace sync there to see which files need your attention. Back up or move them to let Everyplace update them.", view: "computers", action: "Open computers" })
    else if (m.revision < 0)
      list.push({ level: "act", icon: "i-lucide-refresh-cw-off", title: `${m.name} hasn't synced yet`, detail: "Run everyplace sync --watch on it so it receives the library.", view: "computers", action: "Open computers" })
    else if (online && m.revision < workspace.revision)
      list.push({ level: "act", icon: "i-lucide-refresh-cw", title: `${m.name} is online but behind`, detail: `It runs r${m.revision}; the profile is at r${workspace.revision}. Restart everyplace sync --watch on it.`, view: "computers", action: "Open computers" })
    else if (!online && away > 7 * 86_400_000)
      list.push({ level: "watch", icon: "i-lucide-moon", title: `${m.name} has been away for ${hours(away)}`, detail: "It catches up when it reconnects. Remove it if you no longer use it.", view: "computers", action: "Open computers" })
    const stale = built ? staleBuilds(m, built) : []
    if (stale.length)
      list.push({ level: "watch", icon: "i-lucide-package", title: `${m.name} runs an old Everyplace build`, detail: `It misses recent fixes. Install the current version and restart: ${stale.join(", ")}.`, view: "computers", action: "Open computers" })
    const result = m.doctor?.result
    if (result?.changed === null)
      list.push({ level: "act", icon: "i-lucide-files", title: `Couldn’t check files on ${m.name}`, detail: "Check that Everyplace can read its profile folder, then run Doctor again.", view: "computers", action: "Open computers" })
    else if (result?.changed && !m.conflict)
      list.push({ level: "act", icon: "i-lucide-files", title: `${m.name} has changes on disk`, detail: `${result.changed} ${result.changed === 1 ? "file or link differs" : "files or links differ"} from the last sync. Back up your edits before syncing again.`, view: "computers", action: "Open computers" })
    if (m.agentFiles?.length) {
      const blockedAgents = new Set<string>()
      for (const file of m.agentFiles) {
        if (file.error && !file.memory) {
          blockedAgents.add(file.agent)
          continue
        }
        if (!file.instructions?.held) continue
        instructions ??= instructionItems(workspace.items)
        if (wantsInstructions(m, file.agent, instructions)) blockedAgents.add(file.agent)
      }
      const affected = blockedAgents.size ? agents.filter(({ id }) => blockedAgents.has(id)) : []
      if (affected.length)
        list.push({ level: "watch", icon: "i-lucide-file-text", title: `Review instructions on ${m.name}`, detail: `Everyplace left these files alone or couldn't read them. Check ${affected.map(row => row.name).join(", ")} before changing anything.`, view: "instructions", action: "Open instructions" })
    }
    if (result?.mcp && Object.values(result.mcp).includes(null))
      list.push({ level: "watch", icon: "i-lucide-plug", title: `Couldn’t read MCP settings on ${m.name}`, detail: "Check the agent configuration on this computer and run Doctor again.", view: "connections", action: "Open connections" })
    if (result?.files?.settings === "conflict")
      list.push({ level: "watch", icon: "i-lucide-settings", title: `Review agent settings on ${m.name}`, detail: "Check agent-settings.json against the enrolled Codex and Claude preferences. Local edits take priority.", view: "scripts", action: "Open scripts" })
    const local = result?.files?.skills
    if (local === null || local?.issues)
      list.push({ level: "watch", icon: "i-lucide-files", title: `Check local skill files on ${m.name}`, detail: "Everyplace couldn’t verify the local files or their recovery copies. Run everyplace sidecars check on this computer.", view: "skills", action: "Open skills" })
    if (m.diskFree != null && m.diskFree < LOW_DISK)
      list.push({ level: m.diskFree < 2 * GB ? "act" : "watch", icon: "i-lucide-hard-drive", title: `${m.name} is low on disk`, detail: `${(m.diskFree / GB).toFixed(1)} GB free. Builds and caches start failing near zero.`, view: "computers", action: "Open computers" })
    const pressure = m.setup?.memoryPressure
    if (pressure ? pressure !== "normal" : m.memoryFree != null && m.memoryFree < GB) {
      const reading = pressure ? `Memory pressure was ${pressure === "critical" ? "critical" : "elevated"}` : `${Math.round(m.memoryFree! / 1024 ** 2)} MB free`
      list.push({ level: "watch", icon: "i-lucide-memory-stick", title: `${m.name} is short on memory`, detail: `${reading} when it last reported. Jobs there may wait or slow down.`, view: "computers", action: "Open computers" })
    }
  }
  return list
}

export function mergeFindings(machineFindings: readonly Finding[], itemFindings: readonly Finding[]): Finding[] {
  const act: Finding[] = []
  const watch: Finding[] = []
  for (const finding of machineFindings) (finding.level === "act" ? act : watch).push(finding)
  for (const finding of itemFindings) (finding.level === "act" ? act : watch).push(finding)
  return [...act, ...watch]
}

export function diagnose(workspace: Report, t = Date.now(), built?: number) {
  return mergeFindings(diagnoseMachines(workspace, t, built), diagnoseItems(workspace.items))
}

// What every session pays up front: each skill's description, plus instructions in full.
export function startupCost(workspace: Pick<Report, "items">) {
  const rows = workspace.items
    .filter((item) => item.kind === "skill" || item.kind === "instruction")
    .map((item) => ({
      name: item.name,
      kind: item.kind,
      tokens: estimateTokens(item.kind === "skill" ? skillDescription(item.body).length + item.name.length : itemBodyLength(item)),
    }))
    .sort((a, b) => b.tokens - a.tokens)
  const total = rows.reduce((sum, row) => sum + row.tokens, 0)
  return { rows: rows.slice(0, 8), total, max: Math.max(1, rows[0]?.tokens ?? 0), more: Math.max(0, rows.length - 8) }
}
