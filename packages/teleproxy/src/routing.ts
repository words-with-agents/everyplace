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

function isActive(limit: Window | undefined, now: number): limit is Window {
  return Boolean(limit && (!limit.renews || limit.renews > now))
}

function forEachActiveModel(
  models: Map<string, Window> | undefined,
  model: string | undefined,
  family: string | undefined,
  now: number,
  visit: (id: string, limit: Window) => boolean | void,
): boolean {
  if (!models || !models.size) return true
  if (model) {
    const limit = models.get(model)
    if (isActive(limit, now) && visit(model, limit) === false) return false
  }
  if (family && family !== model) {
    const limit = models.get(family)
    if (isActive(limit, now) && visit(family, limit) === false) return false
  }
  // An alias can have a versioned quota reading, even when no family reading exists.
  if (model && model === family) {
    for (const [id, limit] of models) {
      if (id !== model && modelFamily(id) === model && isActive(limit, now) && visit(id, limit) === false) return false
    }
  }
  return true
}

function hasQuota(account: Limits, now: number, model: string | undefined, family: string | undefined): boolean {
  if (isActive(account.session, now) && account.session.left <= 0) return false
  if (isActive(account.week, now) && account.week.left <= 0) return false
  return forEachActiveModel(account.models, model, family, now, (_, limit) => limit.left > 0)
}

function remainingWithFamily(account: Limits & { endsAt?: number }, now: number, model: string | undefined, family: string | undefined) {
  let left = 100
  // The 5 h window only paces use. What expires unspent is the subscription or the weekly windows.
  let deadline = account.endsAt && account.endsAt > now ? account.endsAt : Infinity
  let reset = Infinity
  let refill = 0
  const visit = (limit: Window | undefined) => {
    if (!isActive(limit, now)) return
    if (limit.left < left) left = limit.left
    const renews = limit.renews ?? Infinity
    if (renews < reset) reset = renews
    if (limit !== account.session && renews < deadline) deadline = renews
    if (limit.left <= 0 && renews > refill) refill = renews
  }
  visit(account.session)
  visit(account.week)
  forEachActiveModel(account.models, model, family, now, (_, limit) => { visit(limit) })
  return { left, deadline, reset, refill }
}

