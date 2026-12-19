import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { Candidate } from "./routing.ts"

const key = /^(claude|codex):[a-z0-9][a-z0-9_-]{0,47}$/
const maxAhead = 10 * 365 * 86_400_000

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
      if (key.test(name) && at > now && at < now + maxAhead) ends.set(name, at)
    }
  } catch {}
  return ends
}

export function applySubscriptionEnds(dir: string, accounts: Array<Candidate & { credentials: { localName?: string } }>, now: number) {
  const ends = subscriptionEnds(dir, now)
  for (const account of accounts) account.endsAt = ends.get("codex:" + account.credentials.localName)
}

export function setSubscriptionEnd(dir: string, name: string, endsAt: number | null) {
  let data: Record<string, unknown> = {}
  try {
    data = JSON.parse(readFileSync(file(dir), "utf8"))
  } catch {}
  if (endsAt === null) delete data[name]
  else data[name] = { endsAt: new Date(endsAt).toISOString() }
  const tmp = file(dir) + "." + randomUUID()
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 })
  renameSync(tmp, file(dir))
}
