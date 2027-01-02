#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs"
import { basename, delimiter, dirname, join } from "node:path"
import { StringDecoder } from "node:string_decoder"

let netModule, childProcessModule, eventsModule
const loadNet = () => (netModule ??= import("node:net"))
const loadChildProcess = () => (childProcessModule ??= import("node:child_process"))
const loadEvents = () => (eventsModule ??= import("node:events"))

export const snapshot = home => join(home, "everyplace-quota.json")
export const quote = arg => "'" + arg.replaceAll("'", "'\\''") + "'"

export function replaceFile(file, content, mode) {
  const tmp = file + "." + randomUUID()
  try {
    writeFileSync(tmp, content, { flag: "wx", mode })
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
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

function installHookScript(home) {
  const launcher = join(home, "rotation-hook.mjs")
  const source = readFileSync(import.meta.filename, "utf8")
  if (readRegularFile(launcher) !== source) replaceFile(launcher, source, 0o700)
  return launcher
}

function updateStatusLine(home, settings) {
  const line = settings.statusLine
  if (line?.type !== "command" || line.command !== quote(join(home, "launch.mjs")) + " --teleproxy-status-line") return false
  line.command = quote(join(home, "rotation-hook.mjs")) + " --teleproxy-status-line"
  return true
}

export function refreshStatusLine(home) {
  const path = join(home, "settings.json")
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
  let settings
  try {
    settings = JSON.parse(readRegularFile(path))
  } catch {
    // An unrelated Claude account with invalid settings must not block launcher upgrades.
    return
  }
  if (settings?.statusLine?.type !== "command") return
  const changed = updateStatusLine(home, settings)
  if (settings.statusLine?.command !== quote(join(home, "rotation-hook.mjs")) + " --teleproxy-status-line") return
  installHookScript(home)
  if (changed) replaceFile(path, JSON.stringify(settings, null, 2) + "\n", 0o600)
}

function installHooks(home, args, flags) {
  const launcher = installHookScript(home)
  const path = join(home, "settings.json")
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    const plugin = hookPlugin(home, launcher)
    return [...flags, "--plugin-dir", plugin, ...args.slice(flags.length)]
  }
  const settings = JSON.parse(readRegularFile(path) ?? "{}")
  const changed = updateStatusLine(home, settings)
  if (addHooks(settings, launcher) || changed) replaceFile(path, JSON.stringify(settings, null, 2) + "\n", 0o600)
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

export function activeQuotaWindow(left, renews, now) {
  if (Number.isFinite(left) && left >= 0 && left <= 100 && Number.isSafeInteger(renews) && renews > now)
    return { left, renews }
}

export function quota(home, now) {
  const file = snapshot(home)
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return {}
  try {
    const { session, week, checked, sessionChecked, weekChecked, clearedSession, clearedWeek, models, modelChecked, plan } = JSON.parse(readFileSync(file, "utf8"))
    if (!Number.isSafeInteger(checked) || checked <= 0 || checked > now) return {}
    // Older snapshots only recorded the account check time.
    const observation = (at = checked) => Number.isSafeInteger(at) && at <= checked ? at : 0
    const active = {}
    /** @type {Record<string, number>} */
    const observed = {}
    for (const [name, value] of Object.entries(models ?? {})) {
      const current = activeQuotaWindow(value?.left, value?.renews, now)
      if (!current) continue
      active[name] = current
      observed[name] = observation(modelChecked?.[name])
    }
    return { session: activeQuotaWindow(session?.left, session?.renews, now), week: activeQuotaWindow(week?.left, week?.renews, now),
      clearedSession: Number.isSafeInteger(clearedSession) && clearedSession > now ? clearedSession : undefined,
      clearedWeek: Number.isSafeInteger(clearedWeek) && clearedWeek > now ? clearedWeek : undefined,
      sessionChecked: observation(sessionChecked), weekChecked: observation(weekChecked),
      models: Object.keys(active).length ? active : undefined, modelChecked: observed, checked,
      plan: ["pro", "team", "max5", "max20"].includes(plan) ? plan : undefined }
  } catch {
    return {}
  }
}

// Every session repeats the limits of its own last reply, so an idle one can bring back quota that another has spent.
// While the recorded reading is recent, an earlier window or more quota in the same one is older news.
// The status line rounds a reset to the second and the usage poll does not, so close resets are the same window.
function outdated(reading, recorded, cleared, age) {
  if (age > 20 * 60_000) return false
  if (!recorded) return !!cleared && reading.renews < cleared + 60_000
  const later = reading.renews - recorded.renews
  return later < -60_000 || (later < 60_000 && reading.left > recorded.left)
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
      ? activeQuotaWindow(100 - w.used_percentage, w.resets_at * 1000, checked) : undefined
  let session = read(limits?.five_hour)
  let week = read(limits?.seven_day)
  if (session || week) {
    const previous = quota(home, checked)
    const keepSession = !session || outdated(session, previous.session, previous.clearedSession, checked - previous.sessionChecked)
    const keepWeek = !week || outdated(week, previous.week, previous.clearedWeek, checked - previous.weekChecked)
    if (!keepSession || !keepWeek) replaceFile(snapshot(home), JSON.stringify({
      ...previous, checked,
      clearedSession: keepSession ? previous.clearedSession : undefined,
      session: keepSession ? previous.session : session, sessionChecked: keepSession ? previous.sessionChecked : checked,
      clearedWeek: keepWeek ? previous.clearedWeek : undefined,
      week: keepWeek ? previous.week : week, weekChecked: keepWeek ? previous.weekChecked : checked,
    }), 0o600)
    if (session && keepSession) session = previous.session
    if (week && keepWeek) week = previous.week
  }
  console.log([basename(home), session && `5h ${session.left}% left`, week && `7d ${week.left}% left`].filter(Boolean).join(" · "))
}

export function claudeEnvironment(home, env, registration = undefined, headless = false) {
  const clean = { ...env }
  delete clean.EVERYPLACE_CLAUDE_REGISTRATION
  delete clean.EVERYPLACE_CLAUDE_HEADLESS
  delete clean.EVERYPLACE_CLAUDE_STREAM
  delete clean.EVERYPLACE_CLAUDE_TERMINAL
  if (registration) clean.EVERYPLACE_CLAUDE_REGISTRATION = registration
  if (registration && headless) clean.EVERYPLACE_CLAUDE_HEADLESS = "1"
  for (const key of Object.keys(clean)) {
    if (/^(ANTHROPIC_|TELEPROXY_|CLAUDE_CODE_(USE_|OAUTH_|API_KEY|AUTH_TOKEN|SESSION_ACCESS_TOKEN|SIMPLE)|EVERYPLACE_(POOL|TELEPROXY)_)/.test(key))
      delete clean[key]
  }
  return { ...clean, CLAUDE_CONFIG_DIR: home }
}

class LauncherError extends Error {}

/** @returns {never} */
export function runClaude(home, args, env, registration = undefined) {
  if (!process.execve) throw new LauncherError("Use Node.js 24 on Linux or macOS")
  return process.execve("/usr/bin/env", ["env", "claude", ...args], claudeEnvironment(home, env, registration))
}

/** The account this computer is fixed to for one provider in `selection.json`, or nothing for Auto. */
export function pinnedAccount(dir, provider) {
  const file = join(dir, "selection.json")
  let alias
  try {
    alias = JSON.parse(readFileSync(file, "utf8"))?.[provider]
  } catch (error) {
    if (error.code && error.code !== "ENOENT")
      console.error(`Could not read ${file}, so Claude ignores any account chosen there and uses automatic account rotation. Check the file's permissions.`)
    return
  }
  return typeof alias === "string" && alias !== "auto" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias) ? alias : undefined
}

export const hash = (type, id) => createHash("sha256").update(type + "\0" + id).digest("hex")

const SESSION_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const safeSessionId = id => typeof id === "string" && SESSION_UUID.test(id) ? id : undefined

const CRLF = Buffer.from("\r\n")
const HEADER_END = Buffer.from("\r\n\r\n")

function decodeChunked(buf) {
  const parts = []
  let offset = 0
  while (offset < buf.length) {
    const lineEnd = buf.indexOf(CRLF, offset)
    if (lineEnd < 0) return undefined
    const sizeText = buf.subarray(offset, lineEnd).toString("ascii").split(";", 1)[0].trim()
    if (!/^[0-9a-f]+$/i.test(sizeText)) return undefined
    const size = Number.parseInt(sizeText, 16)
    offset = lineEnd + 2
    if (size === 0) {
      if (buf.subarray(offset, offset + 2).equals(CRLF)) return Buffer.concat(parts)
      const end = buf.indexOf(HEADER_END, offset)
      return end >= 0 ? Buffer.concat(parts) : undefined
    }
    if (offset + size + 2 > buf.length || buf[offset + size] !== 0x0d || buf[offset + size + 1] !== 0x0a) return undefined
    parts.push(buf.subarray(offset, offset + size))
    offset += size + 2
  }
  return undefined
}

function endsWithHeaderEnd(chunks, total) {
  if (total < 4) return false
  let need = 4
  for (let i = chunks.length - 1; i >= 0 && need > 0; i--) {
    const buf = chunks[i]
    for (let j = buf.length - 1; j >= 0 && need > 0; j--) {
      if (buf[j] !== HEADER_END[--need]) return false
    }
  }
  return need === 0
}

async function postUnixJson(socketPath, path, selection, signal) {
  const { connect } = await loadNet()
  const payload = Buffer.from(JSON.stringify(selection))
  const head = Buffer.from(
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${payload.byteLength}\r\nConnection: close\r\n\r\n`,
  )
  const requestBytes = Buffer.concat([head, payload])
  return await new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("aborted"))
    let settled = false
    const chunks = []
    let total = 0
    let headerEnd = -1
    let statusCode
    let contentLength
    let chunked = false
    const socket = connect(socketPath)
    const done = (error, result) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    const onAbort = () => done(signal.reason ?? new Error("aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    const parseHeaders = buf => {
      headerEnd = buf.indexOf(HEADER_END)
      if (headerEnd < 0) return false
      const lines = buf.subarray(0, headerEnd).toString("latin1").split("\r\n")
      const status = /^HTTP\/1\.[01] (\d{3})\b/.exec(lines[0] ?? "")
      if (!status) {
        done(Object.assign(new Error("Invalid HTTP response"), { code: "HPE_INVALID_CONSTANT" }))
        return false
      }
      statusCode = Number(status[1])
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(":")
        if (colon < 0) continue
        const name = lines[i].slice(0, colon).trim().toLowerCase()
        const value = lines[i].slice(colon + 1).trim()
        if (name === "transfer-encoding" && /\bchunked\b/i.test(value)) chunked = true
        else if (name === "content-length" && /^\d+$/.test(value)) contentLength = Number(value)
      }
      return true
    }
    socket.once("connect", () => {
      if (!settled) socket.write(requestBytes)
    })
    socket.on("data", chunk => {
      if (settled) return
      chunks.push(chunk)
      total += chunk.length
      if (headerEnd < 0 && !parseHeaders(chunks.length === 1 ? chunk : Buffer.concat(chunks))) return
      if (!chunked && contentLength !== undefined && total >= headerEnd + 4 + contentLength) {
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
        done(undefined, { statusCode, body: full.subarray(headerEnd + 4, headerEnd + 4 + contentLength).toString("utf8") })
      } else if (chunked && endsWithHeaderEnd(chunks, total)) {
        const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
        const decoded = decodeChunked(full.subarray(headerEnd + 4))
        if (decoded) done(undefined, { statusCode, body: decoded.toString("utf8") })
      }
    })
    socket.once("end", () => {
      if (settled) return
      const full = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
      if (headerEnd < 0 && !parseHeaders(full)) return done(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))
      const rawBody = full.subarray(headerEnd + 4)
      if (chunked) {
        const decoded = decodeChunked(rawBody)
        if (!decoded) return done(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))
        return done(undefined, { statusCode, body: decoded.toString("utf8") })
      }
      if (contentLength !== undefined && rawBody.length < contentLength) {
        return done(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }))
      }
      done(undefined, { statusCode, body: rawBody.toString("utf8") })
    })
    socket.once("error", error => done(error))
    socket.once("close", () => done(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })))
  })
}

// A selection may look up the session's transcript on a busy disk, and a turn that loses it fails. Events are hooks and stay short.
export async function route(dir, selection, timeoutMs = selection.event ? 5000 : 20_000) {
  // Hooks and the status line start this file many times a turn, and most of those starts never reach the service.
  const signal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await postUnixJson(join(dir, "control.sock"), "/claude", selection, signal)
  } catch (error) {
    if (signal.aborted) {
      const action = selection.event ? "record a Claude event" : "select a Claude account"
      throw new LauncherError(`Timed out after ${timeoutMs / 1000}s waiting for Teleproxy to ${action}`)
    }
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
      throw new LauncherError(`Teleproxy control socket unavailable (${error.code}). Start the native Teleproxy service for automatic Claude rotation`)
    throw new LauncherError(`Teleproxy control socket failed (${error.code})`)
  }
  if (response.statusCode !== 200) throw new LauncherError(`Teleproxy refused Claude rotation (HTTP ${response.statusCode}). Check that the launcher and the native Teleproxy service run the same version, and that this Claude account is still registered`)
  const result = parseFrame(response.body)
  if (!result) throw new LauncherError("Invalid Teleproxy response for Claude rotation")
  return result
}

const directoryKey = (cwd, headless) => hash(headless ? "cwd:all" : "cwd:interactive", cwd)
const minimumHandoffPatch = 302
// Bounded per-computer cache (<pool>/.claude-version-cache.json), overwritten atomically on miss, max 8 binary paths.
const MAX_VERSION_CACHE_ENTRIES = 8

// A version manager can switch the target behind an unchanged shim.
const VERSION_CACHE_TTL_MS = 5 * 60_000
const handoffSupport = new Map()

function freshVersion(entry, now) {
  return Number.isFinite(entry?.checkedAt) && entry.checkedAt <= now && now - entry.checkedAt < VERSION_CACHE_TTL_MS
}

function resolveClaudeBinary(env) {
  const pathValue = env?.PATH
  if (typeof pathValue !== "string" || !pathValue) return undefined
  for (const segment of pathValue.split(delimiter)) {
    const candidate = join(segment || ".", "claude")
    try {
      const stat = statSync(candidate, { bigint: true, throwIfNoEntry: false })
      if (!stat?.isFile()) continue
      accessSync(candidate, constants.X_OK)
      const realPath = realpathSync(candidate)
      const override = env.CLAUDE_VERSION === undefined ? "" : hash("version", env.CLAUDE_VERSION)
      return { realPath, stat: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${override}` }
    } catch {
      continue
    }
  }
  return undefined
}

