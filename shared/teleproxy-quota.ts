export interface ProxyLimit {
  left: number
  renews: number | null
}

export interface ProxyModelLimit extends ProxyLimit {
  name: string
}

export interface ProxyBucket {
  time: string
  success: number
  failed: number
}

export interface ProxyAccount {
  id: string
  name: string
  provider: "codex" | "claude" | "anthropic" | "antigravity"
  state: "ready" | "paused" | "signin" | "unavailable" | "untracked" | "metered"
  checkedAt: number
  retriesAt?: number
  session: ProxyLimit | null
  week: ProxyLimit | null
  models: ProxyModelLimit[]
  plan: "pro" | "plus" | "promax" | "max5" | "max20" | "team" | null
  credits: number | null
  creditKind?: "Fable" | "Weekly" | "5-hour"
  creditExpiries?: number[]
  eligible: boolean
  activity: ProxyBucket[]
}

export interface ProxyReport {
  snapshot: string
  accounts: ProxyAccount[]
}

export type ClaudeFallbackClient = "all" | "sdk" | "cli"
export type ClaudeFallbackModel = "fable" | "opus" | "sonnet" | "haiku"

export interface LegacyClaudeFallback {
  appliesTo: ClaudeFallbackClient
  remainingPercent: number
}

export interface ClaudeFallbackRuleEntry extends LegacyClaudeFallback {
  from: ClaudeFallbackModel
  to: ClaudeFallbackModel
}

export type ClaudeFallbackConfig = LegacyClaudeFallback | ClaudeFallbackRuleEntry[]

export function limitingQuota(a: ProxyAccount) {
  if (a.provider === "antigravity") {
    let lowest: ProxyModelLimit | null = null
    for (const model of a.models) if (!lowest || model.left < lowest.left) lowest = model
    return lowest
  }
  if (!a.session) return a.week
  if (!a.week) return a.session
  if (a.session.left === 0 && a.week.left === 0)
    return (a.session.renews ?? Infinity) > (a.week.renews ?? Infinity) ? a.session : a.week
  return a.session.left <= a.week.left ? a.session : a.week
}

export function quotaStale(account: ProxyAccount, now: number) {
  return now - account.checkedAt > (account.provider === "claude" ? 1_200_000 : 360_000)
}

export function currentLimitingQuota(account: ProxyAccount, now: number) {
  const current = (limit: NonNullable<ProxyAccount["session"]>) => limit.renews === null || limit.renews > now
  if (account.provider === "antigravity") {
    return limitingQuota({ ...account, models: account.models.filter(current) })
  }
  const { session, week } = account
  return limitingQuota({ ...account, session: session && current(session) ? session : null, week: week && current(week) ? week : null })
}

export function measuredQuota(account: ProxyAccount, now: number) {
  if (account.state !== "ready" || quotaStale(account, now)) return null
  if (account.provider !== "antigravity") return currentLimitingQuota(account, now)
  return account.models.filter(m => m.renews === null || m.renews > now)
    .sort((x, y) => y.left - x.left || (x.renews ?? Infinity) - (y.renews ?? Infinity))[0] ?? null
}

export function hasQuota(account: ProxyAccount, now: number) {
  if (account.state === "metered" || account.state === "untracked") return true
  const resumed = account.provider === "claude" && account.state === "unavailable" && account.retriesAt !== undefined && account.retriesAt <= now
  if (account.state !== "ready" && !resumed) return false
  const quota = limitingQuota(account)
  return !quota || quota.left > 0 || (quota.renews !== null && quota.renews <= now)
}

export function savedResets(
  account: Pick<ProxyAccount, "credits" | "creditKind" | "creditExpiries">,
  now: number,
) {
  if (account.credits == null) return null
  const expiries = account.creditExpiries?.filter(time => time > now) ?? []
  const expired = (account.creditExpiries?.length ?? 0) - expiries.length
  const count = Math.max(0, account.credits - expired)
  return { count, kind: count > 0 ? account.creditKind : undefined, expiries }
}

export function remainingTime(renews: number | null, now: number) {
  if (renews === null) return "—"
  const minutes = Math.ceil((renews - now) / 60000)
  if (minutes <= 0) return "Due"
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return [Math.floor(hours / 24) + "d", hours % 24 ? hours % 24 + "h" : ""].join(" ").trim()
  return [hours ? hours + "h" : "", minutes % 60 ? minutes % 60 + "m" : ""].join(" ").trim()
}

export function fallbackReport(rule: ClaudeFallbackConfig | null) {
  if (!rule) return "Removed the Claude fallback rules."
  if (!Array.isArray(rule)) return `Saved the Fable fallback at ${rule.remainingPercent}% remaining.`
  return `Saved ${rule.length} Claude fallback ${rule.length === 1 ? "rule" : "rules"} in priority order.`
}
