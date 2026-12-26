#!/usr/bin/env node
import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"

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
    const { session, week, checked, sessionChecked, weekChecked, models, modelChecked, plan } = JSON.parse(readFileSync(file, "utf8"))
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
      sessionChecked: observation(sessionChecked), weekChecked: observation(weekChecked),
      models: Object.keys(active).length ? active : undefined, modelChecked: observed, checked,
      plan: ["pro", "team", "max5", "max20"].includes(plan) ? plan : undefined }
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
      ? activeQuotaWindow(100 - w.used_percentage, w.resets_at * 1000, checked) : undefined
  const session = read(limits?.five_hour)
  const week = read(limits?.seven_day)
  if (session || week) {
    const previous = quota(home, checked)
    replaceFile(snapshot(home), JSON.stringify({
      ...previous, checked,
      session: session ?? previous.session, sessionChecked: session ? checked : previous.sessionChecked,
      week: week ?? previous.week, weekChecked: week ? checked : previous.weekChecked,
    }), 0o600)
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
  let alias
  try {
    alias = JSON.parse(readFileSync(join(dir, "selection.json"), "utf8"))?.[provider]
  } catch {
    return
  }
  return typeof alias === "string" && alias !== "auto" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias) ? alias : undefined
}

export const hash = (type, id) => createHash("sha256").update(type + "\0" + id).digest("hex")

// A selection may look up the session's transcript on a busy disk, and a turn that loses it fails. Events are hooks and stay short.
async function route(dir, selection, timeoutMs = selection.event ? 5000 : 20_000) {
  // Hooks and the status line start this file many times a turn, and most of those starts never reach the service.
  const { request } = await import("node:http")
  const signal = AbortSignal.timeout(timeoutMs)
  let response, body = ""
  try {
    response = await new Promise((resolve, reject) => {
      const req = request({ socketPath: join(dir, "control.sock"), path: "/claude", method: "POST", signal }, resolve)
      req.once("error", reject)
      req.end(JSON.stringify(selection))
    })
    for await (const chunk of response) body += chunk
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
  const result = parseFrame(body)
  if (!result) throw new LauncherError("Invalid Teleproxy response for Claude rotation")
  return result
}

const directoryKey = (cwd, headless) => hash(headless ? "cwd:all" : "cwd:interactive", cwd)
const exec = promisify(execFile)
const minimumHandoffPatch = 302

const handoffSupport = new Map()

function supportsHandoff(env) {
  const key = env?.PATH ?? ""
  let pending = handoffSupport.get(key)
  if (!pending) {
    pending = exec("claude", ["--version"], { env, timeout: 5000 }).then(({ stdout }) => {
      const version = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(stdout.trim())
      if (!version) return false
      const [major, minor, patch] = version.slice(1).map(Number)
      return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= minimumHandoffPatch)))
    }, () => false)
    handoffSupport.set(key, pending)
  }
  return pending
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
  if (hook_event_name === "StopFailure" && error === "rate_limit" && process.env.EVERYPLACE_CLAUDE_STREAM !== "1")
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
  if (event.hook_event_name === "StopFailure" && event.error === "rate_limit" && prompt && event.session_id
    && readRegularFile(path) === prompt)
    replaceFile(path, "limited:" + hash("session", event.session_id), 0o600)
}

const handoffSelection = (key, model, client) => ({ resume: true, handoff: true, key, model, client })

async function canResume(dir, key, env, model, client) {
  const [next, supported] = await Promise.all([
    route(dir, { ...handoffSelection(key, model, client), probe: true }),
    supportsHandoff(env),
  ])
  return Boolean(next.transcript && supported && (next.fallbackModel || next.registration !== env.EVERYPLACE_CLAUDE_REGISTRATION))
}

