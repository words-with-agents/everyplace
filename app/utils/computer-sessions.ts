import type { ComputerSession } from "../../shared/computer-activity.ts"
import { utcDay, windowDays, type UsageRange } from "../../shared/usage-view.ts"

export const sessionDay = (row: ComputerSession) => utcDay(row.updatedAt)

export function sessionHistory(rows: ComputerSession[], range: UsageRange, now: number) {
  const days = windowDays(range, now).map(day => ({ day, count: 0, agents: new Map<string, number>() }))
  const byDay = new Map(days.map(day => [day.day, day]))
  const agents = new Map<string, number>()
  const starts = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
  const computers = new Map<string, Map<string, number>>()
  let count = 0
  for (const row of rows) {
    if (byDay.has(utcDay(row.startedAt))) {
      const start = new Date(row.startedAt)
      const hours = starts[(start.getUTCDay() + 6) % 7]!
      hours[start.getUTCHours()]!++
    }
    const day = byDay.get(sessionDay(row))
    if (!day) continue
    const { agent } = row
    let byMachine = computers.get(agent)
    if (!byMachine) computers.set(agent, byMachine = new Map())
    byMachine.set(row.machineId, (byMachine.get(row.machineId) ?? 0) + 1)
    day.count++
    day.agents.set(agent, (day.agents.get(agent) ?? 0) + 1)
    agents.set(agent, (agents.get(agent) ?? 0) + 1)
    count++
  }
  return { days, agents, computers, starts, busiest: Math.max(...starts.flat()), count, peak: Math.max(1, ...days.map(day => day.count)) }
}

const DAY = 86_400_000

export function sessionTrack(rows: ComputerSession[], now: number) {
  const ends: number[] = []
  const bars = []
  const first = now - DAY
  for (const row of rows.toSorted((a, b) => a.startedAt - b.startedAt)) {
    const end = row.status === "running" || row.status === "waiting" ? now : Math.min(row.updatedAt, now)
    if (end < first || row.startedAt > now) continue
    // Keep an instant event clickable, including one reported at the right edge.
    const left = Math.min(99, Math.max(0, (row.startedAt - first) / DAY * 100))
    const width = Math.max(1, (end - first) / DAY * 100 - left)
    let lane = ends.findIndex(right => right <= left)
    if (lane < 0) lane = ends.length
    ends[lane] = left + width
    bars.push({ row, left, width, lane })
  }
  return { bars, lanes: Math.max(1, ends.length) }
}

export function agentName(agent: string) {
  if (agent === "codex") return "Codex"
  if (agent === "claude") return "Claude Code"
  return agent
}

export const sessionStates = {
  done: { label: "Finished", color: "bg-quiet" },
  running: { label: "Running", color: "bg-inverted" },
  waiting: { label: "Needs input", color: "bg-action" },
  failed: { label: "Failed", color: "bg-action ring-1 ring-inverted" },
  idle: { label: "Idle", color: "bg-surface ring-1 ring-quiet" },
}

export const sessionTitle = (s: ComputerSession) => s.title || s.question?.text || s.project || agentName(s.agent) + " session"

export function agentColor(agent: string) {
  if (agent === "codex") return "bg-inverted"
  if (agent === "claude") return "bg-action"
  return "bg-quiet"
}
