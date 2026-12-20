import * as v from "valibot"
import { fallbackClients, fallbackModels, maxFallbackRules } from "../packages/teleproxy/src/claude-fallback.ts"

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const id = v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/))
const label = v.pipe(v.string(), v.regex(/^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,47}$/u))
const limit = v.strictObject({
  left: v.pipe(v.number(), v.minValue(0), v.maxValue(100)),
  renews: v.nullable(count),
})
const bucket = v.strictObject({
  time: v.pipe(v.string(), v.regex(/^\d\d:\d\d-\d\d:\d\d$/)),
  success: count,
  failed: count,
})
const account = v.strictObject({
  id, name: label,
  provider: v.picklist(["codex", "claude", "anthropic", "antigravity"]),
  state: v.picklist(["ready", "paused", "signin", "unavailable", "untracked", "metered"]),
  checkedAt: count,
  session: v.nullable(limit),
  week: v.nullable(limit),
  models: v.pipe(v.array(v.strictObject({ name: label, ...limit.entries })), v.maxLength(16)),
  plan: v.nullable(v.picklist(["pro", "plus", "promax", "max5", "max20", "team"])),
  credits: v.nullable(count),
  creditKind: v.optional(v.picklist(["Fable", "Weekly", "5-hour"])),
  creditExpiries: v.optional(v.pipe(v.array(count), v.maxLength(100))),
  eligible: v.boolean(),
  activity: v.pipe(v.array(bucket), v.maxLength(20)),
})
const unique = (rows: { id: string }[]) => new Set(rows.map(a => a.id)).size === rows.length
export const TeleproxyReport = v.strictObject({
  snapshot: v.pipe(v.string(), v.uuid()),
  accounts: v.pipe(v.array(account), v.maxLength(100), v.check(rows => unique(rows))),
  link: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/))),
})
export const TeleproxySummary = v.strictObject({
  updatedAt: v.nullable(count),
  accounts: v.pipe(v.array(v.omit(account, ["eligible"])), v.maxLength(100), v.check(rows => unique(rows))),
})
export const ResetBody = v.strictObject({ snapshot: TeleproxyReport.entries.snapshot, account: id })
export type ProxyAccount = v.InferOutput<typeof account>
export type ProxyReport = v.InferOutput<typeof TeleproxyReport>

export function limitingQuota(a: ProxyAccount) {
  if (a.provider === "antigravity") return a.models.toSorted((a, b) => a.left - b.left)[0] ?? null
  if (!a.session) return a.week
  if (!a.week) return a.session
  if (a.session.left === 0 && a.week.left === 0)
    return (a.session.renews ?? Infinity) > (a.week.renews ?? Infinity) ? a.session : a.week
  return a.session.left <= a.week.left ? a.session : a.week
}

export function quotaStale(account: ProxyAccount, now: number) {
  return now - account.checkedAt > (account.provider === "claude" ? 1_200_000 : 360_000)
}

export function measuredQuota(account: ProxyAccount, now: number) {
  if (account.state !== "ready" || quotaStale(account, now)) return null
  const current = (limit: NonNullable<ProxyAccount["session"]>) => limit.renews === null || limit.renews > now
  if (account.provider === "antigravity") {
    return account.models.filter(current).sort((x, y) => y.left - x.left || (x.renews ?? Infinity) - (y.renews ?? Infinity))[0] ?? null
  }
  const quota = limitingQuota(account)
  return quota && current(quota) ? quota : null
}

export function hasQuota(account: ProxyAccount, now: number) {
  if (account.state === "metered" || account.state === "untracked") return true
  if (account.state !== "ready") return false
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

export const ProxyEndpoint = v.strictObject({
  hostname: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.domain(), v.check(name => name.split(".").length >= 3)),
  address: v.pipe(v.string(), v.trim(), v.ip(), v.check(ip => !ip.includes("%"))),
})
export type ProxyEndpoint = v.InferOutput<typeof ProxyEndpoint>

const legacyFallback = v.strictObject({
  appliesTo: v.picklist(fallbackClients),
  remainingPercent: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(99)),
})
// Describe only legal pairs in the CLI and MCP schemas, including the self-switch exclusion.
export const ClaudeFallbackRule = v.variant("from", fallbackModels.map(from => v.strictObject({
  from: v.literal(from),
  to: v.picklist(fallbackModels.filter(model => model !== from)),
  ...legacyFallback.entries,
})))
export type ClaudeFallbackRule = v.InferOutput<typeof ClaudeFallbackRule>
export const ClaudeFallback = v.union([
  legacyFallback,
  v.pipe(v.array(ClaudeFallbackRule), v.minLength(1), v.maxLength(maxFallbackRules)),
])
export type ClaudeFallback = v.InferOutput<typeof ClaudeFallback>

export function fallbackReport(rule: ClaudeFallback | null) {
  if (!rule) return "Removed the Claude fallback rules."
  if (!Array.isArray(rule)) return `Saved the Fable fallback at ${rule.remainingPercent}% remaining.`
  return `Saved ${rule.length} Claude fallback ${rule.length === 1 ? "rule" : "rules"} in priority order.`
}

export const ClaudeFallbackState = v.strictObject({
  machineId: v.pipe(v.string(), v.regex(/^mc_[a-z0-9]{1,40}$/), v.description("Computer ID from the primary’s latest fallback rule.")),
  revision: v.pipe(count, v.description("Revision from the latest read. Read again after a conflict.")),
  rule: v.pipe(v.nullable(ClaudeFallback), v.description("Replace the ordered list. The first matching rule with an available destination wins when all eligible accounts reach remainingPercent (0–99). A single legacy object means Fable to Sonnet. Use null to disable.")),
})
export const DeviceFallbackEdit = v.strictObject({
  ...ClaudeFallbackState.entries,
  confirm: v.pipe(v.literal(true), v.description("Set true only after the user approves this change.")),
})
