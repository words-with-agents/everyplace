import { createHash, randomUUID } from "node:crypto"
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { spawnSync } from "node:child_process"
import type { Candidate } from "./routing.ts"
import { applySubscriptionEnds } from "./subscriptions.ts"

type Credentials = {
  type: "codex"
  access_token: string
  refresh_token: string
  expired: string
  account_id: string
  cancelledSubscriptionEndsAt?: string
  disabled?: boolean
  localName?: string
}

export type Account = Candidate & {
  provider: "codex"
  path: string
  credentials: Credentials
  expiresAt: number
  expiresAtRaw?: string
  cancelledEndsAt?: number
  cancelledEndsAtRaw?: string
  refreshing?: Promise<void>
  /** The refresh token the file holds while the provider's newer one could not be saved yet. */
  savedRefresh?: string
  checked?: number
  checkAfter?: number
  needsLogin?: boolean
  /** The token the provider refused before its expiry date. The next use renews it. */
  rejected?: Credentials
  /** The token that renewal produced. A 401 on it asks for a sign-in. */
  retried?: Credentials
  usageBlockedUntil?: number
}

export function accountExpiresAt(account: Account): number {
  const raw = account.credentials.expired
  if (account.expiresAtRaw !== raw) {
    account.expiresAt = Date.parse(raw)
    account.expiresAtRaw = raw
  }
  return account.expiresAt
}

export function accountCancelledEndsAt(account: Account): number {
  const raw = account.credentials.cancelledSubscriptionEndsAt
  if (account.cancelledEndsAtRaw !== raw) {
    account.cancelledEndsAt = typeof raw === "string" ? Date.parse(raw) : NaN
    account.cancelledEndsAtRaw = raw
  }
  return account.cancelledEndsAt ?? NaN
}

export function subscriptionEnded(account: Account, now: number) {
  return accountCancelledEndsAt(account) <= now
}

function tokenExpiry(token: string): number {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp * 1000
}

export function isPrivateDirectory(dir: string) {
  const info = lstatSync(dir, { throwIfNoEntry: false })
  return !!info?.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077)
}

export function privateDirectory(dir: string) {
  if (!isAbsolute(dir)) throw new Error("Use an absolute pool directory")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!isPrivateDirectory(dir))
    throw new Error("Use a private, owner-only pool directory")
  return dir
}

function assertPrivateFile(stat: { isFile(): boolean, uid: number, mode: number }) {
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error("Account files must be private regular files")
}

function parseCredentials(raw: string): Credentials {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error("Unreadable subscription record")
  }
  if (!data || data.type !== "codex" || !data.access_token || !data.refresh_token
    || !Date.parse(data.expired) || !data.account_id)
    throw new Error("Invalid subscription")
  if (typeof data.localName !== "string" || !/^[a-z0-9_-]{1,48}$/.test(data.localName)) delete data.localName
  return data
}

function read(path: string): Credentials {
  assertPrivateFile(lstatSync(path))
  return parseCredentials(readFileSync(path, "utf8"))
}

async function readAsync(path: string): Promise<Credentials> {
  assertPrivateFile(await lstat(path))
  return parseCredentials(await readFile(path, "utf8"))
}

/** The accounts whose file parses. A damaged one is named in the log and in `damaged`, and the others still load. */
export function readAccounts(dir: string, damaged: string[] = []): Account[] {
  const accounts = readdirSync(privateDirectory(dir)).sort().filter(file => /^codex-.+\.json$/.test(file)).flatMap(file => {
    const path = join(dir, file)
    assertPrivateFile(lstatSync(path))
    let credentials: Credentials
    try {
      credentials = parseCredentials(readFileSync(path, "utf8"))
    } catch (error) {
      damaged.push(path)
      console.error(`Skipped the Codex account in ${path}: ${(error as Error).message}. Remove that file and sign in again.`)
      return []
    }
    if (credentials.disabled) return []
    const id = createHash("sha256").update(JSON.stringify([file, credentials.account_id])).digest("hex").slice(0, 16)
    return [{ path, id, provider: credentials.type, credentials, expiresAt: Date.parse(credentials.expired), expiresAtRaw: credentials.expired, lastUsed: 0, busy: 0, blockedUntil: 0 }]
  })
  applySubscriptionEnds(dir, accounts, Date.now())
  return accounts
}

