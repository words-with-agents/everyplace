import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { Account } from "./accounts.ts"

const key = /^(?:claude:[a-z0-9][a-z0-9_-]{0,47}|codex:[a-z0-9_-]{1,48})$/
export function validSubscriptionEnd(at: number, now: number) {
  return at > now && at < now + 3650 * 86_400_000
}

const file = (dir: string) => join(dir, "subscriptions.json")

// Maxi-entered end dates, by "<provider>:<account name>". Anything unreadable, expired or odd is ignored.
export function subscriptionEnds(dir: string, now: number) {
  const ends = new Map<string, number>()
  try {
    const info = lstatSync(file(dir))
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077) return ends
    for (const [name, entry] of Object.entries(JSON.parse(readFileSync(file(dir), "utf8")) as Record<string, { endsAt?: unknown }>)) {
      const raw = entry?.endsAt
      const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN
      if (key.test(name) && validSubscriptionEnd(at, now)) ends.set(name, at)
    }
  } catch {}
  return ends
}

export function applySubscriptionEnds(dir: string, accounts: Account[], now: number) {
  const ends = subscriptionEnds(dir, now)
  for (const account of accounts) {
    const { localName, cancelledSubscriptionEndsAt } = account.credentials
    const confirmed = typeof cancelledSubscriptionEndsAt === "string" ? Date.parse(cancelledSubscriptionEndsAt) : NaN
    const manual = localName ? ends.get("codex:" + localName) : undefined
    account.endsAt = manual ?? (confirmed > now ? confirmed : undefined)
  }
}

export function setSubscriptionEnd(dir: string, name: string, endsAt: number | null) {
  if (!key.test(name)) throw new Error("Invalid subscription account name")
  let data: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(readFileSync(file(dir), "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed
  } catch {}
  if (endsAt === null) delete data[name]
  else data[name] = { endsAt: new Date(endsAt).toISOString() }
  const tmp = file(dir) + "." + randomUUID()
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  renameSync(tmp, file(dir))
}
