import { createHmac, randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import timers from "node:timers/promises"
import { is } from "valibot"
import { ClaudeFallback, hasQuota } from "./teleproxy-shared.mjs"
import { writeFile } from "./files.mjs"
import { claudeResets } from "./claude-resets.mjs"
import { localProxy, nativePool } from "./pool.mjs"
import { openHistory, recordReport } from "./teleproxy-history.mjs"

const label = /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,47}$/u
const renews = value => typeof value === "number" ? value * 1000 : Date.parse(value) || null
const quota = (used, reset) => Number.isFinite(used) && used >= 0 && used <= 100 ? { left: 100 - used, renews: renews(reset) } : null
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
const accountId = (key, provider, id) => createHmac("sha256", key).update(provider + "\0" + id).digest("hex").slice(0, 32)

// The local management service authenticates these fixed operations. No provider
// credential, URL or request body comes from the profile.
async function providerQuota(proxy, file, operation, requestId) {
  const codex = file.provider === "codex"
  const headers = codex
    ? { "Chatgpt-Account-Id": file.id_token?.chatgpt_account_id, "Content-Type": "application/json" }
    : { "anthropic-beta": "oauth-2025-04-20" }
  const base = codex ? "https://chatgpt.com/backend-api/wham/" : "https://api.anthropic.com/api/oauth/"
  const result = await proxy("api-call", {
    auth_index: file.auth_index, method: requestId ? "POST" : "GET", url: base + operation,
    header: { Authorization: "Bearer $TOKEN$", Accept: "application/json", ...headers },
    ...(requestId && { data: JSON.stringify({ redeem_request_id: requestId }) }),
  })
  if (result.status_code === 429) {
    const after = result.header?.["Retry-After"]?.[0]
    const retryAt = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after)
    throw Object.assign(new Error("unavailable"), { retryAt })
  }
  if (!(result.status_code >= 200 && result.status_code < 300))
    throw new Error(result.status_code === 401 ? "signin" : "unavailable")
  return typeof result.body === "string" ? JSON.parse(result.body) : result.body
}

async function codexQuota(proxy, file, row, allowResets) {
  const usage = await providerQuota(proxy, file, "usage")
  if (["pro", "promax", "plus"].includes(usage.plan_type)) row.plan = usage.plan_type
  for (const window of Object.values(usage.rate_limit ?? {})) {
    if (!window) continue
    const reset = window.reset_at ?? (Number.isFinite(window.reset_after_seconds) ? Math.floor(Date.now() / 1000) + window.reset_after_seconds : null)
    if (window.limit_window_seconds === 18000) row.session = quota(window.used_percent, reset)
    if (window.limit_window_seconds === 604800) row.week = quota(window.used_percent, reset)
  }
  const credits = usage.rate_limit_reset_credits
  row.credits = count(credits?.available_count)
  if (!row.credits) return
  const details = await providerQuota(proxy, file, "rate-limit-reset-credits").catch(() => null)
  if (!Array.isArray(details?.credits)) return
  const now = Date.now()
  const available = details.credits.filter(c => c?.reset_type === "codex_rate_limits" && c.status === "available"
    && count(renews(c.expires_at)) > now)
  row.creditExpiries = available.map(c => renews(c.expires_at)).sort((a, b) => a - b).slice(0, 100)
  if (!allowResets || !row.week || row.week.left > 10 || !(row.week.renews > now + 3600000)
    || !(count(credits.applicable_available_count) > 0)) return
  const usable = available.filter(c => c.is_supported_by_plan === true).map(c => c.id).sort()
  if (usable.length) return JSON.stringify([file.auth_index, file.id_token?.chatgpt_account_id, row.week, row.credits, credits.applicable_available_count, usable])
}

const planTtl = 6 * 3600_000
const claudePlans = new Map([["default_claude_max_20x", "max20"], ["default_claude_max_5x", "max5"], ["default_claude_pro", "pro"]])

