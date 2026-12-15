import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pollClaude } from "./claude-usage.ts"
import { replaceFile } from "./claude-launch.mjs"
import { chatRequest, chatReply } from "./chat.ts"
import { accountExpiresAt, fresh, readAccounts, type Account } from "./accounts.ts"
import { discardLimitResponse, trackResponseIds, turnStateHeader } from "./continuations.ts"
import { affinityKey, affinityTtl, parseLimits, remaining, Router, type Window } from "./routing.ts"

const codexApi = "https://chatgpt.com/backend-api/codex"
const quotaBase = "https://chatgpt.com/backend-api/wham/"
const hour = 3600_000
const quotaInterval = 15 * 60_000
const refreshLead = 5 * 60_000
const pollConcurrency = 4
type Tick = { at: number, renewal: number | null }
type ModelBody = { model?: string, prompt_cache_key?: string, previous_response_id?: string }

function bodyView(body: Buffer | undefined) {
  return body && new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength)
}

function parseRequestBody(body: Buffer | undefined, chat: boolean, pullfrogModel?: string) {
  if (!body) return { payload: {} as ModelBody, streaming: false, includeUsage: false }
  let data
  try {
    data = JSON.parse(body.toString("utf8"))
  } catch {
    return Response.json({ error: { message: "Invalid JSON" } }, { status: 400 })
  }
  if (!data || typeof data !== "object" || typeof data.model !== "string")
    return Response.json({ error: { message: "A model is required" } }, { status: 400 })
  if (data.previous_response_id != null && typeof data.previous_response_id !== "string")
    return Response.json({ error: { message: "Invalid previous response ID" } }, { status: 400 })
  let streaming = false, includeUsage = false, rewritten: Buffer | undefined
  if (chat) {
    streaming = data.stream === true
    includeUsage = data.stream_options?.include_usage === true
    data = chatRequest(data, pullfrogModel)
    if (!data) return Response.json({ error: { message: "Unsupported chat request" } }, { status: 400 })
    rewritten = Buffer.from(JSON.stringify(data))
  }
  const payload: ModelBody = {
    model: data.model,
    prompt_cache_key: typeof data.prompt_cache_key === "string" ? data.prompt_cache_key : undefined,
    previous_response_id: typeof data.previous_response_id === "string" ? data.previous_response_id : undefined,
  }
  return { payload, streaming, includeUsage, body: rewritten }
}

function codexSession(headers: Headers) {
  return headers.get("thread-id") || headers.get("session-id") || headers.get("session_id")
}

export function usageError(until: number) {
  return { error: { type: "usage_limit_reached", message: "Usage limit reached", resets_at: Math.floor(until / 1000) } }
}

function auth(account: Account, input?: Headers) {
  const headers = new Headers(input)
  headers.set("authorization", "Bearer " + account.credentials.access_token)
  headers.set("chatgpt-account-id", account.credentials.account_id)
  return headers
}

export function retryAt(header: string | null, now: number) {
  const time = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header || "")
  return time > now ? time : now + 60_000
}

