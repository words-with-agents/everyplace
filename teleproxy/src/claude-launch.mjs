#!/usr/bin/env node
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { request } from "node:http"
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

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

export function claudeEnvironment(home, env, registration = undefined) {
  const clean = { ...env }
  delete clean.EVERYPLACE_CLAUDE_REGISTRATION
  if (registration) clean.EVERYPLACE_CLAUDE_REGISTRATION = registration
  for (const key of Object.keys(clean)) {
    if (/^(ANTHROPIC_|TELEPROXY_|CLAUDE_CODE_(USE_|OAUTH_|API_KEY|AUTH_TOKEN|SESSION_ACCESS_TOKEN|SIMPLE)|(?:EVERYPLACE|LOADOUT)_(POOL|TELEPROXY)_)/.test(key))
      delete clean[key]
  }
  return { ...clean, CLAUDE_CONFIG_DIR: home }
}

/** @returns {never} */
export function runClaude(home, args, env, registration = undefined) {
  if (!process.execve) throw new Error("Use Node.js 24 on Linux or macOS")
  return process.execve("/usr/bin/env", ["env", "claude", ...args], claudeEnvironment(home, env, registration))
}

const hash = (type, id) => createHash("sha256").update(type + "\0" + id).digest("hex")

async function route(dir, selection) {
  const response = await new Promise((resolve, reject) => {
    const req = request({ socketPath: join(dir, "control.sock"), path: "/claude", method: "POST",
      signal: AbortSignal.timeout(5000) }, resolve)
    req.once("error", () => reject(new Error("Start the native Teleproxy service for automatic Claude rotation")))
    req.end(JSON.stringify(selection))
  })
  let body = ""
  for await (const chunk of response) body += chunk
  if (response.statusCode !== 200) throw new Error("Teleproxy refused Claude rotation")
  return JSON.parse(body)
}

function started(dir, registration, id, cwd) {
  return route(dir, { event: "started", registration, key: hash("session", id), directory: hash("cwd", cwd) })
}

async function observe(home) {
  const registration = process.env.EVERYPLACE_CLAUDE_REGISTRATION
  if (!registration) return
  let event
  try {
    event = JSON.parse(readFileSync(0, "utf8"))
  } catch {
    throw new Error("Invalid Claude hook input")
  }
  const { hook_event_name, session_id, cwd, error } = event
  const dir = dirname(dirname(home))
  if (hook_event_name === "SessionStart" && session_id && cwd)
    await started(dir, registration, session_id, cwd)
  if (hook_event_name === "StopFailure" && error === "rate_limit")
    await route(dir, { event: "limited", registration })
}

// Print mode can return a 429 without running the StopFailure hook.
async function printClaude(dir, args, env, format) {
  const child = spawn("claude", args, { env, stdio: ["inherit", "pipe", "inherit"] })
  const forward = signal => child.kill(signal)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, forward)
  const registration = env.EVERYPLACE_CLAUDE_REGISTRATION
  let pending = "", oversized = false, textLimit = false
  let reported, bound
  function report(reset) {
    reported ??= route(dir, { event: "limited", registration, reset })
      .catch(() => console.error("Could not report Claude cooldown to Teleproxy"))
  }
  function observeLine(line) {
    if (format !== "json" && format !== "stream-json") {
      if (/^API Error: (Request rejected \(429\)|429\b)/.test(line)) textLimit = true
      return
    }
    if (!line.includes("api_error_status") && !line.includes("rate_limit_event") && (bound || !line.includes("session_id"))) return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if ((event?.type === "result" || (event?.type === "system" && event.subtype === "init")) && event.session_id)
      bound ??= started(dir, registration, event.session_id, process.cwd())
        .catch(() => console.error("Could not record Claude session ownership"))
    if ((event?.type === "result" && event.is_error && event.api_error_status === 429)
      || (event?.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected"))
      report(event.rate_limit_info?.resetsAt)
  }
  child.stdout.on("data", chunk => {
    const lines = chunk.toString().split("\n")
    for (let i = 0; i < lines.length; i++) {
      if (pending.length + lines[i].length > 65536) oversized = true
      if (!oversized) pending += lines[i]
      if (i === lines.length - 1) break
      if (!oversized) observeLine(pending)
      pending = ""
      oversized = false
    }
  })
  child.stdout.pipe(process.stdout, { end: false })
  const [code, signal] = await once(child, "close").finally(() => {
    for (const signal of signals) process.off(signal, forward)
  })
  if (!oversized) observeLine(pending)
  if (code && textLimit) report()
  await Promise.all([reported, bound])
  if (signal) process.kill(process.pid, signal)
  return code ?? 1
}

export async function runPoolClaude(dir, args, env) {
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
  const resume = flags.findIndex(a => a === "-r" || a === "--resume" || a.startsWith("--resume="))
  const continuing = flags.includes("-c") || flags.includes("--continue")
  const index = resume >= 0 ? resume : flags.findIndex(a => a === "--session-id" || a.startsWith("--session-id="))
  const value = i => i < 0 ? undefined : flags[i].split("=")[1] ?? flags[i + 1]
  const id = value(index)
  const format = value(flags.findIndex(a => a === "--output-format" || a.startsWith("--output-format=")))
  if (flags.some(a => a === "--from-pr" || a.startsWith("--from-pr=")) || (args[0] === "auth" && args[1] !== "status") || args[0] === "setup-token")
    throw new Error("Choose a named Claude profile for this command")
  const { name, error, registration } = await route(dir, {
    key: continuing ? hash("cwd", process.cwd()) : id && hash("session", id),
    resume: resume >= 0 || continuing,
    probe: ["--version", "-v", "--help", "-h", "auth"].includes(args[0]),
  })
  if (error === "unknown_session") throw new Error("No signed-in profile owns this session")
  if (error === "session_limited") throw new Error("This session's profile has no available quota. Resume after the reset.")
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) throw new Error("No available Claude profile")
  const home = join(dir, "claude", name)
  if (registration && (format || flags.includes("-p") || flags.includes("--print")))
    return printClaude(dir, args, claudeEnvironment(home, env, registration), format)
  return runClaude(home, args, env, registration)
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  if (basename(import.meta.filename) === "auto.mjs") process.exitCode = await runPoolClaude(dirname(import.meta.dirname), process.argv.slice(2), process.env)
  else if (process.argv[2] === "--teleproxy-hook") await observe(import.meta.dirname)
  else if (process.argv[2] === "--teleproxy-status-line") statusLine(import.meta.dirname)
  else runClaude(import.meta.dirname, process.argv.slice(2), process.env)
}
