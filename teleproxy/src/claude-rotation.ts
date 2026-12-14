import { chmodSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { claudeProfiles } from "./claude.ts"
import type { Router } from "./routing.ts"

export interface ClaudeSelection {
  key?: string
  directory?: string
  resume?: boolean
  probe?: boolean
  registration?: string
  reset?: number
  event?: "started" | "limited"
}

export function selectClaude(dir: string, router: Router, input: ClaudeSelection) {
  const { key, resume, probe, registration, directory, event } = input
  for (const id of [key, registration, directory]) {
    if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) throw new Error("Invalid routing key")
  }
  const profiles = claudeProfiles(dir)
  if (probe) return { name: profiles[0]?.name }
  const now = Date.now()
  const path = join(dir, "claude-rotation.db")
  const db = new DatabaseSync(path)
  try {
    chmodSync(path, 0o600)
    db.exec(`CREATE TABLE IF NOT EXISTS selections (profile TEXT PRIMARY KEY, turn INTEGER, cooldown INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS owners (key TEXT PRIMARY KEY, profile TEXT);`)
    const bind = db.prepare("INSERT OR IGNORE INTO owners VALUES (?, ?)")
    if (event) {
      if (!registration || !profiles.some(p => p.registration === registration)) throw new Error("Unknown profile")
      if (event === "limited") {
        const until = input.reset && Number.isSafeInteger(input.reset) && input.reset * 1000 > now ? input.reset * 1000 : now + 15 * 60_000
        db.prepare("UPDATE selections SET cooldown = ? WHERE profile = ?").run(until, registration)
      } else if (event === "started" && key && directory) {
        bind.run(key, registration)
        db.prepare("INSERT OR REPLACE INTO owners VALUES (?, ?)").run(directory, registration)
      } else throw new Error("Invalid Claude event")
      return {}
    }
    const owner = key && db.prepare("SELECT profile FROM owners WHERE key = ?").get(key)?.profile
    const eligible = owner || resume ? profiles.filter(p => p.registration === owner) : profiles
    if ((owner || resume) && !eligible.length) return { error: "unknown_session" }
    const last = db.prepare("SELECT turn, cooldown FROM selections WHERE profile = ?")
    const candidates = eligible.map(p => {
      const state = last.get(p.registration)
      return { ...p, provider: "claude" as const, id: p.name, busy: 0,
        blockedUntil: Number(state?.cooldown ?? 0), lastUsed: Number(state?.turn ?? 0) }
    })
    const selected = router.choose(candidates, "claude", "", undefined, now)
    if (!selected) return { error: owner ? "session_limited" : "no_capacity" }
    db.prepare("INSERT OR REPLACE INTO selections (profile, turn) SELECT ?, COALESCE(MAX(turn), 0) + 1 FROM selections").run(selected.registration)
    if (key) bind.run(key, selected.registration)
    return { name: selected.name, registration: selected.registration }
  } finally {
    db.close()
  }
}
