import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { textChat, chatReply } from "./chat.ts"
import { fresh, readAccounts, type Account } from "./accounts.ts"
import { affinityKey, parseLimits, remaining, Router, type Provider } from "./routing.ts"

const api = {
  claude: "https://api.anthropic.com",
  codex: "https://chatgpt.com/backend-api/codex",
}
const quotaBase = {
  claude: api.claude + "/api/oauth/",
  codex: "https://chatgpt.com/backend-api/wham/",
}
const hour = 3600_000
type Tick = { at: number, renewal: number | null }
type ModelBody = { model?: string, prompt_cache_key?: string, metadata?: { user_id?: string }, previous_response_id?: string }

function auth(account: Account, input?: Headers) {
  const headers = new Headers(input)
  headers.set("authorization", "Bearer " + account.credentials.access_token)
  if (account.provider === "codex") {
    headers.set("chatgpt-account-id", account.credentials.account_id!)
  } else {
    headers.set("anthropic-version", headers.get("anthropic-version") || "2023-06-01")
    const betas = new Set((headers.get("anthropic-beta") || "").split(",").filter(Boolean))
    betas.add("oauth-2025-04-20")
    headers.set("anthropic-beta", [...betas].join(","))
  }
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
  readonly warmHours?: Set<number>
  readonly history: Record<string, Tick>
  readonly stateFile: string
  constructor(dir: string, env: NodeJS.ProcessEnv, http: typeof fetch = fetch) {
    this.dir = dir
    this.env = {
      TELEPROXY_CLAUDE_CLIENT_ID: env.TELEPROXY_CLAUDE_CLIENT_ID, TELEPROXY_CODEX_CLIENT_ID: env.TELEPROXY_CODEX_CLIENT_ID,
      TELEPROXY_CLAUDE_WARM_MODEL: env.TELEPROXY_CLAUDE_WARM_MODEL, TELEPROXY_CODEX_WARM_MODEL: env.TELEPROXY_CODEX_WARM_MODEL,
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
    const { provider } = account
    const reset = operation === "rate-limit-reset-credits/consume"
    if (reset && (!requestId || this.env.TELEPROXY_ALLOW_RESETS !== "1" || this.env.TELEPROXY_POOL_READ_ONLY === "1"))
      throw new Error("Reset disabled")
    const now = Date.now()
    if (operation === "usage" && (account.checkAfter ?? 0) > now) throw new Error("Quota check cooling down")
    await fresh(account, this.env, this.http)
    const headers = auth(account)
    headers.set("content-type", "application/json")
    const response = await this.http(quotaBase[provider] + operation, {
      method: reset ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(10000),
      body: reset ? JSON.stringify({ redeem_request_id: requestId }) : undefined,
    })
    if (response.status === 401) account.needsLogin = true
    if (response.status === 429) account.checkAfter = retryAt(response.headers.get("retry-after"), now)
    if (!response.ok) throw new Error("Quota unavailable")
    const value = await response.json()
    if (operation === "usage") {
      account.checkAfter = undefined
      const limits = parseLimits(provider, value, now)
      account.session = limits.session
      account.week = limits.week
      account.models = limits.models
      account.checked = now
    }
    if (reset && value.outcome === "reset") {
      account.blockedUntil = 0
      account.week = account.session = account.checked = undefined
    }
    return value
  }

  async select(provider: Provider, payload: ModelBody, session?: string, exclude = new Set<string>()) {
    const model = payload.model || ""
    const key = affinityKey(provider, model, payload.prompt_cache_key || session || payload.metadata?.user_id)
    for (;;) {
      const account = this.router.choose(this.accounts.filter(a => !a.needsLogin && !exclude.has(a.id)), provider, model, key, Date.now())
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
    const codex = account.provider === "codex"
    const target = new URL(api[account.provider] + (codex ? endpoint.slice(3) : endpoint))
    target.search = query.toString()
    const headers = auth(account, requestHeaders)
    return { target, headers }
  }

  async request(endpoint: string, query: URLSearchParams, input: Headers, body: Buffer | undefined, signal: AbortSignal) {
    const provider = endpoint.startsWith("/v1/messages") ? "claude" : "codex"
    let payload: ModelBody = {}
    const chat = endpoint === "/v1/chat/completions"
    if (body) {
      let data
      try {
        data = JSON.parse(body.toString("utf8"))
      } catch {
        return Response.json({ error: { message: "Invalid JSON" } }, { status: 400 })
      }
      if (!data || typeof data !== "object" || typeof data.model !== "string")
        return Response.json({ error: { message: "A model is required" } }, { status: 400 })
      if (chat) {
        data = textChat(data, this.env.TELEPROXY_PULLFROG_MODEL)
        if (!data) return Response.json({ error: { message: "Only non-streaming text chat is supported" } }, { status: 400 })
        body = Buffer.from(JSON.stringify(data))
        endpoint = "/v1/responses"
        input.set("accept", "text/event-stream")
      }
      payload = data
    }
    const excluded = new Set<string>()
    const session = input.get("session_id") || undefined
    for (;;) {
      const account = await this.select(provider, payload, session, excluded)
      if (!account) return Response.json({ error: { message: "No available subscription" } }, { status: 503 })
      const { target, headers } = this.upstream(account, endpoint, input, query)
      account.busy++
      let result: Response
      try {
        result = await this.http(target, { method: body ? "POST" : "GET", headers, body: body && new Uint8Array(body), redirect: "manual", signal })
      } finally {
        account.busy--
      }
      if (result.status === 401 || result.status === 403) account.needsLogin = true
      if (result.status !== 429) return chat ? chatReply(result) : result
      account.blockedUntil = retryAt(result.headers.get("retry-after"), Date.now())
      excluded.add(account.id)
      // No replay of a continuation, a network failure, or a started stream.
      if (payload.previous_response_id || !this.accounts.some(a => a.provider === provider && !a.needsLogin && !excluded.has(a.id)
        && a.blockedUntil <= Date.now() && remaining(a, Date.now(), payload.model).left > 0)) return result
      await result.body?.cancel()
    }
  }

  async tick() {
    for (const account of this.accounts) {
      const now = Date.now()
      if (account.needsLogin || account.blockedUntil > now || (account.checkAfter ?? 0) > now) continue
      try {
        if (!account.checked || now - account.checked >= 15 * 60_000 || (account.week?.renews ?? Infinity) <= now)
          await this.quota(account)
        await this.warm(account, now)
      } catch {
        // A provider outage for one subscription must not stop updates for the rest.
        account.checkAfter = Math.max(account.checkAfter ?? 0, now + 60_000)
      }
    }
  }

  async warm(account: Account, now: number) {
    if (this.warmHours && !this.warmHours.has(new Date(now).getUTCHours())) return
    const model = this.env["TELEPROXY_" + account.provider.toUpperCase() + "_WARM_MODEL"]
    const week = account.week
    if (!model || account.needsLogin || this.env.TELEPROXY_POOL_READ_ONLY === "1" || !week || !account.checked || now - account.checked > 15 * 60_000
      || week.left !== 100 || account.busy || account.lastUsed >= account.checked || account.blockedUntil > now
      || (week.renews && week.renews <= now) || !remaining(account, now, model).left) return
    await fresh(account, this.env, this.http)
    const prev = this.history[account.id]
    if (prev && (now - prev.at < hour || (prev.renewal ? now < prev.renewal : now - prev.at < 7 * 24 * hour))) return
    const claude = account.provider === "claude"
    const { target, headers } = this.upstream(account, claude ? "/v1/messages" : "/v1/responses",
      new Headers({ "content-type": "application/json" }), new URLSearchParams())
    const body = claude ? { model, max_tokens: 1, messages: [{ role: "user", content: "hey" }] }
      : { model, instructions: "Reply with one word.", input: [{ role: "user", content: "hey" }], store: false, stream: true }
    // Reserve the week before I/O. Never repeat an ambiguous delivery after a restart.
    this.history[account.id] = { at: now, renewal: week.renews }
    writeFileSync(this.stateFile + ".tmp", JSON.stringify(this.history), { mode: 0o600 })
    renameSync(this.stateFile + ".tmp", this.stateFile)
    const response = await this.http(target, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000) })
    if (response.ok && response.body) {
      const reader = response.body.getReader()
      while (!(await reader.read()).done) { /* discard the bounded reply without logging it */ }
    } else await response.body?.cancel()
    if (response.status === 429) account.blockedUntil = retryAt(response.headers.get("retry-after"), now)
    if (response.status === 401 || response.status === 403) account.needsLogin = true
    return response.ok
  }
}