function readVersionCache(cachePath) {
  try {
    const raw = readRegularFile(cachePath)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeVersionCache(cachePath, realPath, stat, supported, checkedAt) {
  try {
    const existing = readVersionCache(cachePath)
    const next = {}
    for (const [key, value] of Object.entries(existing)) {
      if (key === realPath || !freshVersion(value, checkedAt)) continue
      if (value && typeof value === "object" && typeof value.stat === "string" && typeof value.supported === "boolean") {
        next[key] = { stat: value.stat, supported: value.supported, checkedAt: value.checkedAt }
      }
    }
    next[realPath] = { stat, supported, checkedAt }
    const keys = Object.keys(next)
    while (keys.length > MAX_VERSION_CACHE_ENTRIES) delete next[keys.shift()]
    replaceFile(cachePath, JSON.stringify(next), 0o600)
  } catch {
    // A read-only pool directory or concurrent rename must never block a handoff check.
  }
}

function parseHandoffVersion(stdout) {
  const version = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(stdout.trim())
  if (!version) return false
  const [major, minor, patch] = version.slice(1).map(Number)
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minimumHandoffPatch)))
}

/**
 * @param {Record<string, string | undefined> | undefined} env
 * @param {string} [dir]
 */
export function supportsHandoff(env, dir = undefined) {
  const resolved = resolveClaudeBinary(env)
  const cachePath = dir ? join(dir, ".claude-version-cache.json") : undefined
  const memKey = resolved ? `${resolved.realPath}\0${resolved.stat}` : `path:${env?.PATH ?? ""}`
  const checkedAt = Date.now()
  const cached = handoffSupport.get(memKey)
  if (freshVersion(cached, checkedAt)) return cached.pending
  if (handoffSupport.size >= MAX_VERSION_CACHE_ENTRIES * 2) handoffSupport.clear()
  if (resolved && cachePath) {
    const entry = readVersionCache(cachePath)[resolved.realPath]
    if (freshVersion(entry, checkedAt) && entry.stat === resolved.stat && typeof entry.supported === "boolean") {
      const pending = Promise.resolve(entry.supported)
      handoffSupport.set(memKey, { pending, checkedAt: entry.checkedAt })
      return pending
    }
  }
  const pending = loadChildProcess().then(({ execFile }) => new Promise(resolve => {
    execFile("claude", ["--version"], { env, timeout: 5000 }, (error, stdout) => {
      if (error) {
        handoffSupport.delete(memKey)
        return resolve(false)
      }
      const supported = parseHandoffVersion(String(stdout))
      if (resolved && cachePath) writeVersionCache(cachePath, resolved.realPath, resolved.stat, supported, checkedAt)
      resolve(supported)
    })
  }), () => {
    handoffSupport.delete(memKey)
    return false
  })
  handoffSupport.set(memKey, { pending, checkedAt })
  return pending
}

