#!/usr/bin/env node
import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { request } from "node:http"
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { promisify } from "node:util"

export const snapshot = home => join(home, "everyplace-quota.json")
export const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'"

function replaceFile(file, content, mode) {
  const tmp = file + "." + randomUUID()
  try {
    writeFileSync(tmp, content, { flag: "wx", mode })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function readRegularFile(path) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile()) throw new Error(`Not a regular file: ${path}`)
  return readFileSync(path, "utf8")
}

function hookPlugin(home, launcher) {
  const root = join(home, "rotation-plugin")
  const manifestDir = join(root, ".claude-plugin")
  const hooksDir = join(root, "hooks")
  for (const dir of [root, manifestDir, hooksDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error(`Not a directory: ${dir}`)
  }
  const settings = { hooks: {} }
  addHooks(settings, launcher)
  for (const [file, content] of [
    [join(manifestDir, "plugin.json"), JSON.stringify({ name: "everyplace-teleproxy-rotation" })],
    [join(hooksDir, "hooks.json"), JSON.stringify(settings)],
  ]) {
    if (readRegularFile(file) !== content) replaceFile(file, content, 0o600)
  }
  return root
}

function installHooks(home, args, flags) {
  const launcher = join(home, "rotation-hook.mjs")
  const source = readFileSync(import.meta.filename, "utf8")
  if (readRegularFile(launcher) !== source) replaceFile(launcher, source, 0o700)
  const path = join(home, "settings.json")
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const plugin = hookPlugin(home, launcher)
    return [...flags, "--plugin-dir", plugin, ...args.slice(flags.length)]
  }
  const settings = JSON.parse(readRegularFile(path) ?? "{}")
  if (addHooks(settings, launcher)) replaceFile(path, JSON.stringify(settings, null, 2) + "\n", 0o600)
  return args
}

function addHooks(settings, launcher) {
  settings.hooks ??= {}
  const command = quote(launcher) + " --teleproxy-hook"
  let changed = false
  for (const event of ["SessionStart", "StopFailure"]) {
    const groups = settings.hooks[event] ??= []
    if (groups.some(group => !group.matcher && group.hooks?.some(hook => hook.type === "command" && hook.command === command))) continue
    groups.push({ hooks: [{ type: "command", command }] })
    changed = true
  }
  return changed
}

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
    replaceFile(file, JSON.stringify({ session, week, checked }), 0o600)
  }
  console.log([basename(home), session && `5h ${session.left}% left`, week && `7d ${week.left}% left`].filter(Boolean).join(" · "))
}

export function claudeEnvironment(home, env, registration = undefined, headless = false) {
  const clean = { ...env }
  delete clean.EVERYPLACE_CLAUDE_REGISTRATION
  delete clean.EVERYPLACE_CLAUDE_HEADLESS
  if (registration) clean.EVERYPLACE_CLAUDE_REGISTRATION = registration
  if (registration && headless) clean.EVERYPLACE_CLAUDE_HEADLESS = "1"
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

export const hash = (type, id) => createHash("sha256").update(type + "\0" + id).digest("hex")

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

const directoryKey = (cwd, headless) => hash(headless ? "cwd:all" : "cwd:interactive", cwd)
const exec = promisify(execFile)
const minimumHandoffPatch = 302

async function supportsHandoff(env) {
  try {
    const { stdout } = await exec("claude", ["--version"], { env, timeout: 5000 })
    const version = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(stdout.trim())
    if (!version) return false
    const [major, minor, patch] = version.slice(1).map(Number)
    return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minimumHandoffPatch)))
  } catch {
    return false
  }
}

function started(dir, registration, id, cwd, headless) {
  return route(dir, { event: "started", registration, key: hash("session", id), directory: directoryKey(cwd, true),
    interactiveDirectory: headless ? undefined : directoryKey(cwd, false) })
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
    await started(dir, registration, session_id, cwd, process.env.EVERYPLACE_CLAUDE_HEADLESS === "1")
  if (hook_event_name === "StopFailure" && error === "rate_limit")
    await route(dir, { event: "limited", registration })
}

