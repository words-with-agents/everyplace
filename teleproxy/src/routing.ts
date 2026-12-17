import { createHash } from "node:crypto"

export const affinityTtl = 60 * 60_000

export type Provider = "claude" | "codex"
export type Window = { left: number, renews: number | null }
export type Limits = { session?: Window, week?: Window, models?: Map<string, Window> }
export type Candidate = Limits & {
  id: string
  provider: Provider
  blockedUntil: number
  busy: number
  lastUsed: number
}

export function modelFamily(model?: string) {
  const normalized = model?.trim().toLowerCase()
  if (!normalized) return
  return normalized.replace(/^claude-/, "").split("-")[0]
}

export function remaining(account: Limits, now: number, model?: string) {
  const family = modelFamily(model)
  const limits = [account.session, account.week, model && account.models?.get(model), family && account.models?.get(family)]
  // Weekly scoped readings can identify Fable by version even when the launcher requests the alias.
  if (model === "fable" && account.models) {
    for (const [id, limit] of account.models) {
      if (id !== model && modelFamily(id) === model) limits.push(limit)
    }
  }
  const active = limits.filter((limit): limit is Window => !!limit && (!limit.renews || limit.renews > now))
  return {
    left: Math.min(100, ...active.map(limit => limit.left)),
    reset: Math.min(Infinity, ...active.map(limit => limit.renews ?? Infinity)),
    refill: Math.max(0, ...active.filter(limit => limit.left <= 0).map(limit => limit.renews ?? Infinity)),
  }
}

export function backAt(time: number, now: number) {
  const minutes = Math.ceil((time - now) / 60_000)
  const wait = minutes < 60 ? `${minutes} min` : minutes < 1440 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min`
    : `${Math.floor(minutes / 1440)} d ${Math.floor(minutes % 1440 / 60)} h`
  const clock = new Date(time).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" })
  return `in ${wait} (${clock})`
}

// A stable provider cache key takes precedence over balancing between accounts.
// Never retain a prompt, a bearer token, or the user's raw session identifier.
export function affinityKey(provider: Provider, model: string, session: unknown) {
  if (typeof session !== "string" || !session) return
  return createHash("sha256").update(JSON.stringify([provider, model, session])).digest("hex")
}

export class Router {
  private pins = new Map<string, { id: string, expires: number }>()
  choose<T extends Candidate>(accounts: T[], provider: Provider, model: string, key: string | undefined, now: number) {
    const pin = key && this.pins.get(key)
    const eligible = accounts.filter(a => a.provider === provider && a.blockedUntil <= now)
      .map(a => ({ account: a, ...remaining(a, now, model) })).filter(a => a.left > 0)
    const hit = pin && pin.expires > now && eligible.find(a => a.account.id === pin.id)
    const best = hit || eligible.sort((a, b) => a.reset - b.reset || a.account.busy - b.account.busy
      || b.left - a.left || a.account.lastUsed - b.account.lastUsed || a.account.id.localeCompare(b.account.id))[0]
    if (!best) return
    const account = best.account
    account.lastUsed = now
    if (key) {
      this.pins.delete(key)
      if (this.pins.size >= 4096) this.pins.delete(this.pins.keys().next().value!)
      this.pins.set(key, { id: account.id, expires: now + affinityTtl })
    }
    return account
  }
}

type CodexWindow = { used_percent: number, limit_window_seconds: number, reset_at?: number, reset_after_seconds?: number }
type ClaudeWindow = { utilization: number | null, resets_at: string | null }
type Usage = {
  five_hour?: ClaudeWindow | null
  seven_day?: ClaudeWindow | null
  seven_day_opus?: ClaudeWindow | null
  seven_day_sonnet?: ClaudeWindow | null
  model_scoped?: (ClaudeWindow & { display_name: string })[]
  limits?: { kind: string, scope?: { model?: { id?: string } }, percent: number, resets_at: string }[]
  rate_limit?: Record<string, CodexWindow | boolean | null>
}

export function parseLimits(provider: Provider, usage: Usage, now: number): Limits {
  const limits: Limits = {}
  function window(used: number | undefined | null, at?: number | string | null) {
    if (used == null || !Number.isFinite(used) || used < 0 || used > 100) return
    const ms = typeof at === "number" ? at * 1000 : Date.parse(at ?? "")
    return { left: 100 - used, renews: Number.isFinite(ms) ? ms : null }
  }
  if (provider === "claude") {
    const { five_hour, seven_day } = usage
    limits.session = window(five_hour?.utilization, five_hour?.resets_at)
    limits.week = window(seven_day?.utilization, seven_day?.resets_at)
    limits.models = new Map()
    for (const [name, value] of [["opus", usage.seven_day_opus], ["sonnet", usage.seven_day_sonnet]] as const) {
      const w = window(value?.utilization, value?.resets_at)
      if (w) limits.models.set(name, w)
    }
    for (const limit of usage.model_scoped ?? []) {
      const w = window(limit.utilization, limit.resets_at)
      if (w) limits.models.set(limit.display_name.toLowerCase(), w)
    }
    for (const limit of usage.limits ?? []) {
      const w = window(limit.percent, limit.resets_at)
      if (limit.kind === "weekly_scoped" && limit.scope?.model?.id && w) limits.models.set(limit.scope.model.id, w)
    }
  } else {
    for (const w of Object.values(usage.rate_limit ?? {})) {
      if (!w || typeof w !== "object") continue
      const at = w.reset_at ?? (typeof w.reset_after_seconds === "number" ? Math.floor(now / 1000) + w.reset_after_seconds : null)
      if (w.limit_window_seconds === 18000) limits.session = window(w.used_percent, at)
      if (w.limit_window_seconds === 604800) limits.week = window(w.used_percent, at)
    }
  }
  return limits
}