function started(dir, registration, id, cwd, headless) {
  return route(dir, { event: "started", registration, key: hash("session", id), directory: directoryKey(cwd, true),
    interactiveDirectory: headless ? undefined : directoryKey(cwd, false) })
}

// Claude also returns permission errors for unrelated requests. Match its subscription diagnostic only.
const subscriptionPrefix = "Claude Code can't use your Claude subscription"
const subscriptionUnavailable = text => typeof text === "string" && text.startsWith(subscriptionPrefix)
const blockedStop = event => event.hook_event_name === "StopFailure"
  && (event.error === "rate_limit" || subscriptionUnavailable(event.last_assistant_message))

async function observe(home) {
  const registration = process.env.EVERYPLACE_CLAUDE_REGISTRATION
  if (!registration) return
  let event
  try {
    event = JSON.parse(readFileSync(0, "utf8"))
  } catch {
    throw new Error("Invalid Claude hook input")
  }
  const { hook_event_name, session_id, cwd } = event
  const dir = dirname(dirname(home))
  if (hook_event_name === "SessionStart" && session_id && cwd)
    await started(dir, registration, session_id, cwd, process.env.EVERYPLACE_CLAUDE_HEADLESS === "1")
  if (blockedStop(event) && process.env.EVERYPLACE_CLAUDE_STREAM !== "1")
    await route(dir, { event: "limited", registration })
  terminalEvent(home, event)
}

export function terminalEvent(home, event) {
  const marker = process.env.EVERYPLACE_CLAUDE_TERMINAL
  if (!marker || !/^[a-f0-9-]{36}$/.test(marker) || event.agent_id) return
  const path = join(home, ".rotation-" + marker)
  const prompt = event.prompt_id && hash("prompt", event.prompt_id)
  if (event.hook_event_name === "UserPromptSubmit") replaceFile(path, prompt || "", 0o600)
  if (event.hook_event_name === "PreToolUse") {
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (!file || (file.isFile() && file.size === 0)) return
    replaceFile(path, "", 0o600)
  }
  if (blockedStop(event) && prompt && event.session_id
    && readRegularFile(path) === prompt)
    replaceFile(path, "limited:" + hash("session", event.session_id), 0o600)
}

const handoffSelection = (key, model, client, sessionId = undefined) => ({
  resume: true, handoff: true, key, ...(safeSessionId(sessionId) ? { sessionId } : {}), model, client,
})

async function canResume(dir, key, env, model, client, sessionId = undefined) {
  const [next, supported] = await Promise.all([
    route(dir, { ...handoffSelection(key, model, client, sessionId), probe: true }),
    supportsHandoff(env, dir),
  ])
  return Boolean(next.transcript && supported && (next.fallbackModel || next.registration !== env.EVERYPLACE_CLAUDE_REGISTRATION))
}

async function terminalClaude(dir, args, env, model, fallback) {
  const [{ spawn }, { once }] = await Promise.all([loadChildProcess(), loadEvents()])
  const home = env.CLAUDE_CONFIG_DIR
  const marker = randomUUID()
  const path = join(home, ".rotation-" + marker)
  const command = quote(join(home, "rotation-hook.mjs")) + " --teleproxy-hook"
  const hook = run => [{ hooks: [{ type: "command", command: run }] }]
  // Claude Code runs hooks through sh. Only the first tool call of a turn finds something to clear, so sh
  // makes the same test as terminalEvent and starts node only then.
  const file = quote(path)
  const pending = `[ ! -e ${file} ] || [ -f ${file} ] && [ ! -L ${file} ] && [ ! -s ${file} ] || exec ${command}`
  const settings = { hooks: { UserPromptSubmit: hook(command), PreToolUse: hook(pending) } }
  if (fallback) settings.env = { CLAUDE_CODE_SUBAGENT_MODEL: fallback }
  const child = spawn("claude", [...args, "--settings", JSON.stringify(settings)],
    { env: { ...env, EVERYPLACE_CLAUDE_TERMINAL: marker }, stdio: "inherit" })
  let retry, checking = false, cancelled = false
  const watcher = watch(home, async (_, file) => {
    if (file !== basename(path) || checking || cancelled || retry) return
    checking = true
    try {
      const current = readRegularFile(path)
      if (!current?.startsWith("limited:")) return
      const key = current.slice(8)
      if (await canResume(dir, key, env, model, "cli") && !cancelled && readRegularFile(path) === current && child.kill()) retry = key
    } catch {
      console.error("Could not prepare Claude session handoff")
    } finally {
      checking = false
    }
  })
  // The foreground terminal delivers Ctrl-C directly to Claude as well.
  const interrupt = () => {
    if (checking || retry) cancelled = true
    rmSync(path, { force: true })
  }
  const stop = signal => {
    cancelled = true
    child.kill(signal)
  }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", stop)
  process.on("SIGHUP", stop)
  try {
    const [code] = await once(child, "close")
    return !cancelled && retry ? handoffSelection(retry, model, "cli") : (code ?? 1)
  } finally {
    watcher.close()
    rmSync(path, { force: true })
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", stop)
    process.off("SIGHUP", stop)
  }
}

function parseFrame(line) {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

const LF = Buffer.from("\n")
const STREAM_EVENT_PREFIX = Buffer.from('{"type":"stream_event",')
const TOOL_PROGRESS_PREFIX = Buffer.from('{"type":"tool_progress",')
const ASSISTANT_PREFIX = Buffer.from('{"type":"assistant",')
const USER_PREFIX = Buffer.from('{"type":"user",')
const CONTROL_RESPONSE_PREFIX = Buffer.from('{"type":"control_response",')
const API_ERROR_PREFIX = Buffer.from("API Error: ")
const SUBSCRIPTION_PREFIX = Buffer.from(subscriptionPrefix)
const RATE_LIMIT_BYTES = Buffer.from("rate_limit")
const PARENT_TOOL_USE_ID_BYTES = Buffer.from("parent_tool_use_id")
const KEY_ERROR = Buffer.from("error")
const KEY_MESSAGE = Buffer.from("message")
const KEY_MODEL = Buffer.from("model")
const KEY_ROLE = Buffer.from("role")
const VAL_USER = Buffer.from("user")
const COMMA_ROLE_BYTES = Buffer.from(',"role":')
const COMMA_ROLE_USER_BYTES = Buffer.from(',"role":"user"')
const MAX_OBSERVE_LINE = 65536

function hasPrefix(buf, start, end, prefix) {
  const len = prefix.length
  if (end - start < len) return false
  for (let i = 0; i < len; i++) {
    if (buf[start + i] !== prefix[i]) return false
  }
  return true
}

// Search only the line. A chunk can hold thousands of them, and most do not contain the needle.
export function indexOfInRange(buf, start, end, needle) {
  if (end <= start) return -1
  const idx = buf.subarray(start, end).indexOf(needle)
  return idx < 0 ? -1 : start + idx
}

function equalsAscii(buf, start, end, bytes) {
  if (end - start !== bytes.length) return false
  for (let i = 0; i < bytes.length; i++) {
    if (buf[start + i] !== bytes[i]) return false
  }
  return true
}

function scanPlainJsonString(buf, pos, limit) {
  if (pos >= limit || buf[pos] !== 0x22) return -1
  let i = pos + 1
  while (i < limit) {
    const b = buf[i]
    if (b === 0x22) return i + 1
    if (b === 0x5c || b < 0x20) return -1
    i++
  }
  return -1
}

function skipPlainScalar(buf, pos, limit) {
  if (pos >= limit) return -1
  const b = buf[pos]
  if (b === 0x22) return scanPlainJsonString(buf, pos, limit)
  if (b === 0x6e) {
    return pos + 4 <= limit && buf[pos + 1] === 0x75 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x6c ? pos + 4 : -1
  }
  if (b === 0x74) {
    return pos + 4 <= limit && buf[pos + 1] === 0x72 && buf[pos + 2] === 0x75 && buf[pos + 3] === 0x65 ? pos + 4 : -1
  }
  if (b === 0x66) {
    return pos + 5 <= limit && buf[pos + 1] === 0x61 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x73 && buf[pos + 4] === 0x65 ? pos + 5 : -1
  }
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) {
    let i = pos + 1
    while (i < limit) {
      const c = buf[i]
      if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d) i++
      else break
    }
    return i
  }
  return -1
}