// Print mode can return a 429 without running the StopFailure hook.
async function printClaude(dir, args, env, format, live) {
  const child = spawn("claude", args, { env, stdio: [live ? "pipe" : "inherit", "pipe", "inherit"] })
  if (live) {
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE") throw error
    })
    process.stdin.pipe(child.stdin)
  }
  const forward = signal => child.kill(signal)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, forward)
  const registration = env.EVERYPLACE_CLAUDE_REGISTRATION
  let pending = "", oversized = false, textLimit = false, rejected = false
  let reported, bound, knownReset = false
  function report(reset) {
    const known = Number.isSafeInteger(reset) && reset * 1000 > Date.now()
    if (reported && (knownReset || !known)) return
    knownReset = known
    reported = Promise.resolve(reported).then(() => route(dir, { event: "limited", registration, reset }))
      .catch(() => console.error("Could not report Claude cooldown to Teleproxy"))
  }
  async function release(id) {
    await Promise.all([reported, bound])
    const next = await route(dir, { resume: true, handoff: true, probe: true, key: hash("session", id) })
    if (!next.transcript || next.registration === registration || !await supportsHandoff(env) || child.stdin.destroyed) return
    process.stdin.unpipe(child.stdin)
    child.stdin.end()
  }
  function observeLine(line) {
    if (format !== "json" && format !== "stream-json") {
      if (/^API Error: (Request rejected \(429\)|429\b)/.test(line)) textLimit = true
      return
    }
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if ((event?.type === "result" || (event?.type === "system" && event.subtype === "init")) && event.session_id)
      bound ??= started(dir, registration, event.session_id, process.cwd(), true)
        .catch(() => console.error("Could not record Claude session ownership"))
    if (event?.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected") {
      rejected = true
      report(event.rate_limit_info.resetsAt)
    }
    if (event?.type !== "result" || event.parent_tool_use_id) return
    const limited = (event.is_error && event.api_error_status === 429)
      || (rejected && event.api_error_status == null && event.terminal_reason === "blocking_limit")
    rejected = false
    if (limited) {
      report()
      if (live && event.session_id)
        release(event.session_id).catch(() => console.error("Could not prepare Claude session handoff"))
    }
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
  const continuation = flags.findIndex(a => a === "-c" || a === "--continue")
  const continuing = continuation >= 0
  const index = resume >= 0 ? resume : flags.findIndex(a => a === "--session-id" || a.startsWith("--session-id="))
  const value = i => i < 0 ? undefined : flags[i].split("=")[1] ?? flags[i + 1]
  const id = value(index)
  const option = name => value(flags.findIndex(a => a === name || a.startsWith(name + "=")))
  const format = option("--output-format")
  const handoff = !flags.includes("--no-session-persistence") && !env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
  const live = handoff && format === "stream-json" && option("--input-format") === "stream-json"
  const headless = Boolean(format || flags.includes("-p") || flags.includes("--print"))
  if (flags.some(a => a === "--from-pr" || a.startsWith("--from-pr=")) || (args[0] === "auth" && args[1] !== "status") || args[0] === "setup-token")
    throw new Error("Choose a named Claude profile for this command")
  const selection = {
    key: continuing ? directoryKey(process.cwd(), headless) : id && hash("session", id),
    resume: resume >= 0 || continuing,
    probe: ["--version", "-v", "--help", "-h", "auth"].includes(args[0]),
  }
  let result = await route(dir, selection)
  if (result.error === "session_limited" && selection.resume && handoff) {
    const next = await route(dir, { ...selection, handoff: true, probe: true })
    if (next.error) result = next
    else {
      if (next.transcript && !await supportsHandoff(claudeEnvironment(join(dir, "claude"), env)))
        throw new Error(`Cross-profile resume requires Claude Code 2.1.${minimumHandoffPatch} or newer`)
      result = await route(dir, { ...selection, handoff: Boolean(next.transcript) })
    }
  }
  const { name, error, registration, transcript } = result
  if (error === "unknown_session") throw new Error("No signed-in profile owns this session")
  if (error === "session_limited") throw new Error("This session's profile has no available quota. Resume after the reset.")
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) throw new Error("No available Claude profile")
  const home = join(dir, "claude", name)
  if (registration) args = installHooks(home, args, flags)
  if (transcript) {
    args = [...args]
    const count = continuing || flags[resume].includes("=") ? 1 : 2
    args.splice(continuing ? continuation : resume, count, "--resume", transcript)
  }
  if (registration && headless)
    return printClaude(dir, args, claudeEnvironment(home, env, registration, true), format, live)
  return runClaude(home, args, env, registration)
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  if (basename(import.meta.filename) === "auto.mjs") process.exitCode = await runPoolClaude(dirname(import.meta.dirname), process.argv.slice(2), process.env)
  else if (process.argv[2] === "--teleproxy-hook") await observe(import.meta.dirname)
  else if (process.argv[2] === "--teleproxy-status-line") statusLine(import.meta.dirname)
  else runClaude(import.meta.dirname, process.argv.slice(2), process.env)
}
