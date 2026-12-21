import { quotaStale, type ProxyAccount } from "../../shared/teleproxy.ts"

export const providers = {
  claude: ["Claude", "i-simple-icons-claude"], codex: ["Codex", "i-simple-icons-openai"],
  anthropic: ["Anthropic API", "i-simple-icons-anthropic"], antigravity: ["Antigravity", "i-simple-icons-google"],
} as const

export function weeklyQuota(a: ProxyAccount, now: number) {
  const stale = quotaStale(a, now)
  const week = a.state === "ready" && !stale ? a.week : null
  const limit = week && (week.renews === null || week.renews > now) ? week : null
  const message = a.state !== "ready" ? a.state : stale ? "Out of date" : !week ? "No weekly limit"
    : !limit ? "Updating" : Math.round(limit.left) + "% left"
  return { a, limit, period: limit && quotaWindow(limit, now), message }
}

const week = 7 * 86_400_000

/** Estimate exhaustion only when the pace so far would drain this weekly allowance before renewal. */
export function quotaWindow(limit: { left: number; renews: number | null }, now: number) {
  const end = limit.renews
  if (end === null || end <= now || end - now > week) return
  const start = end - week
  const elapsed = now - start
  const used = 100 - limit.left
  const estimate = used > 0 && elapsed > 0 ? start + elapsed * 100 / used : end
  return { start, end, out: estimate < end ? estimate : null }
}
