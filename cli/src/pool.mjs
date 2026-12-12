import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"

export async function login(provider, keyFile, output) {
  if (provider !== "claude" && provider !== "codex") throw new Error("Run loadout pool login <claude|codex>.")
  if (!output.isTTY) throw new Error("Run Pool sign-in in a private terminal on this computer.")
  const key = readFileSync(keyFile, "utf8").trim()
  if (!key) throw new Error("The Pool management key file is empty.")

  // The local service handles the callback and owns the account store.
  async function request(path) {
    const response = await fetch(`http://127.0.0.1:8317/v0/management/${path}`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`Pool sign-in failed (HTTP ${response.status}). Check the local service and management key.`)
    return response.json().catch(() => { throw new Error("Invalid response from the local Pool service.") })
  }

  const claude = provider === "claude"
  const { url, state } = await request(`${claude ? "anthropic" : "codex"}-auth-url?is_webui=true`)
  const origin = claude ? "https://claude.ai" : "https://auth.openai.com"
  const link = URL.parse(url)
  if (!state || link?.origin !== origin || link.pathname !== "/oauth/authorize" || link.username || link.password || link.searchParams.get("state") !== state)
    throw new Error("Pool returned an invalid sign-in link.")
  output.write(`Open this link on this computer and choose the account to add:\n${link.href}\n`)

  const deadline = Date.now() + 300_000
  while (Date.now() < deadline) {
    const result = await request(`get-auth-status?state=${encodeURIComponent(state)}`)
    if (result.status === "ok" && result.saved !== false && !result.requires_sign_in) {
      output.write(`Signed in to ${claude ? "Claude Code" : "Codex"}.\n`)
      return 0
    }
    if (result.status !== "wait") throw new Error("Sign-in failed. Start a new Pool login.")
    await sleep(2000)
  }
  throw new Error("Sign-in timed out. Start a new Pool login.")
}
