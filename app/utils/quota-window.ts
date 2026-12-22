import { quotaStale, remainingTime, type ProxyAccount } from "../../shared/teleproxy.ts"

export const providers = {
  claude: ["Claude", "i-simple-icons-claude"], codex: ["Codex", "i-simple-icons-openai"],
  anthropic: ["Anthropic API", "i-simple-icons-anthropic"], antigravity: ["Antigravity", "i-simple-icons-google"],
} as const

export const accountStates = { ready: "Available", signin: "Sign in", paused: "Paused", unavailable: "Unavailable", untracked: "No quota data", metered: "Metered" }

export const quotaColor = (provider: ProxyAccount["provider"]) => provider === "claude" ? "#dc8d51" : "#ac82c4"

export interface Limit { left: number; renews: number | null }

export function weeklyQuota(a: ProxyAccount, now: number) {
  const stale = quotaStale(a, now)
  const ready = a.state === "ready" && !stale
  const current = (limit: Limit) => limit.renews === null || limit.renews > now
  const week = ready ? a.week : null
  const limit = week && current(week) ? week : null
  const message = a.state !== "ready" ? accountStates[a.state] : stale ? "Out of date" : !week ? "No weekly limit"
    : !limit ? "Updating" : Math.round(limit.left) + "% left"
  return { a, limit, models: ready && a.provider !== "antigravity" ? a.models.filter(current) : [], message }
}

const hour = 3_600_000
const day = 24 * hour
const week = 7 * day
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

/** Percent used per millisecond so far this week. The first day counts as a full one, so one busy hour isn't a trend. */
function pace({ left, renews }: Limit, now: number) {
  return renews === null || renews <= now || renews - now > week ? null : (100 - left) / Math.max(day, now - (renews - week))
}

/**
 * The average left across accounts for the next 7 days at the current pace. An account that runs out hands its
 * work to the others, as Teleproxy does, so the pool is empty only when every account is.
 */
export function quotaForecast(limits: readonly Limit[], now: number) {
  const left = limits.map(limit => limit.left)
  const rates = limits.map(limit => pace(limit, now))
  const paces = rates.map(rate => rate ?? 0)
  const demand = sum(paces)
  const resets = [...new Set(limits.flatMap(({ renews }) => renews && renews > now && renews <= now + week ? [renews] : []))].sort((a, b) => a - b)
  const points: { x: number; y: number; accounts: number[] }[] = []
  const gaps: { from: number; to: number }[] = []
  const add = (x: number) => points.push({ x, y: sum(left) / left.length, accounts: [...left] })
  let at = now
  add(at)
  for (const next of [...new Set([...Array.from({ length: 7 * 24 }, (_, i) => now + (i + 1) * hour), ...resets])].sort((a, b) => a - b)) {
    const need = demand * (next - at)
    const room = sum(left)
    if (need >= room) {
      const out = room ? Math.round(at + room / demand) : at
      left.fill(0)
      const open = gaps.at(-1)
      if (open?.to === out) open.to = next
      else if (out < next) gaps.push({ from: out, to: next })
      if (room && out < next) add(out)
    } else {
      const own = left.map((value, i) => Math.min(value, paces[i]! * (next - at)))
      const extra = (need - sum(own)) / (room - sum(own) || 1)
      left.forEach((value, i) => { left[i] = (value - own[i]!) * (1 - extra) })
    }
    add(next)
    at = next
    if (resets.includes(next)) {
      limits.forEach(({ renews }, i) => { if (renews === next) left[i] = 100 })
      add(next)
    }
  }
  return { points, gaps, resets, paceKnown: !rates.includes(null), left: points[0]!.y, perDay: demand * day / limits.length }
}

/** What the forecast means, in one line. */
export function quotaOutlook({ points, gaps, resets, paceKnown, perDay }: ReturnType<typeof quotaForecast>, now: number) {
  const gap = gaps[0]
  if (gap) {
    const wait = resets.find(reset => reset > gap.from)
    if (gap.from <= now) return { out: true, text: wait ? `Used up. Next reset in ${remainingTime(wait, now)}` : "Used up" }
    const text = `Runs out in ${remainingTime(gap.from, now)}`
    return { out: true, text: wait ? `${text}, ${remainingTime(wait, gap.from)} before the next reset` : text }
  }
  if (!perDay) return { out: false, text: paceKnown ? "Idle" : "Pace unknown" }
  return { out: false, text: `About ${Math.round(points.find(point => point.x === resets[0])!.y)}% left at the next reset` }
}

/** The average left per hour. An account keeps its last reading until the next one. */
export function quotaPast(rows: readonly { account: string; at: number; week: number | null }[], accounts: readonly string[], now: number) {
  const last = new Map<string, number>()
  const points = new Map<number, { x: number; y: number; accounts: (number | null)[] }>()
  for (const row of rows.toSorted((a, b) => a.at - b.at)) {
    if (row.week === null || row.at >= now || !accounts.includes(row.account)) continue
    last.set(row.account, row.week)
    const x = Math.floor(row.at / hour) * hour
    points.set(x, { x, y: sum([...last.values()]) / last.size, accounts: accounts.map(id => last.get(id) ?? null) })
  }
  return [...points.values()]
}
