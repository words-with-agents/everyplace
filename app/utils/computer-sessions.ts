import type { ComputerSession } from "../../shared/computer-activity.ts"
import { utcDay, windowDays, type UsageRange } from "../../shared/usage-view.ts"

const DAY = 86_400_000
const HOUR = 3_600_000

export const sessionDay = (row: ComputerSession) => utcDay(row.updatedAt)

export function sessionHistory(rows: ComputerSession[], range: UsageRange, now: number) {
  const endDayIdx = Math.floor(now / DAY)
  const startDayIdx = endDayIdx - (range - 1)
  const startMs = startDayIdx * DAY
  const endMs = (endDayIdx + 1) * DAY
  const days = windowDays(range, now).map(day => ({ day, count: 0, agents: new Map<string, number>() }))
  const agents = new Map<string, number>()
  const starts = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
  const computers = new Map<string, Map<string, number>>()
  let count = 0
  for (const row of rows) {
    const startedAt = row.startedAt
    if (startedAt >= startMs && startedAt < endMs) {
      const dayNum = Math.floor(startedAt / DAY)
      // 1970-01-01 was Thursday (index 3 in a Monday-first week).
      const hours = starts[((dayNum + 3) % 7 + 7) % 7]
      const hour = Math.floor((startedAt - dayNum * DAY) / HOUR)
      if (hours) hours[hour] = (hours[hour] ?? 0) + 1
    }
    const updatedAt = row.updatedAt
    if (updatedAt < startMs || updatedAt >= endMs) continue
    const day = days[Math.floor((updatedAt - startMs) / DAY)]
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
  let busiest = 0
  for (const hours of starts) {
    for (const n of hours) if (n > busiest) busiest = n
  }
  let peak = 1
  for (const day of days) if (day.count > peak) peak = day.count
  return { days, agents, computers, starts, busiest, count, peak }
}

export function sessionTrack(rows: ComputerSession[], now: number) {
  const ends: number[] = []
  const bars = []
  const first = now - DAY
  const recent: ComputerSession[] = []
  for (const row of rows) {
    const end = row.status === "running" || row.status === "waiting" ? now : Math.min(row.updatedAt, now)
    if (end >= first && row.startedAt <= now) recent.push(row)
  }
  recent.sort((a, b) => a.startedAt - b.startedAt)
  for (const row of recent) {
    const end = row.status === "running" || row.status === "waiting" ? now : Math.min(row.updatedAt, now)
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
