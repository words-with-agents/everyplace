import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { createServer, request } from "node:http"
import { join } from "node:path"
import { logout, readAccounts, subscriptionEnded } from "./accounts.ts"
import { built } from "./built.ts"
import { claudeProfiles } from "./claude.ts"
import { claudeCooldowns, closeClaudeRotation, selectClaudeAsync, type ClaudeSelection } from "./claude-rotation.ts"
import type { Pool } from "./pool.ts"

const socket = (dir: string) => join(dir, "control.sock")

// Only fixed operations on a private Unix socket. The model listener never serves management requests.
export function control(pool: Pool) {
  const path = socket(pool.dir)
  const service = createServer(async (req, res) => {
    res.setHeader("x-teleproxy-built", built ?? "unknown")
    try {
      if (req.method !== "POST") throw new Error()
      let body = ""
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk
        if (body.length > 8192) throw new Error()
      }
      const result = await manage(pool, req.url!, JSON.parse(body))
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(result))
    } catch {
      res.writeHead(400).end("{}")
    }
  })
  function listen() {
    service.listen(path, () => chmodSync(path, 0o600))
  }
  service.once("error", async (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE" || !lstatSync(path).isSocket()) throw error
    // A crashed process leaves its socket behind. Never unlink a listening primary.
    try {
      await client(pool.dir, "/status")
    } catch (reason) {
      if ((reason as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error
      unlinkSync(path)
      return listen()
    }
    throw new Error("A primary already owns this pool")
  })
  service.once("close", () => closeClaudeRotation(pool.dir))
  listen()
  return service
}

export async function manage(pool: Pool, path: string, input: ClaudeSelection & { failedAt?: string, auth_index?: string, operation?: string, requestId?: string }) {
  if (path === "/claude" && pool.env.TELEPROXY_POOL_READ_ONLY !== "1") return await selectClaudeAsync(pool.dir, pool.router, input)
  if (path === "/recover-codex") return { ready: pool.env.TELEPROXY_POOL_READ_ONLY !== "1" && pool.recoverCodex(input) }
  const accounts = pool.accounts
  // Routing retains limits until renewal. Reports use the desktop's 20-minute freshness window.
  const now = Date.now()
  const cutoff = now - 20 * 60_000
  const profiles = () => {
    const cooldowns = claudeCooldowns(pool.dir, now)
    return claudeProfiles(pool.dir).map(profile => {
      const { name, checked, plan, models, modelChecked } = profile
      const { retriesAt, modelCooldowns } = cooldowns.get(profile.registration) ?? {}
      const session = (profile.sessionChecked ?? 0) >= cutoff ? profile.session : undefined
      const week = (profile.weekChecked ?? 0) >= cutoff ? profile.week : undefined
      const fresh = Array.from(models ?? []).filter(([key]) => (modelChecked?.[key] ?? 0) >= cutoff)
      return {
        id: "claude-" + name, provider: "claude", name, checked, session, week, plan,
        models: fresh.map(([name, limit]) => ({ name, ...limit })),
        lastWarmAttempt: pool.history?.["claude-" + name]?.at, retriesAt, modelCooldowns,
        state: retriesAt ? "cooldown" : session || week || fresh.length ? "ready" : "untracked",
      }
    })
  }
  if (path === "/status") return [...accounts.map(a => ({
    id: a.id, provider: a.provider, name: a.credentials.localName, session: a.session, week: a.week, checked: a.checked,
    retriesAt: a.blockedUntil > Date.now() ? a.blockedUntil : undefined,
    lastWarmAttempt: pool.history[a.id]?.at,
    state: subscriptionEnded(a, now) ? "paused" : a.needsLogin ? "signin" : a.blockedUntil > Date.now() ? "cooldown" : a.checked ? "ready" : "unchecked",
  })), ...profiles()]
  if (path === "/auth-files") return { resetsEnabled: pool.resetsEnabled, files: [...accounts.map(a => ({
    id: a.id, provider: a.provider, auth_index: a.id, disabled: subscriptionEnded(a, now) || undefined,
    unavailable: !!a.needsLogin || a.blockedUntil > now,
    note: a.credentials.localName && "alias: " + a.credentials.localName,
    id_token: { chatgpt_account_id: a.id },
  })), ...profiles().map(profile => ({
    id: profile.id, provider: profile.provider, note: "alias: " + profile.name, localQuota: profile,
  }))] }
  if (path === "/reload" && pool.env.TELEPROXY_POOL_READ_ONLY !== "1") {
    const damaged: string[] = []
    const saved = readAccounts(pool.dir, damaged)
    let removed = 0
    let renewed = 0
    for (let index = accounts.length - 1; index >= 0; index--) {
      const account = accounts[index]
      if (account.refreshing || damaged.includes(account.path)) continue
      const next = saved.find(a => a.id === account.id)
      // Requests in flight hold the record itself, so they finish on the grant they started with.
      if (!next) {
        // Pinned conversations retain this object after it leaves the pool.
        account.needsLogin = true
        accounts.splice(index, 1)
        removed++
      } else if (account.needsLogin && next.credentials.refresh_token !== account.credentials.refresh_token
        && next.credentials.refresh_token !== account.savedRefresh) {
        // Updated in place: conversations pinned to this subscription continue on the new sign-in.
        Object.assign(account, { credentials: next.credentials, expiresAt: next.expiresAt, expiresAtRaw: next.expiresAtRaw, savedRefresh: undefined, needsLogin: false })
        renewed++
      }
    }
    const added = saved.filter(a => !accounts.some(b => b.id === a.id))
    accounts.push(...added)
    return { added: added.length, removed, renewed, ...(damaged.length > 0 && { damaged: damaged.length }) }
  }
  const account = accounts.find(a => a.id === input.auth_index)
  if (!account) throw new Error()
  if (path === "/logout" && pool.env.TELEPROXY_POOL_READ_ONLY !== "1") {
    logout(account)
    accounts.splice(accounts.indexOf(account), 1)
    return { signedOut: true }
  }
  if (path === "/reset-quota") return {} // A confirmed redemption already cleared the cooldown.
  if (path !== "/api-call") throw new Error()
  const operation = input.operation
  const allowed = ["usage", "rate-limit-reset-credits", "rate-limit-reset-credits/consume"]
  if (!operation || !allowed.includes(operation)) throw new Error()
  if (operation.endsWith("/consume") && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.requestId ?? "")) throw new Error()
  try {
    const body = await pool.quota(account, operation, input.requestId)
    return { status_code: 200, body }
  } catch {
    return { status_code: account.needsLogin ? 401 : 503 }
  }
}

export function client(dir: string, path: string, input?: string | object) {
  return new Promise<string>((resolve, reject) => {
    const req = request({ socketPath: socket(dir), method: "POST", path, signal: AbortSignal.timeout(10000) }, res => {
      let body = ""
      res.setEncoding("utf8")
      res.on("data", chunk => { body += chunk })
      res.on("end", () => res.statusCode === 200 ? resolve(body) : reject(new Error("Control operation refused")))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(JSON.stringify(typeof input === "string" ? { auth_index: input } : input ?? {}))
  })
}
