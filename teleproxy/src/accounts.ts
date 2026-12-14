import { createHash, randomUUID } from "node:crypto"
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { spawnSync } from "node:child_process"
import type { Candidate, Provider } from "./routing.ts"

type Credentials = {
  type: Provider
  access_token: string
  refresh_token: string
  expired: string
  account_id?: string
  disabled?: boolean
  localName?: string
}

export type Account = Candidate & {
  path: string
  credentials: Credentials
  refreshing?: Promise<void>
  checked?: number
  checkAfter?: number
  needsLogin?: boolean
}

export function privateDirectory(dir: string) {
  if (!isAbsolute(dir)) throw new Error("Use an absolute pool directory")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error("Use a private, owner-only pool directory")
  return dir
}

function read(path: string): Credentials {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error("Account files must be private regular files")
  let data
  try {
    data = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    throw new Error("Unreadable subscription record")
  }
  if (!data || !["claude", "codex"].includes(data.type) || !data.access_token || !data.refresh_token
    || !Date.parse(data.expired) || (data.type === "codex" && !data.account_id))
    throw new Error("Invalid subscription")
  if (typeof data.localName !== "string" || !/^[a-z0-9_-]{1,48}$/.test(data.localName)) delete data.localName
  return data
}

export function readAccounts(dir: string): Account[] {
  return readdirSync(privateDirectory(dir)).sort().filter(file => /^(claude|codex)-.+\.json$/.test(file)).flatMap(file => {
    const path = join(dir, file)
    const credentials = read(path)
    if (credentials.disabled) return []
    const id = createHash("sha256").update(JSON.stringify([file, credentials.account_id])).digest("hex").slice(0, 16)
    return [{ path, id, provider: credentials.type, credentials, lastUsed: 0, busy: 0, blockedUntil: 0 }]
  })
}

export function login(dir: string, provider: string, name: string) {
  if (process.platform !== "linux" || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Sign in on a private Linux terminal")
  if (!["claude", "codex"].includes(provider) || !/^[a-z0-9_-]{1,48}$/.test(name))
    throw new Error("Use login <claude|codex> <name>")
  const folder = mkdtempSync(join(privateDirectory(dir), ".login-"))
  const codex = provider === "codex"
  try {
    const args = codex ? ["login", "--device-auth"] : ["auth", "login", "--claudeai"]
    const env = { HOME: folder, CODEX_HOME: folder, CLAUDE_CONFIG_DIR: folder, PATH: process.env.PATH, TERM: process.env.TERM }
    const result = spawnSync(provider, args, { stdio: "inherit", env, cwd: folder })
    if (result.status !== 0) throw new Error("Sign-in cancelled")
    const session = JSON.parse(readFileSync(join(folder, codex ? "auth.json" : ".credentials.json"), "utf8"))
    const oauth = codex ? session.tokens : session.claudeAiOauth
    const expired = codex ? JSON.parse(Buffer.from(oauth.access_token.split(".")[1], "base64url").toString()).exp * 1000 : oauth.expiresAt
    const credentials = {
      type: provider, localName: name, expired: new Date(expired).toISOString(),
      access_token: codex ? oauth.access_token : oauth.accessToken,
      refresh_token: codex ? oauth.refresh_token : oauth.refreshToken,
      account_id: codex ? oauth.account_id : undefined,
    }
    const staged = join(folder, "new.json")
    writeFileSync(staged, JSON.stringify(credentials), { flag: "wx", mode: 0o600 })
    read(staged)
    linkSync(staged, join(dir, provider + "-" + name + ".json"))
  } catch {
    throw new Error("Sign-in failed. Check the provider CLI and use an unused account name.")
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

// Only the primary owns refresh. Never redeem the same rotating grant in two workers.
async function renew(account: Account, clientId: string, http: typeof fetch) {
  const current = account.credentials
  const codex = account.provider === "codex"
  const endpoint = codex ? "https://auth.openai.com/oauth/token" : "https://platform.claude.com/v1/oauth/token"
  const fields = { grant_type: "refresh_token", client_id: clientId, refresh_token: current.refresh_token }
  const response = await http(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": codex ? "application/x-www-form-urlencoded" : "application/json" },
    body: codex ? new URLSearchParams(fields) : JSON.stringify(fields),
  })
  if (!response.ok) {
    if ([400, 401, 403].includes(response.status)) account.needsLogin = true
    throw new Error("Provider refused renewal")
  }
  const value = await response.json()
  if (!value.access_token || !(value.expires_in > 0)) throw new Error("Missing session")
  const next = { ...current, access_token: value.access_token, refresh_token: value.refresh_token || current.refresh_token,
    expired: new Date(Date.now() + value.expires_in * 1000).toISOString() }
  if (read(account.path).refresh_token !== current.refresh_token) throw new Error("Subscription changed")
  const tmp = account.path + "." + randomUUID()
  writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
  renameSync(tmp, account.path)
  account.credentials = next
}

export async function fresh(account: Account, env: NodeJS.ProcessEnv, http: typeof fetch) {
  if (account.needsLogin) throw new Error("Sign in again")
  const expires = Date.parse(account.credentials.expired)
  if (expires > Date.now() + 60_000) return
  const id = env["TELEPROXY_" + account.provider.toUpperCase() + "_CLIENT_ID"]
  if (!id || env.TELEPROXY_POOL_READ_ONLY === "1") {
    if (expires > Date.now()) return
    account.needsLogin = true
    throw new Error("Renewal disabled")
  }
  account.refreshing ??= renew(account, id, http).finally(() => { account.refreshing = undefined })
  await account.refreshing
}

export function logout(account: Account) {
  if (account.refreshing || account.busy) throw new Error("Account is busy")
  unlinkSync(account.path)
  account.needsLogin = true
}
