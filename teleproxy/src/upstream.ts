import type { TeleproxyConfig } from "./config.ts"
import { turnStateHeader } from "./continuations.ts"
import { affinityKey } from "./routing.ts"

type Upstream = "primary" | "standby"

function upstreamUrl(base: URL, endpoint: string) {
  const target = new URL(base)
  target.pathname = `${target.pathname.replace(/\/$/, "")}${endpoint}`
  return target
}

export function createUpstreamRouter(config: TeleproxyConfig) {
  const owners = new Map<string, { upstream: Upstream, expires: number }>()
  let probing: Promise<Upstream> | undefined

  function probePrimary(base: URL): Promise<Upstream> {
    if (probing) return probing
    // A dead SSH tunnel can still accept TCP. Probe without sending a credential or replaying a turn.
    probing = fetch(upstreamUrl(base, "/v1/models"), {
      method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(Math.min(2000, Math.floor(config.timeoutMs / 2))),
    }).then(
      async (res): Promise<Upstream> => {
        await res.body?.cancel().catch(() => {})
        return "primary"
      },
      (): Upstream => "standby",
    ).finally(() => {
      probing = undefined
    })
    return probing
  }

  return async (endpoint: string, headers: Headers) => {
    if (config.pool) throw new Error("Select an account first")
    const fallback = config.codexFallback
    const codex = endpoint === "/v1/models" || endpoint === "/v1/responses"
    const trackState = !!fallback && endpoint === "/v1/responses"
    const key = trackState ? affinityKey("codex", "turn-state", headers.get(turnStateHeader)) : undefined
    const owner = key ? owners.get(key) : undefined
    let upstream: Upstream = "primary"
    if (fallback && codex) {
      if (owner && owner.expires > Date.now()) {
        upstream = owner.upstream
      } else {
        upstream = await probePrimary(config.upstream)
      }
    }

    const onTurnState = trackState ? (state: string | null | undefined) => {
      const observed = affinityKey("codex", "turn-state", state?.trim())
      if (!observed) return
      owners.delete(observed)
      if (owners.size >= 4096) owners.delete(owners.keys().next().value!)
      owners.set(observed, { upstream, expires: Date.now() + 30 * 60_000 })
    } : undefined

    const messages = endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens"
    const local = upstream === "standby" ? fallback : messages ? config.messages : undefined
    if (local) {
      headers.set("authorization", `Bearer ${local.key}`)
      return { target: new URL(`http://127.0.0.1:${local.port}${endpoint}`), headers, timeoutMs: config.timeoutMs, onTurnState }
    }
    if (config.upstreamAuth === "bearer") headers.set("authorization", `Bearer ${config.upstreamKey}`)
    else headers.set("x-api-key", config.upstreamKey)
    headers.set("user-agent", "everyplace-teleproxy-pilot")
    return { target: upstreamUrl(config.upstream, endpoint), headers, timeoutMs: config.timeoutMs, onTurnState }
  }
}