async function claudeQuota(proxy, file, cached) {
  const needPlan = !cached?.planCheckedAt || Date.now() - cached.planCheckedAt >= planTtl
  const [usage, profile] = await Promise.all([
    providerQuota(proxy, file, "usage?cedar_ember=1&skip_spend=1"),
    needPlan ? providerQuota(proxy, file, "profile").catch(() => null) : null,
  ])
  const models = new Map()
  for (const limit of usage.limits ?? []) {
    const model = limit.scope?.model
    const name = model?.display_name || model?.id
    const window = quota(limit.percent, limit.resets_at)
    if (limit.kind === "weekly_scoped" && name && label.test(name) && window) models.set(name, { name, ...window })
  }
  const now = Date.now()
  let plan = cached?.plan ?? null
  let planCheckedAt = cached?.planCheckedAt ?? 0
  if (needPlan && profile) {
    const org = profile.organization
    plan = org?.seat_tier === "team_standard" ? "team" : claudePlans.get(org?.rate_limit_tier) ?? null
    planCheckedAt = now
  }
  return {
    ...claudeResets(usage.cedar_ember),
    session: quota(usage.five_hour?.utilization, usage.five_hour?.resets_at),
    week: quota(usage.seven_day?.utilization, usage.seven_day?.resets_at),
    plan, planCheckedAt, checkedAt: now, models: [...models.values()].slice(0, 16),
  }
}

const modelGroups = new Map([
  ["MODEL_PROVIDER_GOOGLE", "Gemini"], ["MODEL_PROVIDER_ANTHROPIC", "Claude"], ["MODEL_PROVIDER_OPENAI", "GPT-OSS"],
])

function antigravityQuotas(path, key) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size > 8 * 1024 * 1024) throw new Error("Expected an Antigravity quota file")
  const feed = JSON.parse(readFileSync(path, "utf8"))
  const accounts = []
  for (const [name, data] of Object.entries(feed)) {
    const checkedAt = count(data?.checkedAt)
    if (!label.test(name) || !checkedAt || checkedAt > Date.now()) continue
    const groups = new Map()
    const error = data.state === "signin" || data.state === "unavailable"
    for (const model of Object.values(error ? {} : data.models ?? {})) {
      const group = modelGroups.get(model?.modelProvider)
      if (!group || !model.displayName || !model.quotaInfo) continue
      const { remainingFraction, resetTime } = model.quotaInfo
      const reset = count(renews(resetTime))
      // Exhausted models can omit the fraction, leaving only the renewal.
      const fraction = remainingFraction === undefined && reset ? 0 : remainingFraction
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue
      const left = fraction * 100
      if (!groups.has(group) || left < groups.get(group).left) groups.set(group, { name: group, left, renews: reset })
    }
    accounts.push({
      id: accountId(key, "antigravity", name), provider: "antigravity", name, checkedAt,
      state: error ? data.state : groups.size ? "ready" : "untracked",
      session: null, week: null, models: [...groups.values()], plan: null, credits: null, eligible: false, activity: [],
    })
  }
  return accounts
}

export async function quotaReport(proxy, key, allowResets, cache = new Map()) {
  const { files, resetsEnabled } = await proxy("auth-files")
  const resets = new Map()
  async function account(file) {
    const api = file.account_type === "api_key"
    const provider = file.provider === "claude" && api ? "anthropic" : file.provider
    const id = accountId(key, provider, file.id)
    const alias = file.note?.match(/^alias: (.+)$/)?.[1]
    const row = {
      id, provider, name: alias && label.test(alias) ? alias : (api ? "API " : "Acct ") + id.slice(0, 5),
      state: file.disabled ? "paused" : file.unavailable ? "unavailable" : api ? "metered" : "ready",
      checkedAt: Date.now(), session: null, week: null, models: [], plan: null, credits: null, eligible: false,
      activity: (file.recent_requests ?? []).map(({ time, success, failed }) => ({ time, success, failed })),
    }
    if (file.disabled || api) return row
    if (provider === "claude" && file.localQuota) {
      const { checked, session, week, plan, retriesAt, models: limits = [] } = file.localQuota
      const models = limits.filter(m => label.test(m.name)).slice(0, 16).map(({ name, left, renews }) => ({ name, left, renews }))
      Object.assign(row, { checkedAt: checked ?? row.checkedAt, state: session || week || models.length ? "ready" : "untracked",
        session: session ?? null, week: week ?? null, plan: plan ?? null, models })
      // Keep the spent-window status only if it blocks dispatch through the last millisecond of the cooldown.
      if (retriesAt > Date.now() && hasQuota(row, retriesAt - 1)) {
        row.state = "unavailable"
        row.retriesAt = retriesAt
      }
      return row
    }
    if (!file.auth_index || (provider === "codex" && !file.id_token?.chatgpt_account_id))
      return { ...row, state: "signin" }
    const cached = cache.get(file.auth_index)
    if (cached?.retryAt > Date.now()) return { ...row, state: "unavailable" }
    try {
      if (provider === "codex") {
        const revision = await codexQuota(proxy, file, row, allowResets && resetsEnabled !== false)
        if (revision) {
          resets.set(id, { id: file.id, index: file.auth_index, revision })
          row.eligible = true
          row.state = "ready"
        }
      } else {
        if (!cached || cached.retryAt || Date.now() - cached.checkedAt >= 900_000)
          cache.set(file.auth_index, await claudeQuota(proxy, file, cached))
        const { planCheckedAt: _planCheckedAt, ...details } = cache.get(file.auth_index)
        Object.assign(row, details)
      }
      if (!row.session && !row.week && !row.models.length && row.state === "ready") row.state = "untracked"
    } catch (error) {
      if (error.retryAt > Date.now()) cache.set(file.auth_index, { retryAt: error.retryAt })
      row.state = error.message === "signin" ? "signin" : "unavailable"
    }
    return row
  }
  const supported = files.filter(f => f.provider === "codex" || f.provider === "claude")
  const accounts = Array.from({ length: supported.length })
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, supported.length) }, async () => {
    while (next < supported.length) {
      const index = next++
      accounts[index] = await account(supported[index])
    }
  }))
  return { report: { snapshot: randomUUID(), accounts }, resets }
}