function hasNoActiveParentToolUseId(buf, start, end) {
  let pos = start
  while (pos < end) {
    const idx = indexOfInRange(buf, pos, end, PARENT_TOOL_USE_ID_BYTES)
    if (idx < 0) return true
    if (idx === start || buf[idx - 1] !== 0x22) return false
    const afterKey = idx + PARENT_TOOL_USE_ID_BYTES.length
    if (afterKey + 6 >= end) return false
    if (buf[afterKey] !== 0x22 || buf[afterKey + 1] !== 0x3a
      || buf[afterKey + 2] !== 0x6e || buf[afterKey + 3] !== 0x75
      || buf[afterKey + 4] !== 0x6c || buf[afterKey + 5] !== 0x6c) return false
    const sep = buf[afterKey + 6]
    if (sep !== 0x2c && sep !== 0x7d) return false
    pos = afterKey + 7
  }
  return true
}

export function fastAssistantModel(buf, start, end) {
  if (end - start < ASSISTANT_PREFIX.length + 2 || buf[end - 1] !== 0x7d) return undefined
  if (!hasPrefix(buf, start, end, ASSISTANT_PREFIX)) return undefined
  if (indexOfInRange(buf, start, end, RATE_LIMIT_BYTES) >= 0) return undefined
  if (!hasNoActiveParentToolUseId(buf, start, end)) return undefined
  const limit = Math.min(end, start + 1024)
  let i = start + ASSISTANT_PREFIX.length
  while (i < limit) {
    const keyEnd = scanPlainJsonString(buf, i, limit)
    if (keyEnd < 0 || keyEnd >= limit || buf[keyEnd] !== 0x3a) return undefined
    const kStart = i + 1
    const kEnd = keyEnd - 1
    const valStart = keyEnd + 1
    if (equalsAscii(buf, kStart, kEnd, KEY_ERROR)) return undefined
    if (equalsAscii(buf, kStart, kEnd, KEY_MESSAGE)) {
      if (valStart >= limit || buf[valStart] !== 0x7b) return undefined
      let m = valStart + 1
      while (m < limit) {
        const mKeyEnd = scanPlainJsonString(buf, m, limit)
        if (mKeyEnd < 0 || mKeyEnd >= limit || buf[mKeyEnd] !== 0x3a) return undefined
        const mkStart = m + 1
        const mkEnd = mKeyEnd - 1
        const mValStart = mKeyEnd + 1
        if (equalsAscii(buf, mkStart, mkEnd, KEY_MODEL)) {
          const mValEnd = scanPlainJsonString(buf, mValStart, limit)
          if (mValEnd < 0 || mValEnd >= end) return undefined
          const sep = buf[mValEnd]
          if (sep !== 0x2c && sep !== 0x7d) return undefined
          return buf.toString("utf8", mValStart + 1, mValEnd - 1)
        }
        const mValEnd = skipPlainScalar(buf, mValStart, limit)
        if (mValEnd < 0 || mValEnd >= limit) return undefined
        if (buf[mValEnd] === 0x2c) { m = mValEnd + 1; continue }
        return undefined
      }
      return undefined
    }
    const valEnd = skipPlainScalar(buf, valStart, limit)
    if (valEnd < 0 || valEnd >= limit) return undefined
    if (buf[valEnd] === 0x2c) { i = valEnd + 1; continue }
    return undefined
  }
  return undefined
}

function scanRemainingFlatObject(buf, pos, end) {
  let i = pos
  while (i < end) {
    if (buf[i] === 0x7d) return i + 1
    const keyEnd = scanPlainJsonString(buf, i, end)
    if (keyEnd < 0 || keyEnd >= end || buf[keyEnd] !== 0x3a) return -1
    const kStart = i + 1
    const kEnd = keyEnd - 1
    if (equalsAscii(buf, kStart, kEnd, KEY_ROLE)) return -1
    const valEnd = skipPlainScalar(buf, keyEnd + 1, end)
    if (valEnd < 0 || valEnd >= end) return -1
    if (buf[valEnd] === 0x2c) { i = valEnd + 1; continue }
    if (buf[valEnd] === 0x7d) return valEnd + 1
    return -1
  }
  return -1
}

export function fastStdinUser(buf, start, end) {
  if (end - start < USER_PREFIX.length + 2 || buf[end - 1] !== 0x7d) return false
  if (!hasPrefix(buf, start, end, USER_PREFIX)) return false
  if (!hasNoActiveParentToolUseId(buf, start, end)) return false
  const limit = Math.min(end, start + 1024)
  let i = start + USER_PREFIX.length
  while (i < limit) {
    const keyEnd = scanPlainJsonString(buf, i, limit)
    if (keyEnd < 0 || keyEnd >= limit || buf[keyEnd] !== 0x3a) return false
    const kStart = i + 1
    const kEnd = keyEnd - 1
    const valStart = keyEnd + 1
    if (equalsAscii(buf, kStart, kEnd, KEY_MESSAGE)) {
      if (valStart >= limit || buf[valStart] !== 0x7b) return false
      let m = valStart + 1
      while (m < limit) {
        const mKeyEnd = scanPlainJsonString(buf, m, limit)
        if (mKeyEnd < 0 || mKeyEnd >= limit || buf[mKeyEnd] !== 0x3a) return false
        const mkStart = m + 1
        const mkEnd = mKeyEnd - 1
        const mValStart = mKeyEnd + 1
        if (equalsAscii(buf, mkStart, mkEnd, KEY_ROLE)) {
          const mValEnd = scanPlainJsonString(buf, mValStart, limit)
          if (mValEnd < 0 || mValEnd >= end) return false
          const sep = buf[mValEnd]
          if (sep !== 0x2c && sep !== 0x7d) return false
          if (!equalsAscii(buf, mValStart + 1, mValEnd - 1, VAL_USER)) return false
          const tailStart = Math.max(mValEnd, end - 512)
          if (indexOfInRange(buf, tailStart, end, COMMA_ROLE_BYTES) >= 0) return false
          return true
        }
        const mValEnd = skipPlainScalar(buf, mValStart, limit)
        if (mValEnd < 0 || mValEnd >= limit) {
          const tailStart = Math.max(mValStart, end - 512)
          const rolePos = indexOfInRange(buf, tailStart, end, COMMA_ROLE_USER_BYTES)
          if (rolePos < 0) return false
          let afterRole = rolePos + COMMA_ROLE_USER_BYTES.length
          if (afterRole >= end) return false
          if (buf[afterRole] === 0x2c) afterRole = scanRemainingFlatObject(buf, afterRole + 1, end)
          else if (buf[afterRole] === 0x7d) afterRole++
          else return false
          if (afterRole < 0 || afterRole >= end) return false
          if (buf[afterRole] === 0x7d) return afterRole + 1 === end
          if (buf[afterRole] === 0x2c) return scanRemainingFlatObject(buf, afterRole + 1, end) === end
          return false
        }
        if (buf[mValEnd] === 0x2c) { m = mValEnd + 1; continue }
        return false
      }
      return false
    }
    const valEnd = skipPlainScalar(buf, valStart, limit)
    if (valEnd < 0 || valEnd >= limit) return false
    if (buf[valEnd] === 0x2c) { i = valEnd + 1; continue }
    return false
  }
  return false
}

const isStreamProgressBuf = (buf, start, end) =>
  hasPrefix(buf, start, end, STREAM_EVENT_PREFIX) || hasPrefix(buf, start, end, TOOL_PROGRESS_PREFIX)

function waitDrain() {
  if (process.stdout.destroyed || process.stdout.writableEnded) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      process.stdout.off("drain", onDrain)
      process.stdout.off("close", onClose)
      process.stdout.off("error", onError)
    }
    const onDrain = () => { cleanup(); resolve() }
    const onClose = () => { cleanup(); resolve() }
    const onError = err => { cleanup(); reject(err) }
    process.stdout.once("drain", onDrain)
    process.stdout.once("close", onClose)
    process.stdout.once("error", onError)
  })
}

