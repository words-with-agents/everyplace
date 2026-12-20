import { createHash } from "node:crypto"
import { readActor } from "whoacted"
import { fallbackModels, modelFamily, type ClaudeModel } from "./claude-fallback.ts"

export { modelFamily }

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
  endsAt?: number
  checked?: number
  sessionChecked?: number
  weekChecked?: number
  modelChecked?: Record<string, number>
}
// A `WHOACTED_ACTOR` value or `Whoacted-Actor` header is an unverified claim. Only a service counts as automated; anything else stays interactive.
export function actorCaller(value: unknown): Caller | undefined {
  const actor = readActor(value)
  return actor?.kind === "service" ? { kind: "automated", source: actor.origin } : undefined
}
export type Caller = { kind: "interactive" | "automated", source?: string }

const bucket = 6 * 3600_000

function activeLimits(account: Limits, now: number, model?: string) {
  const family = modelFamily(model)
  const limits = new Map<string, Window>()
  function add(key: string, limit?: Window) {
    if (limit && (!limit.renews || limit.renews > now)) limits.set(key, limit)
  }
  add("session", account.session)
  add("week", account.week)
  if (model) add("model:" + model, account.models?.get(model))
  if (family) add("model:" + family, account.models?.get(family))
  // An alias can have a versioned quota reading, even when no family reading exists.
  if (model && model === family && account.models) {
    for (const [id, limit] of account.models) {
      if (id !== model && modelFamily(id) === model) add("model:" + id, limit)
    }
  }
  return limits
}

export function remaining(account: Limits & { endsAt?: number }, now: number, model?: string) {
  const active = [...activeLimits(account, now, model).values()]
  // The 5 h window only paces use. What expires unspent is the subscription or the weekly windows.
  const lost = active.filter(limit => limit !== account.session).map(limit => limit.renews ?? Infinity)
  if (account.endsAt && account.endsAt > now) lost.push(account.endsAt)
  return {
    left: Math.min(100, ...active.map(limit => limit.left)),
    deadline: Math.min(Infinity, ...lost),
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

// A malformed setting falls back to the default instead of disabling the rule.
function setting(value: string | undefined, fallback: number) {
  const number = value?.trim() ? Number(value) : NaN
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

export class Router {
  private pins = new Map<string, { id: string, expires: number }>()
  private pending = new Map<string, Map<string, { count: number, at: number }>>()
  private reserve: number
  private sessionCost: number
  log?: (line: string) => void
  constructor(env: NodeJS.ProcessEnv = {}) {
    this.reserve = setting(env.TELEPROXY_INTERACTIVE_RESERVE, 2)
    this.sessionCost = setting(env.TELEPROXY_SESSION_COST, 1)
  }

  private effective(account: Candidate, model: string, now: number, left = remaining(account, now, model).left) {
    for (const [key, limit] of activeLimits(account, now, model))
      left = Math.min(left, limit.left - this.placed(account, key) * this.sessionCost)
    return left
  }

  roomy<T extends Candidate>(accounts: T[], model: string, now: number) {
    return accounts.filter(a => a.blockedUntil <= now && this.effective(a, model, now) > this.reserve)
  }

  holds(key: string | undefined, now: number, candidates: Candidate[], model: string) {
    const pin = key && this.pins.get(key)
    return !!pin && pin.expires > now && candidates.some(a =>
      a.id === pin.id && a.blockedUntil <= now && remaining(a, now, model).left > 0)
  }

  // Partial status updates refresh only the windows they observed.
  private placed(account: Candidate, key: string) {
    const entry = this.pending.get(account.id)?.get(key)
    if (!entry) return 0
    const checked = key === "session" ? account.sessionChecked : key === "week" ? account.weekChecked
      : account.modelChecked?.[key.slice("model:".length)]
    return (checked ?? account.checked ?? 0) > entry.at ? 0 : entry.count
  }

  place(account: Candidate, now: number, model?: string) {
    const { id } = account
    if (this.pending.size >= 256 && !this.pending.has(id)) this.pending.delete(this.pending.keys().next().value!)
    const windows = this.pending.get(id) ?? new Map()
    for (const key of activeLimits(account, now, model).keys()) {
      windows.set(key, { count: this.placed(account, key) + 1, at: now })
    }
    this.pending.set(id, windows)
  }

  choose<T extends Candidate>(
    accounts: T[], provider: Provider, model: string, key: string | undefined, now: number,
    opts: { caller?: Caller, fresh?: boolean } = {},
  ) {
    const pin = key && this.pins.get(key)
    const automated = opts.caller?.kind === "automated"
    const eligible = accounts.filter(a => a.provider === provider && a.blockedUntil <= now)
      .map(a => ({ account: a, ...remaining(a, now, model) })).filter(a => a.left > 0)
      .map(a => {
        const effective = this.effective(a.account, model, now, a.left)
        const tier = !opts.fresh ? 0 : automated ? Number(a.left > this.reserve) : Number(effective <= this.reserve)
        return { ...a, tier, slot: Number.isFinite(a.deadline) ? Math.floor((a.deadline - now) / bucket) : Number.MAX_SAFE_INTEGER }
      })
    const hit = pin && pin.expires > now && eligible.find(a => a.account.id === pin.id)
    const best = hit || eligible.sort((a, b) => a.tier - b.tier || a.slot - b.slot || a.account.busy - b.account.busy
      || b.left - a.left || a.account.lastUsed - b.account.lastUsed || a.account.id.localeCompare(b.account.id))[0]
    if (!best) return
    if (!hit) {
      const rule = eligible.some(a => a.tier !== best.tier) ? "reserve" : eligible.some(a => a.slot !== best.slot) ? "deadline" : "balance"
      this.log?.(JSON.stringify({ event: "route", provider, rule, caller: opts.caller?.kind ?? "interactive", source: opts.caller?.source, fresh: !!opts.fresh }))
    }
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
type Usage = Partial<Record<`seven_day_${ClaudeModel}`, ClaudeWindow | null>> & {
  five_hour?: ClaudeWindow | null
  seven_day?: ClaudeWindow | null
  model_scoped?: (ClaudeWindow & { display_name: string })[]
  limits?: { kind: string, scope?: { model?: { id?: string, display_name?: string } }, percent: number, resets_at: string }[]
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
    for (const name of fallbackModels) {
      const value = usage[`seven_day_${name}`]
      const w = window(value?.utilization, value?.resets_at)
      if (w) limits.models.set(name, w)
    }
    for (const limit of usage.model_scoped ?? []) {
      const w = window(limit.utilization, limit.resets_at)
      if (w) limits.models.set(limit.display_name.toLowerCase(), w)
    }
    for (const limit of usage.limits ?? []) {
      const w = window(limit.percent, limit.resets_at)
      const model = limit.scope?.model
      const name = model?.id ?? model?.display_name
      if (limit.kind === "weekly_scoped" && name && w) limits.models.set(name.toLowerCase(), w)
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
