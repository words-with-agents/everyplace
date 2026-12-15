import { chmodSync, lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { hash } from "./claude-launch.mjs"
import { claudeProfiles } from "./claude.ts"
import type { Router } from "./routing.ts"

export interface ClaudeSelection {
  key?: string
  model?: string
  directory?: string
  interactiveDirectory?: string
  resume?: boolean
  handoff?: boolean
  probe?: boolean
  registration?: string
  reset?: number
  event?: "started" | "limited"
}

function transcriptPath(home: string, key: string) {
  const root = join(home, "projects")
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return
  let match
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const folder = join(root, project.name)
    for (const file of readdirSync(folder)) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/i.test(file) || hash("session", file.slice(0, -6)) !== key) continue
      const path = join(folder, file)
      const stat = lstatSync(path)
      if (match || !stat.isFile() || !stat.size || stat.nlink !== 1 || stat.uid !== process.getuid?.()) return
      match = path
    }
  }
  return match
}

export function claudeIdle(dir: string, registration: string, since: number) {
  const path = join(dir, "claude-rotation.db")
  if (!lstatSync(path, { throwIfNoEntry: false })) return true
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return !db.prepare(`SELECT 1 FROM selections WHERE profile = ? AND turn >= ?
      UNION ALL SELECT 1 FROM cooldowns WHERE profile = ? AND cooldown > ?`).get(registration, since, registration, Date.now())
  } finally {
    db.close()
  }
}

export function selectClaude(dir: string, router: Router, input: ClaudeSelection) {
  const { key, resume, probe, registration, directory, interactiveDirectory, event } = input
  for (const id of [key, registration, directory, interactiveDirectory]) {
    if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) throw new Error("Invalid routing key")
  }
  const profiles = claudeProfiles(dir)
  if (probe && !resume) return { name: profiles[0]?.name }
  const now = Date.now()
  const path = join(dir, "claude-rotation.db")
  const db = new DatabaseSync(path)
  try {
    chmodSync(path, 0o600)
    db.exec(`CREATE TABLE IF NOT EXISTS selections (profile TEXT PRIMARY KEY, turn INTEGER);
      CREATE TABLE IF NOT EXISTS cooldowns (profile TEXT PRIMARY KEY, cooldown INTEGER, known INTEGER);
      CREATE TABLE IF NOT EXISTS owners (key TEXT PRIMARY KEY, profile TEXT);
      CREATE TABLE IF NOT EXISTS continuations (directory TEXT PRIMARY KEY, session TEXT);
      CREATE TABLE IF NOT EXISTS handoffs (session TEXT PRIMARY KEY, profile TEXT);`)
    const bind = db.prepare("INSERT OR IGNORE INTO owners VALUES (?, ?)")
    if (event) {
      if (!registration || !profiles.some(p => p.registration === registration)) throw new Error("Unknown profile")
      if (event === "limited") {
        const reset = typeof input.reset === "number" ? input.reset * 1000 : 0
        const known = Number.isSafeInteger(reset) && reset > now
        db.prepare(`INSERT INTO cooldowns VALUES (?, ?, ?)
          ON CONFLICT(profile) DO UPDATE SET cooldown = excluded.cooldown, known = excluded.known
          WHERE excluded.known OR NOT cooldowns.known OR cooldowns.cooldown <= ?`)
          .run(registration, known ? reset : now + 15 * 60_000, Number(known), now)
      } else if (event === "started" && key && directory) {
        bind.run(key, registration)
        const remember = db.prepare("INSERT OR REPLACE INTO continuations VALUES (?, ?)")
        remember.run(directory, key)
        if (interactiveDirectory) remember.run(interactiveDirectory, key)
      } else throw new Error("Invalid Claude event")
      return {}
    }
    const session = key && String(db.prepare("SELECT session FROM continuations WHERE directory = ?").get(key)?.session ?? key)
    const owner = session && db.prepare("SELECT profile FROM owners WHERE key = ?").get(session)?.profile
    const source = profiles.find(p => p.registration === owner)
    const active = session && db.prepare("SELECT profile FROM handoffs WHERE session = ?").get(session)?.profile
    if ((owner || resume) && !source) return { error: "unknown_session" }
    if (active && !resume) return { error: "unknown_session" }
    if (active && !input.handoff) return { error: "session_limited" }
    const last = db.prepare("SELECT turn, cooldown FROM selections LEFT JOIN cooldowns USING (profile) WHERE profile = ?")
    const model = input.model?.toLowerCase() ?? ""
    const candidates = profiles.map(p => {
      const state = last.get(p.registration)
      return { ...p, provider: "claude" as const, id: p.name, busy: 0,
        blockedUntil: Number(state?.cooldown ?? 0), lastUsed: Number(state?.turn ?? 0) }
    })
    const choose = (list: typeof candidates) => router.choose(list, "claude", model, undefined, now)
    const preferred = choose(owner ? candidates.filter(p => p.registration === (active ?? owner)) : candidates)
    const selected = preferred ?? (resume && input.handoff ? choose(candidates) : undefined)
    if (!selected) return { error: owner ? "session_limited" : "no_capacity" }
    let transcript
    if (session && source && (!preferred || active)) {
      transcript = transcriptPath(source.home, session)
      if (!transcript) return { error: "session_limited" }
      if (!probe) db.prepare("INSERT OR REPLACE INTO handoffs VALUES (?, ?)").run(session, selected.registration)
    }
    if (probe) return { registration: selected.registration, transcript }
    db.prepare("INSERT OR REPLACE INTO selections (profile, turn) SELECT ?, MAX(?, COALESCE(MAX(turn), 0) + 1) FROM selections").run(selected.registration, now)
    if (session) bind.run(session, selected.registration)
    return { name: selected.name, registration: selected.registration, transcript }
  } finally {
    db.close()
  }
}