export function remaining(account: Limits & { endsAt?: number }, now: number, model?: string) {
  return remainingWithFamily(account, now, model, modelFamily(model))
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

  private refreshPin(key: string, id: string, now: number) {
    this.pins.delete(key)
    if (this.pins.size >= 4096) this.pins.delete(this.pins.keys().next().value!)
    this.pins.set(key, { id, expires: now + affinityTtl })
  }

  // Partial status updates refresh only the windows they observed.
  private placedIn(pending: Map<string, { count: number, at: number }>, account: Candidate, key: string, modelName?: string) {
    const entry = pending.get(key)
    if (!entry) return 0
    const checked = key === "session" ? account.sessionChecked : key === "week" ? account.weekChecked
      : account.modelChecked?.[modelName!]
    return (checked ?? account.checked ?? 0) > entry.at ? 0 : entry.count
  }

  private effective(account: Candidate, model: string, now: number, left: number, family: string | undefined) {
    if (this.sessionCost === 0) return left
    const pending = this.pending.get(account.id)
    if (!pending || !pending.size) return left
    const adjust = (key: string, limit: Window | undefined, modelName?: string) => {
      if (!isActive(limit, now)) return
      const count = this.placedIn(pending, account, key, modelName)
      if (count) {
        const adjusted = limit.left - count * this.sessionCost
        if (adjusted < left) left = adjusted
      }
    }
    adjust("session", account.session)
    adjust("week", account.week)
    forEachActiveModel(account.models, model, family, now, (id, limit) => { adjust("model:" + id, limit, id) })
    return left
  }

  roomy<T extends Candidate>(accounts: T[], model: string, now: number) {
    const family = modelFamily(model)
    return accounts.filter(a => {
      if (a.blockedUntil > now) return false
      const left = remainingWithFamily(a, now, model, family).left
      return left > this.reserve && this.effective(a, model, now, left, family) > this.reserve
    })
  }

  holds(key: string | undefined, now: number, candidates: Candidate[], model: string) {
    const pin = key ? this.pins.get(key) : undefined
    if (!pin || pin.expires <= now) return false
    const family = modelFamily(model)
    for (const a of candidates) {
      if (a.id === pin.id && a.blockedUntil <= now && hasQuota(a, now, model, family)) return true
    }
    return false
  }

  private placeWithFamily(account: Candidate, now: number, model: string | undefined, family: string | undefined) {
    const { id } = account
    let windows = this.pending.get(id)
    if (!windows) {
      if (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!)
      windows = new Map()
      this.pending.set(id, windows)
    }
    const record = (key: string, limit: Window | undefined, modelName?: string) => {
      if (!isActive(limit, now)) return
      windows.set(key, { count: this.placedIn(windows, account, key, modelName) + 1, at: now })
    }
    record("session", account.session)
    record("week", account.week)
    forEachActiveModel(account.models, model, family, now, (name, limit) => { record("model:" + name, limit, name) })
  }

  place(account: Candidate, now: number, model?: string) {
    this.placeWithFamily(account, now, model, modelFamily(model))
  }

  choose<T extends Candidate>(
    accounts: T[], provider: Provider, model: string, key: string | undefined, now: number,
    opts: { caller?: Caller, fresh?: boolean, place?: boolean } = {},
  ) {
    const family = modelFamily(model)
    const pin = key ? this.pins.get(key) : undefined
    if (pin && pin.expires > now) {
      for (const a of accounts) {
        if (a.id === pin.id && a.provider === provider && a.blockedUntil <= now && hasQuota(a, now, model, family)) {
          a.lastUsed = now
          this.refreshPin(key!, a.id, now)
          return a
        }
      }
    }
    const fresh = Boolean(opts.fresh)
    const automated = opts.caller?.kind === "automated"
    let best: T | undefined
    let bestTier = 0
    let bestSlot = 0
    let bestLeft = 0
    let diffTier = false
    let diffSlot = false
    for (const a of accounts) {
      if (a.provider !== provider || a.blockedUntil > now) continue
      const rem = remainingWithFamily(a, now, model, family)
      if (rem.left <= 0) continue
      const tier = !fresh
        ? 0
        : automated
          ? Number(rem.left > this.reserve)
          : Number((rem.left <= this.reserve ? rem.left : this.effective(a, model, now, rem.left, family)) <= this.reserve)
      const slot = Number.isFinite(rem.deadline) ? Math.floor((rem.deadline - now) / bucket) : Number.MAX_SAFE_INTEGER
      if (!best) {
        best = a
        bestTier = tier
        bestSlot = slot
        bestLeft = rem.left
        continue
      }
      if (tier !== bestTier) diffTier = true
      if (slot !== bestSlot) diffSlot = true
      const cmp = tier - bestTier || slot - bestSlot || a.busy - best.busy
        || bestLeft - rem.left || a.lastUsed - best.lastUsed || a.id.localeCompare(best.id)
      if (cmp < 0) {
        best = a
        bestTier = tier
        bestSlot = slot
        bestLeft = rem.left
      }
    }
    if (!best) return
    if (this.log) {
      const rule = diffTier ? "reserve" : diffSlot ? "deadline" : "balance"
      this.log(JSON.stringify({ event: "route", provider, rule, caller: opts.caller?.kind ?? "interactive", source: opts.caller?.source, fresh }))
    }
    best.lastUsed = now
    if (key) this.refreshPin(key, best.id, now)
    if (opts.place) this.placeWithFamily(best, now, model, family)
    return best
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
    // Only an explicit null confirms that Claude has no current reset.
    if (provider === "claude" && at !== null && !Number.isFinite(ms)) return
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