export async function applyReset(proxy, preview, requestId, pending, onDispatch = () => {}) {
  const { files, resetsEnabled } = await proxy("auth-files")
  const file = files.find(f => f.id === preview.id && f.auth_index === preview.index)
  if (resetsEnabled === false || !file || file.disabled || file.account_type === "api_key" || file.provider !== "codex"
    || !file.id_token?.chatgpt_account_id || await codexQuota(proxy, file, {}, true) !== preview.revision)
    throw new Error("Account or limits changed. Review a new report.")
  // An interrupted response may already have spent the credit. Never retry it.
  writeFileSync(pending, requestId, { flag: "wx", mode: 0o600 })
  onDispatch()
  const { outcome } = await providerQuota(proxy, file, "rate-limit-reset-credits/consume", requestId) ?? {}
  if (outcome !== "reset" && outcome !== "nothing_to_reset" && outcome !== "no_credit")
    throw new Error("Unrecognized reset outcome.")
  rmSync(pending, { force: true })
  if (outcome !== "reset") return "not_applied"
  // The account can still serve some models even if others are cooling down.
  await proxy("reset-quota", { auth_index: file.auth_index }).catch(() => null)
  return "applied"
}

const FALLBACK_REFRESH_MS = 5 * 60_000

/** Renews the rule the Claude launcher reads. It ignores a file older than 20 minutes. Older servers send nothing. */
export function saveFallback(poolDir, rule) {
  const file = join(poolDir, "claude-fallback.json")
  if (is(ClaudeFallback, rule)) {
    const serialized = JSON.stringify(rule)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (
      stat?.isFile()
      && (stat.mode & 0o777) === 0o600
      && stat.size === Buffer.byteLength(serialized)
      && Date.now() - stat.mtimeMs < FALLBACK_REFRESH_MS
    ) {
      try {
        if (readFileSync(file, "utf8") === serialized) return
      } catch {
        // Rewrite below if the file vanished or changed mid-read.
      }
    }
    writeFile(file, serialized)
  } else if (rule === null) {
    rmSync(file, { force: true })
  }
}

const transient = error => error instanceof TypeError || error.status === 408 || error.status === 429 || error.status >= 500
const proxyTransient = error => transient(error) || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ABORT_ERR", "EPIPE"].includes(error.code)
const reportInterval = 300_000