async function sdkSession() {
  const setup = new Map()
  const pending = new Map()
  const promptHooks = new Set()
  const mcpErrors = response => Object.keys(response?.response?.errors ?? {})
  const isRestoreTraffic = event => {
    if (["system", "control_response", "auth_status", "command_lifecycle"].includes(event?.type)) return true
    if (event?.type !== "control_request") return false
    const request = event.request
    return (request?.subtype === "mcp_message" && request.message?.method !== "tools/call")
      || (request?.subtype === "hook_callback" && request.input?.hook_event_name === "SessionStart")
  }
  let restorable = true, busy = false, unanswered = false, cancelled = false
  let taskPending = false
  let quotaFailure = ""
  const stdinChunks = []
  function handleStdinLine(buf, start, end) {
    if (end > start && buf[end - 1] === 0x0d) end--
    if (busy && hasPrefix(buf, start, end, USER_PREFIX)) {
      unanswered = false
      return
    }
    if (!busy && fastStdinUser(buf, start, end)) {
      unanswered = true
      busy = true
      return
    }
    if (!promptHooks.size && !unanswered && hasPrefix(buf, start, end, CONTROL_RESPONSE_PREFIX)) return
    const frame = parseFrame(buf.toString("utf8", start, end))
    if (frame?.type === "user") {
      unanswered = !busy && !frame.parent_tool_use_id && frame.message?.role === "user"
      busy = true
    } else if (frame?.type === "control_request") {
      const kind = frame.request?.subtype
      if (kind === "initialize" || kind === "mcp_set_servers") pending.set(frame.request_id, frame)
      else if (kind === "interrupt") {
        taskPending = false
        unanswered = false
      } else if (!kind?.startsWith("get_") && kind !== "mcp_status") restorable = false
    } else if (frame?.type === "control_response") {
      const response = frame.response
      if (promptHooks.delete(response?.request_id)) {
        const output = response.response
        if (response.subtype !== "success" || !output || typeof output !== "object"
          || Array.isArray(output) || Object.keys(output).length) unanswered = false
      }
    } else unanswered = false
  }
  function onStdinData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let offset = 0
    const len = buf.length
    while (offset < len) {
      const nl = buf.indexOf(0x0a, offset)
      if (nl < 0) {
        stdinChunks.push(offset === 0 ? buf : buf.subarray(offset))
        return
      }
      if (stdinChunks.length === 0) {
        handleStdinLine(buf, offset, nl)
      } else {
        if (nl > offset) stdinChunks.push(buf.subarray(offset, nl))
        const full = stdinChunks.length === 1 ? stdinChunks[0] : Buffer.concat(stdinChunks)
        stdinChunks.length = 0
        handleStdinLine(full, 0, full.length)
      }
      offset = nl + 1
    }
  }
  function onStdinEnd() {
    if (stdinChunks.length === 0) return
    const full = stdinChunks.length === 1 ? stdinChunks[0] : Buffer.concat(stdinChunks)
    stdinChunks.length = 0
    handleStdinLine(full, 0, full.length)
  }
  process.stdin.on("data", onStdinData)
  process.stdin.on("end", onStdinEnd)
  process.stdin.pause()
  return {
    close() {
      process.stdin.off("data", onStdinData)
      process.stdin.off("end", onStdinEnd)
      process.stdin.pause()
    },
    cancel() { cancelled = true },
    async pipe(child, observe, prepare, observeAssistantModel) {
      // Only acknowledged SDK setup is sent again. Claude recovers the user turn from its own transcript.
      const restoring = new Map()
      for (const entry of setup.values()) {
        const request_id = randomUUID()
        restoring.set(request_id, entry)
        child.stdin.write(JSON.stringify({ ...entry.frame, request_id }) + "\n")
      }
      process.stdin.pipe(child.stdin)
      async function failRestore(message) {
        child.kill()
        await new Promise(resolve => process.stdout.write(quotaFailure, resolve))
        throw Object.assign(new Error(message), { resultEmitted: true })
      }
      let held = "", next
      const carryChunks = []

      function handleSlowLine(line) {
        const event = parseFrame(line)
        if (restoring.size && !isRestoreTraffic(event))
          return failRestore("Claude resumed the SDK turn before restoring its configuration")
        const limited = observe(event)
        if (event?.type === "control_response") {
          const { request_id, subtype } = event.response
          const entry = restoring.get(request_id)
          if (entry) {
            restoring.delete(request_id)
            if (subtype !== "success") return failRestore("Claude could not restore the SDK configuration")
            if (entry.failedServers) {
              const failedServers = mcpErrors(event.response)
              if (failedServers.some(name => !entry.failedServers.has(name)))
                return failRestore("Claude could not restore the SDK MCP configuration")
              entry.failedServers = new Set(failedServers)
            }
            if (!restoring.size) quotaFailure = ""
            return null
          }
          const frame = pending.get(request_id)
          if (frame && subtype === "success") {
            const kind = frame.request.subtype
            const failedServers = kind === "mcp_set_servers" ? new Set(mcpErrors(event.response)) : undefined
            setup.set(kind, { frame, failedServers })
          } else if (frame) restorable = false
          pending.delete(request_id)
        }
        // A task can finish before the previous result. Only the next init starts its turn.
        if (event?.type === "system" && !event.parent_tool_use_id) {
          if (event.subtype === "task_notification") taskPending = true
          if (event.subtype === "init" && taskPending) {
            taskPending = false
            if (!busy) {
              busy = true
              unanswered = true
            }
          }
        }
        const blocked = (event?.type === "assistant" && event.error
          && (event.error === "rate_limit" || subscriptionUnavailable(event.message?.content?.[0]?.text)))
          || (event?.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected")
        if (blocked && !event.parent_tool_use_id && unanswered && held.length + line.length < 65536) {
          held += line + "\n"
          return null
        }
        if (unanswered && event?.type === "control_request" && !event.parent_tool_use_id && typeof event.request_id === "string"
          && event.request?.subtype === "hook_callback" && event.request.input?.hook_event_name === "UserPromptSubmit")
          promptHooks.add(event.request_id)
        else if (!event || event.parent_tool_use_id || ["assistant", "stream_event", "tool_progress", "control_request"].includes(event.type))
          unanswered = false
        if (event?.type === "result" && !event.parent_tool_use_id) {
          if (limited && event.session_id) {
            return (async () => {
              const ready = await prepare(event.session_id).catch(() => false)
              if (ready && !cancelled && !child.stdin.destroyed) {
                process.stdin.unpipe(child.stdin)
                process.stdin.pause()
                child.stdin.end()
                if (restorable && unanswered && setup.has("initialize") && !pending.size && !restoring.size
                  && !promptHooks.size && event.num_turns <= 1) {
                  next = { key: hash("session", event.session_id), sessionId: safeSessionId(event.session_id) }
                  quotaFailure = held + line + "\n"
                  unanswered = false
                  return
                }
              }
              busy = false
              unanswered = false
              promptHooks.clear()
              const out = held + line + "\n"
              held = ""
              if (!process.stdout.write(out)) await waitDrain()
            })()
          }
          busy = false
          unanswered = false
          promptHooks.clear()
        }
        const out = held + line + "\n"
        held = ""
        return process.stdout.write(out) ? null : waitDrain()
      }

      function flushCarriedLine() {
        // The CR can be in the previous chunk when the next one starts with LF.
        const last = carryChunks.at(-1)
        if (last.at(-1) === 0x0d) carryChunks[carryChunks.length - 1] = last.subarray(0, -1)
        const first = carryChunks[0]
        const output = process.stdout
        // Only these prefixes decide a pass-through without inspecting the rest of the line.
        if (carryChunks.length > 1 && !restoring.size && !held
          && typeof output.cork === "function" && typeof output.uncork === "function"
          && (isStreamProgressBuf(first, 0, first.length) || (!unanswered && hasPrefix(first, 0, first.length, USER_PREFIX)))) {
          unanswered = false
          carryChunks.push(LF)
          let ok = true
          output.cork()
          try {
            // Finish queuing this line before waiting for drain, which requires uncorking.
            for (const piece of carryChunks) if (!output.write(piece)) ok = false
          } finally {
            carryChunks.length = 0
            output.uncork()
          }
          return ok ? null : waitDrain()
        }
        const lineBuf = carryChunks.length === 1 ? first : Buffer.concat(carryChunks)
        carryChunks.length = 0
        const lineEnd = lineBuf.length
        if (!restoring.size) {
          const progress = isStreamProgressBuf(lineBuf, 0, lineEnd)
          const assistantModel = !progress && !unanswered ? fastAssistantModel(lineBuf, 0, lineEnd) : undefined
          if (progress || assistantModel !== undefined || (!unanswered && hasPrefix(lineBuf, 0, lineEnd, USER_PREFIX))) {
            if (progress) unanswered = false
            if (assistantModel !== undefined) observeAssistantModel(assistantModel)
            const out = held ? Buffer.concat([Buffer.from(held), lineBuf, LF]) : Buffer.concat([lineBuf, LF])
            held = ""
            return process.stdout.write(out) ? null : waitDrain()
          }
        }
        return handleSlowLine(lineBuf.toString("utf8"))
      }

      function processBuffer(buf, startOffset) {
        if (next) {
          carryChunks.length = 0
          return null
        }
        let offset = startOffset
        const len = buf.length
        let batchStart = -1
        let batchEnd = -1

        while (offset < len) {
          const nl = buf.indexOf(0x0a, offset)
          if (nl < 0) {
            if (batchStart >= 0) {
              const ok = process.stdout.write(buf.subarray(batchStart, batchEnd))
              batchStart = -1
              batchEnd = -1
              if (!ok) return { wait: waitDrain(), resumeOffset: offset }
            }
            carryChunks.push(offset === 0 ? buf : buf.subarray(offset))
            return null
          }

          if (carryChunks.length > 0) {
            if (nl > offset) carryChunks.push(buf.subarray(offset, nl))
            offset = nl + 1
            const wait = flushCarriedLine()
            if (wait) return { wait, resumeOffset: offset }
            if (next) return null
            continue
          }

          if (next) return null

          const hasCr = nl > offset && buf[nl - 1] === 0x0d
          const lineEnd = hasCr ? nl - 1 : nl
          if (!restoring.size) {
            const progress = isStreamProgressBuf(buf, offset, lineEnd)
            const assistantModel = !progress && !unanswered ? fastAssistantModel(buf, offset, lineEnd) : undefined
            if (progress || assistantModel !== undefined || (!unanswered && hasPrefix(buf, offset, lineEnd, USER_PREFIX))) {
              if (!hasCr && held === "") {
                if (progress) unanswered = false
                if (assistantModel !== undefined) observeAssistantModel(assistantModel)
                if (batchStart < 0) batchStart = offset
                batchEnd = nl + 1
                offset = nl + 1
                continue
              }
              if (batchStart >= 0) {
                const ok = process.stdout.write(buf.subarray(batchStart, batchEnd))
                batchStart = -1
                batchEnd = -1
                if (!ok) return { wait: waitDrain(), resumeOffset: offset }
              }
              if (progress) unanswered = false
              if (assistantModel !== undefined) observeAssistantModel(assistantModel)
              const slice = buf.subarray(offset, lineEnd)
              const out = held ? Buffer.concat([Buffer.from(held), slice, LF]) : Buffer.concat([slice, LF])
              held = ""
              offset = nl + 1
              if (!process.stdout.write(out)) return { wait: waitDrain(), resumeOffset: offset }
              continue
            }
          }

          if (batchStart >= 0) {
            const ok = process.stdout.write(buf.subarray(batchStart, batchEnd))
            batchStart = -1
            batchEnd = -1
            if (!ok) return { wait: waitDrain(), resumeOffset: offset }
          }

          const line = buf.toString("utf8", offset, lineEnd)
          offset = nl + 1
          const wait = handleSlowLine(line)
          if (wait) return { wait, resumeOffset: offset }
        }

        if (batchStart >= 0) {
          const ok = process.stdout.write(buf.subarray(batchStart, batchEnd))
          if (!ok) return { wait: waitDrain(), resumeOffset: len }
        }
        return null
      }

      return await new Promise((resolve, reject) => {
        let settled = false
        let draining = false
        let streamEnded = false
        const queue = []

        const cleanup = () => {
          child.stdout.off("data", onData)
          child.stdout.off("end", onEnd)
          child.stdout.off("close", onEnd)
          child.stdout.off("error", onError)
        }
        const fail = error => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }
        const finish = async () => {
          try {
            if (!next && carryChunks.length > 0) {
              const wait = flushCarriedLine()
              if (wait) await wait
            }
            if (restoring.size && !cancelled) await failRestore("Claude exited before restoring the SDK configuration")
            if (!next && held && !process.stdout.write(held)) await waitDrain()
            if (settled) return
            settled = true
            cleanup()
            resolve(cancelled ? undefined : next)
          } catch (error) {
            fail(error)
          }
        }
        const pump = async (firstWait, currentBuf, currentOffset) => {
          draining = true
          child.stdout.pause()
          try {
            await firstWait
            if (settled) return
            let buf = currentBuf
            let offset = currentOffset
            for (;;) {
              if (buf && offset < buf.length) {
                const paused = processBuffer(buf, offset)
                if (paused) {
                  await paused.wait
                  if (settled) return
                  offset = paused.resumeOffset
                  continue
                }
              }
              if (queue.length > 0) {
                buf = queue.shift()
                offset = 0
                continue
              }
              break
            }
            draining = false
            if (streamEnded) {
              await finish()
            } else if (!settled) {
              child.stdout.resume()
            }
          } catch (error) {
            fail(error)
          }
        }
        const onData = chunk => {
          if (settled) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if (draining) {
            queue.push(buf)
            return
          }
          try {
            const paused = processBuffer(buf, 0)
            if (paused) void pump(paused.wait, buf, paused.resumeOffset)
          } catch (error) {
            fail(error)
          }
        }
        const onEnd = () => {
          if (settled || streamEnded) return
          streamEnded = true
          if (!draining) void finish()
        }
        const onError = error => fail(error)

        child.stdout.on("data", onData)
        child.stdout.once("end", onEnd)
        child.stdout.once("close", onEnd)
        child.stdout.once("error", onError)
      })
    },
  }
}

