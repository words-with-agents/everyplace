import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { accountCancelledEndsAt, type Account } from "./accounts.ts"

const key = /^(?:claude:[a-z0-9][a-z0-9_-]{0,47}|codex:[a-z0-9_-]{1,48})$/
const RACY_MS = 20
const RACY_NS = 20_000_000n

export function validSubscriptionEnd(at: number, now: number) {
  return at > now && at < now + 3650 * 86_400_000
}

const file = (dir: string) => join(dir, "subscriptions.json")

type CachedSubscriptions = {
  ino: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  scannedAtNs: bigint
  entries: Array<[string, number]>
}

const subscriptionsCache = new Map<string, CachedSubscriptions>()
const emptyEnds = new Map<string, number>()

export function wallClockNs() {
  return BigInt(Math.trunc(performance.timeOrigin + performance.now())) * 1_000_000n
}

export function isFreshStat(
  stat: { ino: bigint, mtimeNs: bigint, ctimeNs: bigint, size: bigint },
  cached: { ino: bigint, mtimeNs: bigint, ctimeNs: bigint, size: bigint, scannedAtNs: bigint },
) {
  const latestNs = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs
  return stat.ino === cached.ino
    && stat.mtimeNs === cached.mtimeNs
    && stat.ctimeNs === cached.ctimeNs
    && stat.size === cached.size
    && cached.scannedAtNs - latestNs >= RACY_NS
}

export function isFreshMs(
  stat: { ino: number, mtimeMs: number, ctimeMs: number, size?: number },
  cached: { ino: number, mtimeMs: number, ctimeMs: number, size?: number, scannedAt: number },
) {
  return stat.ino === cached.ino
    && stat.mtimeMs === cached.mtimeMs
    && stat.ctimeMs === cached.ctimeMs
    && (cached.size === undefined || stat.size === cached.size)
    && cached.scannedAt - Math.max(stat.mtimeMs, stat.ctimeMs) >= RACY_MS
}

// Maxi-entered end dates, by "<provider>:<account name>". Anything unreadable, expired or odd is ignored.
export function subscriptionEnds(dir: string, now: number) {
  const path = file(dir)
  let info
  try {
    info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  } catch {
    subscriptionsCache.delete(path)
    return emptyEnds
  }
  const uid = process.getuid?.()
  if (!info?.isFile() || uid === undefined || info.uid !== BigInt(uid) || (info.mode & 0o077n)) {
    subscriptionsCache.delete(path)
    return emptyEnds
  }
  let cached = subscriptionsCache.get(path)
  if (!cached || !isFreshStat(info, cached)) {
    const scannedAtNs = wallClockNs()
    const entries: Array<[string, number]> = []
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [name, entry] of Object.entries(parsed)) {
          const raw = entry && typeof entry === "object" && "endsAt" in entry ? entry.endsAt : undefined
          const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN
          if (key.test(name) && Number.isFinite(at)) entries.push([name, at])
        }
      }
    } catch {
      return emptyEnds
    }
    if (subscriptionsCache.size > 256) subscriptionsCache.clear()
    cached = { ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size, scannedAtNs, entries }
    subscriptionsCache.set(path, cached)
  }
  if (!cached.entries.length) return emptyEnds
  let ends: Map<string, number> | undefined
  for (const [name, at] of cached.entries) {
    if (validSubscriptionEnd(at, now)) {
      ends ??= new Map()
      ends.set(name, at)
    }
  }
  return ends ?? emptyEnds
}

export function applySubscriptionEnds(dir: string, accounts: Account[], now: number) {
  const ends = subscriptionEnds(dir, now)
  for (const account of accounts) {
    const localName = account.credentials.localName
    const confirmed = accountCancelledEndsAt(account)
    const manual = ends.size && localName ? ends.get("codex:" + localName) : undefined
    account.endsAt = manual ?? (confirmed > now ? confirmed : undefined)
  }
}

// Saving over a file that could not be read would drop the end dates of the other accounts.
function savedEnds(path: string): Record<string, unknown> {
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return {}
    const saved = JSON.parse(readFileSync(path, "utf8"))
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved
  } catch {}
  throw new Error(`Could not read ${path}, so nothing was saved. Fix or remove that file, then set the date again.`)
}

export function setSubscriptionEnd(dir: string, name: string, endsAt: number | null) {
  if (!key.test(name)) throw new Error("Invalid subscription account name")
  const data = savedEnds(file(dir))
  if (endsAt === null) delete data[name]
  else data[name] = { endsAt: new Date(endsAt).toISOString() }
  const tmp = file(dir) + "." + randomUUID()
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  renameSync(tmp, file(dir))
  subscriptionsCache.delete(file(dir))
}