export function login(dir: string, provider: string, name: string) {
  if (provider !== "codex" || !name || !/^[a-z0-9_-]{1,48}$/.test(name))
    throw new Error("Use login codex <name>. Claude subscriptions stay in Claude Code.")
  if (process.platform !== "linux" || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Sign in on a private Linux terminal")
  const folder = mkdtempSync(join(privateDirectory(dir), ".login-"))
  try {
    const env = { HOME: folder, CODEX_HOME: folder, PATH: process.env.PATH, TERM: process.env.TERM }
    const result = spawnSync("codex", ["login", "--device-auth"], { stdio: "inherit", env, cwd: folder })
    if (result.status !== 0) throw new Error("Sign-in cancelled")
    const { tokens } = JSON.parse(readFileSync(join(folder, "auth.json"), "utf8"))
    const expired = tokenExpiry(tokens.access_token)
    const credentials: Credentials = {
      type: provider, localName: name, expired: new Date(expired).toISOString(),
      access_token: tokens.access_token, refresh_token: tokens.refresh_token, account_id: tokens.account_id,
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
  const endpoint = "https://auth.openai.com/oauth/token"
  const fields = { grant_type: "refresh_token", client_id: clientId, refresh_token: current.refresh_token }
  const response = await http(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  })
  if (!response.ok) {
    if ([400, 401, 403].includes(response.status)) account.needsLogin = true
    // An unread body keeps its socket open until the provider closes it or the request times out.
    await response.body?.cancel().catch(() => {})
    throw new Error("Provider refused renewal")
  }
  const value = await response.json()
  if (!value.access_token) throw new Error("Missing session")
  const expires = value.expires_in > 0 ? Date.now() + value.expires_in * 1000 : tokenExpiry(value.access_token)
  const next = { ...current, access_token: value.access_token, refresh_token: value.refresh_token || current.refresh_token,
    expired: new Date(expires).toISOString() }
  if ((await readAsync(account.path)).refresh_token !== (account.savedRefresh ?? current.refresh_token)) throw new Error("Subscription changed")
  // The provider already retired the old grant, so memory keeps the new one even when the save fails.
  if (account.rejected === current) account.retried = next
  account.credentials = next
  account.expiresAt = expires
  account.expiresAtRaw = next.expired
  account.savedRefresh = current.refresh_token
  const tmp = account.path + "." + randomUUID()
  try {
    await writeFile(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
    await rename(tmp, account.path)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
  account.savedRefresh = undefined
}

export async function fresh(account: Account, env: NodeJS.ProcessEnv, http: typeof fetch, marginMs = 60_000) {
  if (account.needsLogin) throw new Error("Sign in again")
  const expires = account.rejected === account.credentials ? 0 : accountExpiresAt(account)
  if (expires > Date.now() + marginMs) return
  const id = env.TELEPROXY_CODEX_CLIENT_ID
  if (!id || env.TELEPROXY_POOL_READ_ONLY === "1") {
    if (expires > Date.now()) return
    account.needsLogin = true
    throw new Error("Renewal disabled")
  }
  account.refreshing ??= renew(account, id, http).finally(() => { account.refreshing = undefined })
  await account.refreshing
}

/**
 * The provider answered 401 to `credentials`. Its tokens can stop working before the date they carry, so the first 401
 * leaves the subscription signed in and makes its next use renew the grant. Returns true when the caller may send again.
 * A revoked grant fails that renewal, and a renewed token that is refused too asks for a sign-in.
 */
export function rejected(account: Account, credentials: Credentials, env: NodeJS.ProcessEnv) {
  if (account.credentials !== credentials) {
    // Another request may have already renewed this exact token while the 401 was in flight.
    return account.rejected === credentials && account.retried === account.credentials
  }
  if (account.retried === credentials || !env.TELEPROXY_CODEX_CLIENT_ID || env.TELEPROXY_POOL_READ_ONLY === "1") {
    account.needsLogin = true
    return false
  }
  account.rejected = credentials
  return true
}

export function logout(account: Account) {
  if (account.refreshing || account.busy) throw new Error("Account is busy")
  unlinkSync(account.path)
  account.needsLogin = true
}