const accountRateLimits = ["five_hour", "seven_day"]

function accountWindow(info) {
  if (accountRateLimits.includes(info.rateLimitType)) return info.rateLimitType
  return accountRateLimits.find(type => info.unifiedWindows?.[type]?.status === "rejected")
}

// Returns the model family a rejection names, "" for an account-wide limit, or undefined for a model-scoped limit that names no model.
export function rateLimitScope(info) {
  const type = typeof info?.rateLimitType === "string" ? info.rateLimitType : ""
  const scoped = /^seven_day_(opus|sonnet|haiku|fable)$/.exec(type)
  if (scoped) return scoped[1]
  // Model-scoped limits like seven_day_overage_included keep the seven_day account window allowed.
  if (!type || accountWindow(info)) return ""
  if (type === "seven_day_overage_included") return "fable"
}

const modelFamily = model => /^(?:claude-)?(opus|sonnet|haiku|fable)\b/i.exec(model ?? "")?.[1].toLowerCase()
// Claude Code names a failed subagent's model only in the task error that follows its rate_limit_event.
const subagentModel = event => /model sent to the API:\s*([a-z0-9._-]+)/i
  .exec([event.patch?.error, event.summary, event.failure?.details].join(" "))?.[1]

// Print mode can return a 429 without running the StopFailure hook.
async function printClaude(dir, args, env, format, live, model) {
  const [{ spawn }, { once }] = await Promise.all([loadChildProcess(), loadEvents()])
  // Plain JSON can exceed the observation cap without a separate rate_limit_event.
  const childEnv = format === "stream-json" ? { ...env, EVERYPLACE_CLAUDE_STREAM: "1" } : env
  const child = spawn("claude", args, { env: childEnv, stdio: [live ? "pipe" : "inherit", "pipe", "inherit"] })
  if (live) {
    child.stdin.on("error", error => {
      if (error.code !== "EPIPE") throw error
    })
  }
  const forward = signal => {
    live?.cancel()
    child.kill(signal)
  }
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, forward)
  const registration = env.EVERYPLACE_CLAUDE_REGISTRATION
  const pendingChunks = []
  let pendingBytes = 0, oversized = false, textLimit = false
  let activeModel = model
  let reported, bound, reportedKey, knownReset = false, unattributed
  function notify(reset, limitModel, rateLimitType) {
    const payload = { event: "limited", registration, reset, model: limitModel, rateLimitType }
    reported = Promise.resolve(reported).then(() => route(dir, payload))
      .catch(() => console.error("Could not report Claude cooldown to Teleproxy"))
  }
  function report(reset, limitModel = undefined, rateLimitType = undefined) {
    // A limit on another model family comes from a subagent, so the parent turn is not rejected.
    const family = modelFamily(activeModel)
    if (limitModel && family && modelFamily(limitModel) !== family) return notify(reset, limitModel)
    const known = Number.isSafeInteger(reset) && reset * 1000 > Date.now()
    const key = limitModel ?? ""
    if (reportedKey === key && (knownReset || !known)) return
    reportedKey = key
    knownReset = known
    notify(reset, limitModel, rateLimitType)
  }
  async function prepare(id) {
    await Promise.all([reported, bound])
    return canResume(dir, hash("session", id), env, activeModel, "sdk", id)
  }
  function observe(event) {
    if (event?.type === "system" && event.subtype === "init" && typeof event.model === "string" && event.model)
      activeModel ||= event.model
    if (!event?.parent_tool_use_id && event?.type === "assistant" && typeof event.message?.model === "string"
      && event.message.model && !event.message.model.startsWith("<"))
      activeModel = event.message.model
    if ((event?.type === "result" || (event?.type === "system" && event.subtype === "init")) && event.session_id)
      bound ??= started(dir, registration, event.session_id, process.cwd(), true)
        .catch(() => console.error("Could not record Claude session ownership"))
    if (event?.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected") {
      const info = event.rate_limit_info
      const scope = rateLimitScope(info)
      // Wait for the next event to tell whether the parent or a subagent hit an unnamed model limit.
      if (scope === undefined) unattributed = { resetsAt: info.resetsAt }
      else report(info.resetsAt, scope || undefined, scope ? undefined : accountWindow(info))
    }
    if (unattributed && event?.type === "system" && ["task_updated", "task_notification"].includes(event.subtype)) {
      const model = subagentModel(event)
      if (model) {
        notify(unattributed.resetsAt, model)
        unattributed = undefined
      }
    }
    if (event?.parent_tool_use_id || (event?.type !== "assistant" && event?.type !== "result")) return
    const failed = event.type === "assistant"
      ? event.error === "rate_limit"
      : (event.is_error && event.api_error_status === 429) || event.terminal_reason === "blocking_limit"
    if (unattributed && failed) report(unattributed.resetsAt, activeModel)
    unattributed = undefined
    if (event.type !== "result") return
    const rejected = reportedKey !== undefined
    const limited = (event.is_error && (event.api_error_status === 429 || subscriptionUnavailable(event.result)))
      || (rejected && event.api_error_status == null && event.terminal_reason === "blocking_limit")
    if (limited && !rejected) report()
    reportedKey = undefined
    return limited
  }
  function observeAssistantModel(nextModel) {
    if (nextModel && !nextModel.startsWith("<")) activeModel = nextModel
    unattributed = undefined
  }
  function observeRawLine(buf, start, end) {
    if (end > start && buf[end - 1] === 0x0d) end--
    if (end === start) return
    if (format === "json" || format === "stream-json") {
      if (isStreamProgressBuf(buf, start, end) || hasPrefix(buf, start, end, USER_PREFIX)) return
      const assistantModel = fastAssistantModel(buf, start, end)
      if (assistantModel !== undefined) {
        observeAssistantModel(assistantModel)
        return
      }
      observe(parseFrame(buf.toString("utf8", start, end)))
    } else if (hasPrefix(buf, start, end, SUBSCRIPTION_PREFIX)) {
      textLimit = true
    } else if (hasPrefix(buf, start, end, API_ERROR_PREFIX)) {
      if (/^API Error: (Request rejected \(429\)|429\b)/.test(buf.toString("utf8", start, end))) textLimit = true
    }
  }
  if (!live) {
    child.stdout.on("data", chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      let offset = 0
      const len = buf.length
      while (offset < len) {
        const nl = buf.indexOf(0x0a, offset)
        if (nl < 0) {
          if (!oversized) {
            const rem = len - offset
            if (pendingBytes + rem > MAX_OBSERVE_LINE) {
              oversized = true
              pendingChunks.length = 0
              pendingBytes = 0
            } else {
              pendingChunks.push(offset === 0 ? buf : buf.subarray(offset))
              pendingBytes += rem
            }
          }
          break
        }
        if (oversized) {
          oversized = false
        } else if (pendingChunks.length === 0) {
          if (nl - offset <= MAX_OBSERVE_LINE) observeRawLine(buf, offset, nl)
        } else {
          const partLen = nl - offset
          if (pendingBytes + partLen <= MAX_OBSERVE_LINE) {
            if (partLen > 0) pendingChunks.push(buf.subarray(offset, nl))
            const full = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks)
            observeRawLine(full, 0, full.length)
          }
          pendingChunks.length = 0
          pendingBytes = 0
        }
        offset = nl + 1
      }
    })
    child.stdout.pipe(process.stdout, { end: false })
  }
  const [[code, signal], retry] = await Promise.all([
    once(child, "close"),
    live?.pipe(child, observe, prepare, observeAssistantModel),
  ]).finally(() => {
    for (const signal of signals) process.off(signal, forward)
  })
  if (!live && !oversized && pendingChunks.length > 0) {
    const full = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks)
    observeRawLine(full, 0, full.length)
  }
  if (code && textLimit) report()
  await Promise.all([reported, bound])
  if (signal) setImmediate(() => process.kill(process.pid, signal)) // Let the caller remove private settings first.
  return retry ? handoffSelection(retry.key, activeModel, "sdk", retry.sessionId) : (code ?? 1)
}

