import { quotaStale, remainingTime, type ProxyAccount } from "../../shared/teleproxy-quota.ts"

export const providers = {
  claude: ["Claude", "i-simple-icons-claude"], codex: ["Codex", "i-simple-icons-openai"],
  anthropic: ["Anthropic API", "i-simple-icons-anthropic"], antigravity: ["Antigravity", "i-simple-icons-google"],
} as const

export const accountStates = { ready: "Available", signin: "Sign in", paused: "Paused", unavailable: "Unavailable", untracked: "No quota data", metered: "Metered" }

export const quotaColor = (provider: ProxyAccount["provider"]) => provider === "claude" ? "#dc8d51" : "#ac82c4"

export interface Limit { left: number; renews: number | null }

export function visibleLimit(account: ProxyAccount, limit: Limit | null, now: number) {
  if (!limit || quotaStale(account, now) || (limit.renews !== null && limit.renews <= now)) return false
  return account.state === "ready" || (account.state === "unavailable" && limit.left === 0)
}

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

/** Percent used per millisecond so far this week. The first day counts as a full one, so one busy hour isn't a trend. */
function pace({ left, renews }: Limit, now: number) {
  return renews === null || renews <= now || renews - now > week ? null : (100 - left) / Math.max(day, now - (renews - week))
}

/**
 * The average left across accounts for the next 7 days at the current pace. An account that runs out hands its
 * work to the others, as Teleproxy does, so the pool is empty only when every account is.
 */
export function quotaForecast(limits: readonly Limit[], now: number) {
  const n = limits.length
  const left: number[] = []
  const paces = new Float64Array(n)
  const own = new Float64Array(n)
  const resetMap = new Map<number, number[]>()
  const end = now + week
  let demand = 0
  let room = 0
  let paceKnown = true
  for (let i = 0; i < n; i++) {
    const limit = limits[i]!
    left.push(limit.left)
    room += limit.left
    const rate = pace(limit, now)
    if (rate === null) {
      paceKnown = false
    } else {
      paces[i] = rate
      demand += rate
    }
    const { renews } = limit
    if (renews && renews > now && renews <= end) {
      const list = resetMap.get(renews)
      if (list) list.push(i)
      else resetMap.set(renews, [i])
    }
  }
  const resets = Array.from(resetMap.keys()).sort((a, b) => a - b)
  const points: { x: number; y: number; accounts: number[] }[] = []
  const gaps: { from: number; to: number }[] = []
  const add = (x: number) => points.push({ x, y: room / n, accounts: left.slice() })
  let at = now
  add(at)
  let h = 1
  let r = 0
  const resetLen = resets.length
  while (h <= 168 || r < resetLen) {
    const hTime = h <= 168 ? now + h * hour : Infinity
    const rTime = r < resetLen ? resets[r]! : Infinity
    let next: number
    let isReset = false
    if (rTime < hTime) {
      next = rTime
      r++
      isReset = true
    } else if (hTime < rTime) {
      next = hTime
      h++
    } else {
      next = hTime
      h++
      r++
      isReset = true
    }
    const dt = next - at
    const need = demand * dt
    if (need >= room) {
      const prevRoom = room
      const out = prevRoom ? Math.round(at + prevRoom / demand) : at
      left.fill(0)
      room = 0
      const open = gaps.at(-1)
      if (open?.to === out) open.to = next
      else if (out < next) gaps.push({ from: out, to: next })
      if (prevRoom && out < next) add(out)
    } else {
      let ownSum = 0
      for (let i = 0; i < n; i++) {
        const value = left[i]!
        const used = paces[i]! * dt
        const o = value < used ? value : used
        own[i] = o
        ownSum += o
      }
      const extra = (need - ownSum) / (room - ownSum || 1)
      const keep = 1 - extra
      let nextRoom = 0
      for (let i = 0; i < n; i++) {
        const nextVal = (left[i]! - own[i]!) * keep
        left[i] = nextVal
        nextRoom += nextVal
      }
      room = nextRoom
    }
    add(next)
    at = next
    if (isReset) {
      const indices = resetMap.get(next)!
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k]!
        room += 100 - left[idx]!
        left[idx] = 100
      }
      add(next)
    }
  }
  return { points, gaps, resets, paceKnown, left: points[0]!.y, perDay: demand * day / n }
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
  if (!rows.length || !accounts.length) return []
  const index = new Map<string, number>()
  for (let i = 0; i < accounts.length; i++) index.set(accounts[i]!, i)
  let ordered = rows
  for (let i = 1; i < rows.length; i++) {
    if (rows[i]!.at < rows[i - 1]!.at) {
      ordered = rows.toSorted((a, b) => a.at - b.at)
      break
    }
  }
  const last = Array.from<number | null>({ length: accounts.length }).fill(null)
  const points: { x: number; y: number; accounts: (number | null)[] }[] = []
  let curHour: number | null = null
  const flush = () => {
    let total = 0
    let count = 0
    for (let i = 0; i < last.length; i++) {
      const value = last[i]!
      if (value !== null) {
        total += value
        count++
      }
    }
    points.push({ x: curHour!, y: total / count, accounts: last.slice() })
  }
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i]!
    if (row.week === null || row.at >= now) continue
    const slot = index.get(row.account)
    if (slot === undefined) continue
    const x = Math.floor(row.at / hour) * hour
    if (curHour !== null && x !== curHour) flush()
    curHour = x
    last[slot] = row.week
  }
  if (curHour !== null) flush()
  return points
}