async function terminalClaude(dir, args, env, model, fallback) {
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

const isStreamProgress = line =>
  line.startsWith('{"type":"stream_event",') || line.startsWith('{"type":"tool_progress",')

function sdkSession() {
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
  const input = createInterface({ input: process.stdin })
  let restorable = true, busy = false, unanswered = false, cancelled = false
  let taskPending = false
  let quotaFailure = ""
  input.on("line", line => {
    if (busy && line.startsWith('{"type":"user",')) {
      unanswered = false
      return
    }
    if (!promptHooks.size && !unanswered && line.startsWith('{"type":"control_response",')) return
    const frame = parseFrame(line)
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
  })
  return {
    close() { input.close() },
    cancel() { cancelled = true },
    async pipe(child, observe, prepare) {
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
      for await (const line of createInterface({ input: child.stdout })) {
        if (next) continue
        if (!restoring.size) {
          const progress = isStreamProgress(line)
          if (progress || (!unanswered && line.startsWith('{"type":"user",'))) {
            if (progress) unanswered = false
            if (!process.stdout.write(held + line + "\n")) await once(process.stdout, "drain")
            held = ""
            continue
          }
        }
        const event = parseFrame(line)
        if (restoring.size && !isRestoreTraffic(event))
          await failRestore("Claude resumed the SDK turn before restoring its configuration")
        const limited = observe(event)
        if (event?.type === "control_response") {
          const { request_id, subtype } = event.response
          const entry = restoring.get(request_id)
          if (entry) {
            restoring.delete(request_id)
            if (subtype !== "success") await failRestore("Claude could not restore the SDK configuration")
            if (entry.failedServers) {
              const failedServers = mcpErrors(event.response)
              if (failedServers.some(name => !entry.failedServers.has(name)))
                await failRestore("Claude could not restore the SDK MCP configuration")
              entry.failedServers = new Set(failedServers)
            }
            if (!restoring.size) quotaFailure = ""
            continue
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
        const blocked = (event?.type === "assistant" && event.error === "rate_limit")
          || (event?.type === "rate_limit_event" && event.rate_limit_info?.status === "rejected")
        if (blocked && !event.parent_tool_use_id && unanswered && held.length + line.length < 65536) {
          held += line + "\n"
          continue
        }
        if (unanswered && event?.type === "control_request" && !event.parent_tool_use_id && typeof event.request_id === "string"
          && event.request?.subtype === "hook_callback" && event.request.input?.hook_event_name === "UserPromptSubmit")
          promptHooks.add(event.request_id)
        else if (!event || event.parent_tool_use_id || ["assistant", "stream_event", "tool_progress", "control_request"].includes(event.type))
          unanswered = false
        if (event?.type === "result" && !event.parent_tool_use_id) {
          if (limited && event.session_id) {
            const ready = await prepare(event.session_id).catch(() => false)
            if (ready && !cancelled && !child.stdin.destroyed) {
              process.stdin.unpipe(child.stdin)
              process.stdin.pause()
              child.stdin.end()
              if (restorable && unanswered && setup.has("initialize") && !pending.size && !restoring.size
                && !promptHooks.size && event.num_turns <= 1) {
                next = hash("session", event.session_id)
                quotaFailure = held + line + "\n"
                unanswered = false
                continue
              }
            }
          }
          busy = false
          unanswered = false
          promptHooks.clear()
        }
        if (!process.stdout.write(held + line + "\n")) await once(process.stdout, "drain")
        held = ""
      }
      if (restoring.size && !cancelled) await failRestore("Claude exited before restoring the SDK configuration")
      if (!next && held) process.stdout.write(held)
      if (!cancelled) return next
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
  let pending = "", oversized = false, textLimit = false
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
    return canResume(dir, hash("session", id), env, activeModel, "sdk")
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
    const limited = (event.is_error && event.api_error_status === 429)
      || (rejected && event.api_error_status == null && event.terminal_reason === "blocking_limit")
    if (limited && !rejected) report()
    reportedKey = undefined
    return limited
  }
  function observeLine(line) {
    if (format === "json" || format === "stream-json") {
      if (isStreamProgress(line) || line.startsWith('{"type":"user",')) return
      observe(parseFrame(line))
    } else if (/^API Error: (Request rejected \(429\)|429\b)/.test(line)) textLimit = true
  }
  if (!live) {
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
  }
  const [[code, signal], retry] = await Promise.all([
    once(child, "close"),
    live?.pipe(child, observe, prepare),
  ]).finally(() => {
    for (const signal of signals) process.off(signal, forward)
  })
  if (!oversized) observeLine(pending)
  if (code && textLimit) report()
  await Promise.all([reported, bound])
  if (signal) setImmediate(() => process.kill(process.pid, signal)) // Let the caller remove private settings first.
  return retry ? handoffSelection(retry, activeModel, "sdk") : (code ?? 1)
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
  const input = createInterface({ input: process.stdin })
  let userMessageUuid
  let done
  const finished = new Promise(resolve => { done = resolve })
  const stop = () => done()
  let timer = setTimeout(stop, timeoutMs)
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"]
  for (const signal of signals) process.on(signal, stop)
  input.on("line", line => {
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
  })
  input.once("close", stop)
  try {
    await finished
  } finally {
    clearTimeout(timer)
    for (const signal of signals) process.off(signal, stop)
    input.close()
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
  const selection = {
    client: stream ? "sdk" : "cli",
    model: value(modelIndex),
    key: continuing ? directoryKey(process.cwd(), headless) : id && hash("session", id),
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
      supportsHandoff(claudeEnvironment(join(dir, "claude"), env)),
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
        sdk ??= live ? sdkSession() : undefined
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