// Settings passed with --settings outrank the account's settings.json, whose env pins the subagent model.
function withSubagentModel(home, launch, model) {
  const end = launch.indexOf("--")
  const index = launch.findIndex((a, i) => (end < 0 || i < end) && (a === "--settings" || a.startsWith("--settings=")))
  const inline = index >= 0 && launch[index] !== "--settings"
  const value = index < 0 ? undefined : inline ? launch[index].slice("--settings=".length) : launch[index + 1]
  const file = value !== undefined && !value.trimStart().startsWith("{")
  const settings = value === undefined ? {} : JSON.parse(file ? readRegularFile(value) : value)
  const merged = JSON.stringify({ ...settings, env: { ...settings.env, CLAUDE_CODE_SUBAGENT_MODEL: model } })
  if (index < 0) return { args: ["--settings", merged, ...launch] }
  // Keep file-backed credentials out of the process list.
  const path = file ? join(home, ".settings-" + randomUUID() + ".json") : undefined
  if (path) writeFileSync(path, merged, { mode: 0o600, flag: "wx" })
  return { args: launch.toSpliced(index, inline ? 1 : 2, "--settings", path ?? merged), path }
}

// execve replaces the launcher, so supervise the child when a private file needs cleanup.
async function supervisedClaude(args, env) {
  const [{ spawn }, { once }] = await Promise.all([loadChildProcess(), loadEvents()])
  const child = spawn("claude", args, { env, stdio: "inherit" })
  const forward = signal => child.kill(signal)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, forward)
  try {
    const [code] = await once(child, "close")
    return code ?? 1
  } finally {
    for (const signal of signals) process.off(signal, forward)
  }
}

function parseStreamFlags(args) {
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args
  const value = i => i < 0 ? undefined : flags[i].split("=")[1] ?? flags[i + 1]
  const option = name => value(flags.findIndex(a => a === name || a.startsWith(name + "=")))
  const resume = flags.findIndex(a => a === "-r" || a === "--resume" || a.startsWith("--resume="))
  const index = resume >= 0 ? resume : flags.findIndex(a => a === "--session-id" || a.startsWith("--session-id="))
  const format = option("--output-format")
  return {
    flags, value, option, resume, index, id: value(index), format,
    stream: format === "stream-json" && option("--input-format") === "stream-json",
  }
}

function writeStdout(line) {
  return new Promise(resolve => {
    process.stdout.write(line, () => resolve())
  })
}

const zeroUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: {
    ephemeral_1h_input_tokens: 0,
    ephemeral_5m_input_tokens: 0,
  },
  server_tool_use: {
    web_search_requests: 0,
    web_fetch_requests: 0,
  },
  service_tier: "standard",
}

async function waitForSdkPrompt(timeoutMs = 5_000) {
  if (process.stdin.readableEnded || process.stdin.destroyed) return undefined
  let userMessageUuid
  let done
  const finished = new Promise(resolve => { done = resolve })
  const stop = () => done()
  let timer = setTimeout(stop, timeoutMs)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, stop)
  const onLine = line => {
    const frame = parseFrame(line)
    if (frame?.type === "control_request" && typeof frame.request_id === "string") {
      clearTimeout(timer)
      timer = setTimeout(stop, timeoutMs)
      const kind = frame.request?.subtype
      const reply = kind === "initialize"
        ? {
            subtype: "success",
            request_id: frame.request_id,
            response: {
              commands: [],
              agents: [],
              output_style: "default",
              available_output_styles: ["default"],
              models: [],
              account: {},
              hook_on_failure_supported: true,
            },
          }
        : kind === "mcp_set_servers"
          ? {
              subtype: "success",
              request_id: frame.request_id,
              response: { added: [], removed: [], errors: {} },
            }
          : {
              subtype: "error",
              request_id: frame.request_id,
              error: `Unsupported control request: ${typeof kind === "string" && kind ? kind : "unknown"}`,
            }
      if (!process.stdout.destroyed) {
        process.stdout.write(JSON.stringify({ type: "control_response", response: reply }) + "\n")
      }
    } else if (frame?.type === "user") {
      if (typeof frame.uuid === "string") userMessageUuid = frame.uuid
      stop()
    }
  }
  // node:readline also ends a line at U+2028 and U+2029, which JSON allows unescaped inside a string.
  const decoder = new StringDecoder("utf8")
  let partial = []
  const onData = chunk => {
    const [tail, ...rest] = decoder.write(chunk).split("\n")
    partial.push(tail)
    for (const next of rest) {
      onLine(partial.join("")) // JSON.parse ignores the "\r" of a CRLF.
      partial = [next]
    }
  }
  const onEnd = () => {
    onLine(partial.join("") + decoder.end())
    stop()
  }
  process.stdin.on("data", onData)
  process.stdin.on("end", onEnd)
  process.stdin.resume()
  try {
    await finished
  } finally {
    clearTimeout(timer)
    for (const signal of signals) process.off(signal, stop)
    process.stdin.off("data", onData)
    process.stdin.off("end", onEnd)
    process.stdin.pause()
    process.stdin.unref?.()
  }
  return userMessageUuid
}