export class Pool {
  readonly accounts: Account[]
  readonly router = new Router()
  readonly dir: string
  readonly env: NodeJS.ProcessEnv
  readonly http: typeof fetch
  readonly #anthropicKey?: string
  readonly #owners = new Map<string, { account: Account, at: number }>()
  readonly #claudeChecks = new Map<string, number>()
  readonly #creditRetryAt = new WeakMap<Account, number>()
  readonly warmHours?: Set<number>
  readonly history: Record<string, Tick>
  readonly stateFile: string
  constructor(dir: string, env: NodeJS.ProcessEnv, http: typeof fetch = fetch) {
    this.dir = dir
    // A proxy must not reuse a Claude Code subscription or silently enable API billing.
    this.#anthropicKey = env.TELEPROXY_ANTHROPIC_API_KEY
    if (this.#anthropicKey && (!this.#anthropicKey.startsWith("sk-ant-api") || this.#anthropicKey === env.TELEPROXY_CLIENT_TOKEN))
      throw new Error("Set a dedicated Anthropic Console API key")
    this.env = {
      TELEPROXY_CLAUDE_USAGE: env.TELEPROXY_CLAUDE_USAGE,
      TELEPROXY_CLAUDE_WARM_MODEL: env.TELEPROXY_CLAUDE_WARM_MODEL,
      TELEPROXY_CODEX_CATALOG_VERSION: env.TELEPROXY_CODEX_CATALOG_VERSION,
      TELEPROXY_CODEX_CLIENT_ID: env.TELEPROXY_CODEX_CLIENT_ID,
      TELEPROXY_CODEX_WARM_MODEL: env.TELEPROXY_CODEX_WARM_MODEL,
      TELEPROXY_ALLOW_RESETS: env.TELEPROXY_ALLOW_RESETS, TELEPROXY_POOL_READ_ONLY: env.TELEPROXY_POOL_READ_ONLY,
      TELEPROXY_PULLFROG_MODEL: env.TELEPROXY_PULLFROG_MODEL,
    }
    this.http = http
    if (env.TELEPROXY_WARM_HOURS_UTC) {
      const hours = env.TELEPROXY_WARM_HOURS_UTC.split(",")
      if (!hours.every(h => /^(?:[01]?\d|2[0-3])$/.test(h))) throw new Error("Specify UTC hours from 0 to 23")
      this.warmHours = new Set(hours.map(Number))
    }
    this.accounts = readAccounts(dir)
    this.stateFile = join(dir, ".weekly.json")
    this.history = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, "utf8")) : {}
  }

  async quota(account: Account, operation = "usage", requestId?: string) {
    const credits = operation === "rate-limit-reset-credits"
    const reset = operation === "rate-limit-reset-credits/consume"
    if (reset && (!requestId || !this.resetsEnabled)) throw new Error("Reset disabled")
    const now = Date.now()
    if (operation === "usage" && (account.checkAfter ?? 0) > now) throw new Error("Quota check cooling down")
    if (credits && (this.#creditRetryAt.get(account) ?? 0) > now) throw new Error("Credit check cooling down")
    await fresh(account, this.env, this.http)
    const headers = auth(account)
    headers.set("content-type", "application/json")
    const response = await this.http(quotaBase + operation, {
      method: reset ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(10000),
      body: reset ? JSON.stringify({ redeem_request_id: requestId }) : undefined,
    })
    if (response.status === 401 && !credits) account.needsLogin = true
    if (response.status === 429) {
      const retry = retryAt(response.headers.get("retry-after"), now)
      if (credits) this.#creditRetryAt.set(account, retry)
      else account.checkAfter = retry
    }
    if (!response.ok) throw new Error("Quota unavailable")
    const value = await response.json()
    if (operation === "usage") {
      account.checkAfter = undefined
      const limits = parseLimits("codex", value, now)
      account.session = limits.session
      account.week = limits.week
      account.models = limits.models
      account.checked = now
    }
    if (reset && value.outcome === "reset") {
      account.blockedUntil = 0
      account.usageBlockedUntil = undefined
      account.week = account.session = account.checked = undefined
    }
    return value
  }

  get resetsEnabled() {
    return this.env.TELEPROXY_ALLOW_RESETS === "1" && this.env.TELEPROXY_POOL_READ_ONLY !== "1"
  }

  #owner(kind: string, value: string) {
    const key = affinityKey("codex", kind, value)
    const entry = key && this.#owners.get(key)
    if (entry && entry.at + affinityTtl > Date.now()) return entry.account
  }

  #bind(kind: string, value: string, account: Account) {
    const key = affinityKey("codex", kind, value)
    if (!key) return
    this.#owners.delete(key)
    if (this.#owners.size >= 4096) this.#owners.delete(this.#owners.keys().next().value!)
    this.#owners.set(key, { account, at: Date.now() })
  }

  usageLimit(headers: Headers | undefined, account: Account, resetAt?: number) {
    const now = Date.now()
    const until = resetAt && Number.isFinite(resetAt) && resetAt > now ? resetAt : now + quotaInterval
    account.usageBlockedUntil = Math.max(account.usageBlockedUntil ?? 0, until)
    account.blockedUntil = Math.max(account.blockedUntil, account.usageBlockedUntil)
    const session = headers && codexSession(headers)
    if (session) this.#bind("usage-limit", session, account)
    return account.usageBlockedUntil
  }

  // Another thread on the same depleted account can hit its pin before it sees a provider error.
  pinnedLimit(payload: ModelBody, headers: Headers) {
    const owner = this.#continuation(payload, headers)
    if (!owner || owner.needsLogin) return
    const now = Date.now()
    if (owner.usageBlockedUntil && owner.usageBlockedUntil > now)
      return this.usageLimit(headers, owner, owner.usageBlockedUntil)
    const depleted = [owner.session, owner.week].find(w => w?.left === 0 && (!w.renews || w.renews > now))
    if (depleted) return this.usageLimit(headers, owner, depleted.renews ?? undefined)
  }

  recoverCodex({ sessionId, failedAt, model }: { sessionId?: string, failedAt?: string, model?: string }) {
    const key = affinityKey("codex", "usage-limit", sessionId)
    if (!key || !sessionId || typeof failedAt !== "string" || typeof model !== "string" || !model) return false
    const limit = this.#owners.get(key)
    const now = Date.now()
    const failed = Date.parse(failedAt)
    if (!limit || !Number.isFinite(failed) || now - limit.at > quotaInterval || Math.abs(failed - limit.at) > 90_000) return false
    const owner = this.#owner("websocket-session", sessionId)
    if (owner && owner !== limit.account) return false
    const candidates = this.accounts.filter(a => a.credentials.account_id !== limit.account.credentials.account_id &&
      !a.needsLogin && accountExpiresAt(a) > now + 60_000 &&
      a.checked && now - a.checked <= quotaInterval + 60_000 &&
      [a.session, a.week].some(w => w && (!w.renews || w.renews > now)))
    const next = this.router.choose(candidates, "codex", model, undefined, now)
    if (!next) return false
    // Only the fresh turn moves. Explicit response and turn tokens keep their original owner.
    this.#owners.delete(key)
    this.#bind("websocket-session", sessionId, next)
    return true
  }

  acceptWebSocket(headers: Headers, turnState: string | undefined, account: Account) {
    const session = codexSession(headers)
    if (session) this.#bind("websocket-session", session, account)
    this.bindTurnState(turnState, account)
  }

  bindTurnState(turnState: string | null | undefined, account: Account) {
    if (turnState) this.#bind("turn-state", turnState, account)
  }

  #webSocketOwner(headers: Headers) {
    const session = codexSession(headers)
    if (session) return this.#owner("websocket-session", session)
  }

  #continuation(payload: ModelBody, headers: Headers) {
    const turnState = headers.get(turnStateHeader)
    const previous = payload.previous_response_id
    const turnOwner = turnState ? this.#owner("turn-state", turnState) : undefined
    const responseOwner = previous ? this.#owner("response", previous) : undefined
    if ((turnState && !turnOwner) || (previous && !responseOwner) || (turnOwner && responseOwner && turnOwner !== responseOwner)) return null
    return turnOwner || responseOwner || this.#webSocketOwner(headers)
  }

  async select(payload: ModelBody, headers: Headers, exclude = new Set<string>()) {
    const model = payload.model || ""
    const key = affinityKey("codex", model, payload.prompt_cache_key || codexSession(headers))
    const owner = this.#continuation(payload, headers)
    if (owner === null) return
    for (;;) {
      const now = Date.now()
      const candidates = this.accounts.filter(account => !account.needsLogin && !exclude.has(account.id) && (!owner || account === owner))
      const account = this.router.choose(candidates, "codex", model, key, now)
      if (!account) return
      try {
        await fresh(account, this.env, this.http)
        return account
      } catch {
        account.blockedUntil = Date.now() + 60_000
      }
    }
  }

  upstream(account: Account, endpoint: string, requestHeaders: Headers, query: URLSearchParams) {
    const target = new URL(codexApi + endpoint.slice(3))
    target.search = query.toString()
    const headers = auth(account, requestHeaders)
    return { target, headers }
  }

  async request(endpoint: string, query: URLSearchParams, input: Headers, body: Buffer | undefined, signal: AbortSignal) {
    if (endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens") {
      if (!this.#anthropicKey) return Response.json({
        type: "error", error: { type: "permission_error", message: "Anthropic API access is disabled. Use Claude Code directly for subscription access." },
      }, { status: 403 })
      const target = new URL(endpoint, "https://api.anthropic.com")
      target.search = query.toString()
      const headers = new Headers(input)
      headers.delete("authorization")
      headers.set("x-api-key", this.#anthropicKey)
      headers.set("anthropic-version", headers.get("anthropic-version") || "2023-06-01")
      return this.http(target, { method: "POST", headers, body: bodyView(body), redirect: "manual", signal })
    }
    const version = this.env.TELEPROXY_CODEX_CATALOG_VERSION
    const list = endpoint === "/v1/models" && version && !query.has("client_version")
    if (list) query = new URLSearchParams({ client_version: version })
    const chat = endpoint === "/v1/chat/completions"
    const parsed = parseRequestBody(body, chat, this.env.TELEPROXY_PULLFROG_MODEL)
    if (parsed instanceof Response) return parsed
    const { payload, streaming, includeUsage } = parsed
    if (parsed.body) {
      body = parsed.body
      endpoint = "/v1/responses"
      input.set("accept", "text/event-stream")
    }
    const excluded = new Set<string>()
    const drains: Promise<unknown>[] = []
    const continuation = payload.previous_response_id || input.has(turnStateHeader) || this.#webSocketOwner(input)
    try {
      for (;;) {
        const account = await this.select(payload, input, excluded)
        if (!account) {
          if (drains.length) await Promise.allSettled(drains)
          const until = this.pinnedLimit(payload, input)
          if (until) return Response.json(usageError(until), { status: 429 })
          return Response.json({ error: { message: "No available subscription" } }, { status: 503 })
        }
        const { target, headers } = this.upstream(account, endpoint, input, query)
        account.busy++
        let result: Response
        try {
          result = await this.http(target, { method: body ? "POST" : "GET", headers, body: bodyView(body), redirect: "manual", signal })
        } finally {
          account.busy--
        }
        const limited = (resetAt?: number) => this.usageLimit(input, account, resetAt)
        if (result.status === 401) account.needsLogin = true
        if (result.status !== 429) {
          if (list && result.ok) {
            const catalog: { models: { slug: string }[] } = await result.json()
            const ids = new Set(catalog.models.map(m => m.slug))
            if (this.env.TELEPROXY_PULLFROG_MODEL) ids.add("pullfrog")
            return Response.json({ object: "list", data: [...ids].map(id => ({ id, object: "model", owned_by: "openai" })) })
          }
          if (chat) return await chatReply(result, streaming, includeUsage)
          if (result.ok && endpoint === "/v1/responses") {
            this.bindTurnState(result.headers.get(turnStateHeader), account)
            return trackResponseIds(result, id => this.#bind("response", id, account), limited)
          }
          return result
        }
        account.blockedUntil = Math.max(account.blockedUntil, retryAt(result.headers.get("retry-after"), Date.now()))
        excluded.add(account.id)
        // No replay of a continuation, a network failure, or a started stream.
        if (continuation || !this.accounts.some(a => !a.needsLogin && !excluded.has(a.id)
          && a.blockedUntil <= Date.now() && remaining(a, Date.now(), payload.model).left > 0)) {
          return endpoint === "/v1/responses" ? trackResponseIds(result, () => {}, limited) : result
        }
        // A retry can still succeed, so record exhaustion only for the account while overlapping the drain with the retry.
        const drain = endpoint === "/v1/responses"
          ? discardLimitResponse(result, resetAt => this.usageLimit(undefined, account, resetAt))
          : result.body?.cancel()
        if (drain) drains.push(drain.catch(() => {}))
      }
    } finally {
      if (drains.length) await Promise.allSettled(drains)
    }
  }

  async tick() {
    let index = 0
    const codex = Promise.all(Array.from({ length: Math.min(pollConcurrency, this.accounts.length) }, async () => {
      while (index < this.accounts.length) {
        const account = this.accounts[index++]
        const now = Date.now()
        if (account.needsLogin || account.blockedUntil > now || (account.checkAfter ?? 0) > now) continue
        try {
          if (accountExpiresAt(account) <= now + refreshLead)
            await fresh(account, this.env, this.http, refreshLead)
          if (!account.checked || now - account.checked >= quotaInterval || (account.week?.renews ?? Infinity) <= now)
            await this.quota(account)
          await this.warm(account, now)
        } catch {
          // A provider outage for one subscription must not stop updates for the rest.
          account.checkAfter = Math.max(account.checkAfter ?? 0, now + 60_000)
        }
      }
    }))
    await Promise.allSettled([codex, pollClaude(this, this.#claudeChecks)])
  }

  reserve(id: string, week: Window, now: number) {
    if (week.left !== 100 || (week.renews && week.renews <= now)
      || (this.warmHours && !this.warmHours.has(new Date(now).getUTCHours()))) return false
    const prev = this.history[id]
    if (prev && (now - prev.at < hour || (prev.renewal ? now < prev.renewal : now - prev.at < 7 * 24 * hour))) return false
    // Reserve the week before I/O. Never repeat an ambiguous delivery after a restart.
    this.history[id] = { at: now, renewal: week.renews }
    replaceFile(this.stateFile, JSON.stringify(this.history), 0o600)
    return true
  }

  async warm(account: Account, now: number) {
    const model = this.env.TELEPROXY_CODEX_WARM_MODEL
    const week = account.week
    if (!model || account.needsLogin || this.env.TELEPROXY_POOL_READ_ONLY === "1" || !week || !account.checked || now - account.checked > quotaInterval
      || !remaining(account, now, model).left) return
    await fresh(account, this.env, this.http)
    if (account.busy || account.lastUsed >= account.checked || account.blockedUntil > now || account.week !== week
      || !this.reserve(account.id, week, now)) return
    const { target, headers } = this.upstream(account, "/v1/responses",
      new Headers({ "content-type": "application/json" }), new URLSearchParams())
    const body = { model, reasoning: { effort: "low" }, instructions: "Reply with one word.", input: [{ role: "user", content: "hey" }], store: false, stream: true }
    const response = await this.http(target, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000) })
    if (response.ok && response.body) {
      const reader = response.body.getReader()
      while (!(await reader.read()).done) { /* discard the bounded reply without logging it */ }
    } else await response.body?.cancel()
    if (response.status === 429) account.blockedUntil = retryAt(response.headers.get("retry-after"), now)
    if (response.status === 401) account.needsLogin = true
    return response.ok
  }
}
