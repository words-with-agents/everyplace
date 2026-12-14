#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

export const snapshot = home => join(home, "everyplace-quota.json")

function window(left, renews, now) {
  if (Number.isFinite(left) && left >= 0 && left <= 100 && Number.isSafeInteger(renews) && renews > now)
    return { left, renews }
}

export function quota(home, now) {
  const file = snapshot(home)
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return {}
  try {
    const { session, week, checked } = JSON.parse(readFileSync(file, "utf8"))
    if (!Number.isSafeInteger(checked) || checked <= 0 || checked > now) return {}
    return { session: window(session?.left, session?.renews, now), week: window(week?.left, week?.renews, now), checked }
  } catch {
    return {}
  }
}

function statusLine(home) {
  const checked = Date.now()
  let limits
  try {
    limits = JSON.parse(readFileSync(0, "utf8"))?.rate_limits
  } catch {
    throw new Error("Invalid Claude status line input")
  }
  const read = w =>
    w && Number.isFinite(w.used_percentage) && Number.isSafeInteger(w.resets_at)
      ? window(100 - w.used_percentage, w.resets_at * 1000, checked) : undefined
  const session = read(limits?.five_hour)
  const week = read(limits?.seven_day)
  if (session || week) {
    const file = snapshot(home)
    const tmp = file + "." + randomUUID()
    writeFileSync(tmp, JSON.stringify({ session, week, checked }), { flag: "wx", mode: 0o600 })
    renameSync(tmp, file)
  }
  console.log([basename(home), session && `5h ${session.left}% left`, week && `7d ${week.left}% left`].filter(Boolean).join(" · "))
}

export function claudeEnvironment(home, env) {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (/^(ANTHROPIC_|TELEPROXY_|CLAUDE_CODE_(USE_|OAUTH_|API_KEY|AUTH_TOKEN|SESSION_ACCESS_TOKEN|SIMPLE)|(?:EVERYPLACE|LOADOUT)_(POOL|TELEPROXY)_)/.test(key))
      delete clean[key]
  }
  return { ...clean, CLAUDE_CONFIG_DIR: home }
}

/** @returns {never} */
export function runClaude(home, args, env) {
  if (!process.execve) throw new Error("Use Node.js 24 on Linux or macOS")
  return process.execve("/usr/bin/env", ["env", "claude", ...args], claudeEnvironment(home, env))
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  if (process.argv[2] === "--teleproxy-status-line") statusLine(import.meta.dirname)
  else runClaude(import.meta.dirname, process.argv.slice(2), process.env)
}