async function reportStreamError(args, error) {
  if (error?.resultEmitted) return
  const { format, stream, id } = parseStreamFlags(args)
  if (format !== "stream-json") return
  const message = error instanceof LauncherError && error.message
    ? error.message
    : "Claude launcher failed before starting. Check the server logs."
  const ignorePipe = err => {
    if (err.code !== "EPIPE") throw err
  }
  process.stdout.on("error", ignorePipe)
  try {
    const userMessageUuid = stream && !error?.turnStarted ? await waitForSdkPrompt() : undefined
    await writeStdout(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      duration_ms: 0,
      duration_api_ms: 0,
      is_error: true,
      num_turns: 0,
      stop_reason: null,
      total_cost_usd: 0,
      usage: zeroUsage,
      modelUsage: {},
      permission_denials: [],
      errors: [message],
      ...(userMessageUuid ? { user_message_uuid: userMessageUuid } : {}),
      session_id: id && !id.startsWith("-") ? id : "",
      uuid: randomUUID(),
    }) + "\n")
  } finally {
    process.stdout.off("error", ignorePipe)
  }
}

export async function runPoolClaude(dir, args, env) {
  // A fixed account needs no service: no routing, no rotation hooks, no handoff.
  const pinned = pinnedAccount(dir, "claude")
  if (pinned) {
    const home = join(dir, "claude", pinned)
    if (!existsSync(join(home, "launch.mjs")))
      throw new LauncherError(`This computer is set to Claude account ${pinned}, which isn't signed in here. Run everyplace accounts use claude auto, or sign ${pinned} in again.`)
    return runClaude(home, args, env)
  }
  const { flags, value, option, resume, index, id, format, stream } = parseStreamFlags(args)
  const continuation = flags.findIndex(a => a === "-c" || a === "--continue")
  const continuing = continuation >= 0
  const handoff = !flags.includes("--no-session-persistence") && !env.CLAUDE_CODE_SKIP_PROMPT_HISTORY
  const live = handoff && stream
    && !flags.includes("--fork-session") && !option("--resume-session-at") && !option("--max-budget-usd")
  const headless = Boolean(format || flags.includes("-p") || flags.includes("--print"))
  if (flags.some(a => a === "--from-pr" || a.startsWith("--from-pr=")) || (args[0] === "auth" && args[1] !== "status") || args[0] === "setup-token")
    throw new LauncherError("Choose a named Claude account for this command")
  const terminal = handoff && process.stdin.isTTY && process.stdout.isTTY && (args.length === 0
    || (continuing && args.length === 1) || (resume === 0 && args.length === (flags[0].includes("=") ? 1 : 2)))
  const modelIndex = flags.findIndex(a => a === "--model" || a.startsWith("--model="))
  const sessionId = continuing ? undefined : safeSessionId(id)
  const selection = {
    client: stream ? "sdk" : "cli",
    model: value(modelIndex),
    key: continuing ? directoryKey(process.cwd(), headless) : id && hash("session", id),
    ...(sessionId ? { sessionId } : {}),
    resume: resume >= 0 || continuing,
    probe: ["--version", "-v", "--help", "-h", "auth"].includes(args[0]),
    // Raw signals only. The service decides whether this is an automated caller.
    actor: env.WHOACTED_ACTOR && env.WHOACTED_ACTOR.length <= 256 ? env.WHOACTED_ACTOR : undefined,
    hints: { ci: Boolean(env.CI || env.GITHUB_ACTIONS), terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY), stream },
  }
  // The service may already have recorded the selection when a reply is slow.
  let result = await route(dir, { ...selection, canHandoff: selection.resume && handoff })
  if (result.error === "session_limited" && selection.resume && handoff) {
    const [next, supported] = await Promise.all([
      route(dir, { ...selection, handoff: true, probe: true }),
      supportsHandoff(claudeEnvironment(join(dir, "claude"), env), dir),
    ])
    if (next.error) result = next
    else if (next.transcript && !supported) {
      // The owner may still have usable quota inside the interactive reserve.
      result = await route(dir, { ...selection, canHandoff: false })
      if (result.error === "session_limited")
        throw new LauncherError(`Resuming on another Claude account requires Claude Code 2.1.${minimumHandoffPatch} or newer`)
    } else result = await route(dir, { ...selection, handoff: Boolean(next.transcript) })
  }
  let sdk, fallbackModel, launched = false
  try {
    for (;;) {
      const { name, error, registration, transcript } = result
      if (error === "unknown_session") throw new LauncherError("No signed-in Claude account owns this session")
      if (error === "session_limited") throw new LauncherError(result.message ?? "This session's Claude account has no available quota. Resume after the reset.")
      if (!name || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) throw new LauncherError(result.message ?? "No available Claude account")
      const home = join(dir, "claude", name)
      let launch = registration ? installHooks(home, args, flags) : args
      if (result.fallbackModel) {
        fallbackModel = result.fallbackModel
        console.error(`Teleproxy switched to ${fallbackModel} under the quota rule.`)
      }
      if (fallbackModel || transcript) launch = [...launch]
      if (fallbackModel && modelIndex >= 0) {
        if (flags[modelIndex] === "--model") launch[modelIndex + 1] = fallbackModel
        else launch[modelIndex] = "--model=" + fallbackModel
      }
      if (transcript) {
        const position = continuing ? continuation : index
        const count = position < 0 ? 0 : continuing || flags[position].includes("=") ? 1 : 2
        launch.splice(position < 0 ? 0 : position, count, "--resume", transcript)
      }
      if (fallbackModel && modelIndex < 0) launch.unshift("--model", fallbackModel)
      const fallback = result.subagentModel
      if (fallback) console.error(`Teleproxy switched subagents to ${fallback} under the quota rule.`)
      // Plain terminal launches have no client settings. Emit the override with their handoff hooks.
      const settings = fallback && !(terminal && registration) ? withSubagentModel(home, launch, fallback) : undefined
      if (settings) launch = settings.args
      let outcome
      try {
        if (!registration || (!headless && !terminal)) {
          if (settings?.path) return await supervisedClaude(launch, claudeEnvironment(home, env, registration))
          return runClaude(home, launch, env, registration)
        }
        const clean = claudeEnvironment(home, env, registration, headless)
        const model = fallbackModel ?? selection.model
        sdk ??= live ? await sdkSession() : undefined
        launched = true
        outcome = terminal ? await terminalClaude(dir, launch, clean, model, fallback)
          : await printClaude(dir, launch, clean, format, sdk, model)
      } finally {
        if (settings?.path) rmSync(settings.path, { force: true })
      }
      if (typeof outcome === "number") return outcome
      result = await route(dir, outcome)
      if (!result.error && (!result.transcript || (!result.fallbackModel && result.registration === registration)))
        throw new LauncherError(`Claude handoff unavailable: ${result.transcript ? "no other Claude account can take this session" : "Teleproxy found no transcript to move to another Claude account"}`)
      env = { ...env, CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1", CLAUDE_CODE_RESUME_REASON: "quota_handoff",
        MCP_CONNECTION_NONBLOCKING: env.MCP_CONNECTION_NONBLOCKING ?? "0" }
    }
  } catch (error) {
    if (launched && error && typeof error === "object") error.turnStarted = true
    throw error
  } finally {
    sdk?.close()
  }
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  if (basename(import.meta.filename) === "auto.mjs") {
    const args = process.argv.slice(2)
    process.exitCode = await runPoolClaude(dirname(import.meta.dirname), args, process.env).catch(async error => {
      await reportStreamError(args, error)
      console.error(error.message)
      return 1
    })
  } else if (process.argv[2] === "--teleproxy-hook") await observe(import.meta.dirname)
  else if (process.argv[2] === "--teleproxy-status-line") statusLine(import.meta.dirname)
  else runClaude(import.meta.dirname, process.argv.slice(2), process.env)
}