export async function shareQuotas({ poolDir, keyFile, data, config, watch, allowResets, claudePlans, antigravityFile, post, log }) {
  if (allowResets && !watch) throw new Error("Use --watch with --allow-resets.")
  const proxy = poolDir ? nativePool(poolDir) : localProxy(keyFile)
  const pending = join(data, "teleproxy-reset.pending")
  const cache = new Map()
  const plans = new Map()
  if (claudePlans) {
    try {
      for (const [alias, plan] of Object.entries(JSON.parse(claudePlans))) {
        if (label.test(alias) && ["pro", "team", "max5", "max20"].includes(plan)) plans.set(alias, plan)
      }
    } catch {
      log("Can't read EVERYPLACE_CLAUDE_PLANS. Only detected plans will be shared.")
    }
  }
  async function collect(resets) {
    const collected = await quotaReport(proxy, config.token, resets, cache)
    const { accounts } = collected.report
    for (const row of accounts) {
      if (row.provider === "claude" && plans.has(row.name)) row.plan ??= plans.get(row.name)
    }
    if (antigravityFile) {
      try {
        accounts.push(...antigravityQuotas(antigravityFile, config.token).slice(0, Math.max(0, 100 - accounts.length)))
      } catch {
        log("Can't read EVERYPLACE_ANTIGRAVITY_QUOTAS. Sharing the other accounts.")
      }
    }
    return collected
  }
  const send = body => post(config.server, "/api/device/teleproxy", body, config.token, "error")
  // History lives on this computer, so it is kept even when the server can't be reached.
  let history
  function record(accounts, resetAccount) {
    try {
      history ??= openHistory(data)
      recordReport(history, accounts, { resetAccount })
    } catch (error) {
      log(`Couldn't save Teleproxy history: ${error.message}`)
    }
  }
  async function retry(operation, message, retryable) {
    let delay = 10_000
    while (true) {
      try {
        return await operation()
      } catch (error) {
        if (!retryable(error)) throw error
        log(message)
        await timers.setTimeout(delay)
        delay = Math.min(delay * 2, 60_000)
      }
    }
  }
  const finish = (request, result) => retry(() => send({ action: "finish", request, ...result }),
    "Couldn't share the Teleproxy reset outcome. Retrying.", transient)
  let delay = 10_000
  do {
    let collected
    try {
      collected = await collect(allowResets && !existsSync(pending))
      record(collected.report.accounts)
      const { claudeFallback } = await send({ action: "report", ...collected.report })
      if (poolDir) saveFallback(poolDir, claudeFallback)
      delay = 10_000
    } catch (error) {
      if (poolDir && collected && (error.status === 401 || error.status === 403)) saveFallback(poolDir, null)
      if (!watch || !(collected ? transient(error) || error.status === 409 : proxyTransient(error))) throw error
      log(collected ? "Couldn't share the Teleproxy report. Retrying." : "Couldn't read local Teleproxy quotas. Retrying.")
      await timers.setTimeout(delay)
      delay = Math.min(delay * 2, 60_000)
      continue
    }
    const { report, resets } = collected
    log(`Shared ${report.accounts.length} Teleproxy accounts.`)
    if (!watch) return 0
    let refreshAt = Date.now() + reportInterval
    while (resets.size && Date.now() < refreshAt) {
      await timers.setTimeout(10_000)
      const { reset } = await send({ action: "claim", snapshot: report.snapshot }).catch(error => {
        if (!transient(error)) throw error
        return { reset: null }
      })
      if (!reset) continue
      const preview = resets.get(reset.account)
      if (!preview) throw new Error("Reset unavailable. Review a new report.")
      let outcome
      let dispatched = false
      try {
        outcome = await applyReset(proxy, preview, reset.id, pending, () => { dispatched = true })
      } catch {
        if (!dispatched) {
          await finish(reset.id, { report: null, outcome: "not_applied" })
          throw new Error("Reset not sent. The account or its limits changed, or could not be read. Review a new report before trying again.")
        }
        await finish(reset.id, { report: null })
        throw new Error("Reset unconfirmed. Check the account on the primary before continuing.")
      }
      if (outcome === "not_applied") {
        await finish(reset.id, { report: null, outcome })
        log("Codex did not apply the reset.")
      } else {
        const updated = await retry(() => collect(false),
          "Couldn't refresh local Teleproxy quotas after the reset. Retrying.", proxyTransient)
        record(updated.report.accounts, reset.account)
        await finish(reset.id, { report: updated.report })
        log("One reset applied.")
      }
      refreshAt = Date.now() + reportInterval
      break
    }
    await timers.setTimeout(Math.max(0, refreshAt - Date.now()))
  } while (watch)
}
