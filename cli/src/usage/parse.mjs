// Turns transcript and proxy lines into usage records. Only labels, times and outcomes
// leave this file: arguments, outputs, messages and paths are read and dropped here.
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { basename, isAbsolute, join } from "node:path"
import { containsSecret, SENSITIVE_FILE } from "../redaction.mjs"

export const digest = (value) => createHash("sha256").update(value).digest("hex")

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const SECRET_PREFIX = /^(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs]|akia|eyj|npm|hf|shpat)[-_]/i
const KINDS = new Set(["tool", "skill", "mcp"])
const DAY = 86_400_000

export function label(value) {
  if (typeof value !== "string" || !LABEL.test(value) || value.split(":").some(part => SECRET_PREFIX.test(part))) return "other"
  // A long letters-and-digits run reads like a token, not a name.
  for (const run of value.match(/[A-Za-z0-9]{20,}/g) ?? []) if (/\d/.test(run) && /[A-Za-z]/.test(run)) return "other"
  return value
}

const time = (value) => {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN
  return Number.isSafeInteger(ms) ? ms : null
}
const duration = (value) => (Number.isFinite(value) && value >= 0 && value < DAY ? Math.round(value) : null)
const opaque = (value) => (typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null)

function classify(name, skill) {
  const mcp = typeof name === "string" && /^(?:mcp__)?([^_].*?)__(.+)$/.exec(name)
  if (mcp) return { kind: "mcp", server: label(mcp[1]), name: label(mcp[2]) }
  if (name === "Skill") return { kind: "skill", server: "", name: label(skill) }
  return { kind: "tool", server: "", name: label(name) }
}

export function projectLabel(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return
  const name = label(basename(cwd))
  if (name !== "other" && !SENSITIVE_FILE.test(name) && !containsSecret(name)) return name
}

function project(cwd) {
  const name = projectLabel(cwd)
  if (name && existsSync(join(cwd, ".git"))) return name
}

// Token counts are the only numbers read from a model message. Names that are not a plain model id become "other".
const tokens = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0)
const model = (value) => (typeof value === "string" ? label(value.replace(/\[[^\]]*\]$/, "")) : "other")

export function claudeLine(o, ctx, emit) {
  const session = opaque(o.sessionId)
  const ts = time(o.timestamp)
  if (!session || ts === null) return
  const content = o.message?.content
  let status
  if (o.type === "assistant") {
    if (o.isApiErrorMessage === true) status = "failed"
    else if (o.message?.stop_reason === "end_turn") status = "done"
    else if (Array.isArray(content) && content.some(c => c?.type === "tool_use")) status = "running"
  } else if (o.type === "system" && o.subtype === "turn_duration") status = "done"
  if (o.cwd && ctx.project === undefined) ctx.project = project(o.cwd) ?? null
  emit({ source: "claude", session, key: `session:${session}`, kind: "session", name: "claude", server: "", ts, endTs: ts, status, project: ctx.project })
  const usage = o.type === "assistant" ? o.message?.usage : undefined
  const message = opaque(o.message?.id)
  if (usage && message && o.message.model !== "<synthetic>") emit({
    source: "claude", session, key: `tokens:${message}`, kind: "model", name: model(o.message.model), server: "", ts,
    tokens: { input: tokens(usage.input_tokens), cacheRead: tokens(usage.cache_read_input_tokens), cacheWrite: tokens(usage.cache_creation_input_tokens), output: tokens(usage.output_tokens) },
  })
  if (!Array.isArray(content)) return
  for (const c of content) {
    const id = opaque(c?.id ?? c?.tool_use_id)
    if (!id) continue
    if (o.type === "assistant" && c.type === "tool_use") emit({ source: "claude", session, key: id, ...classify(c.name, c.input?.skill), ts })
    else if (o.type === "user" && c.type === "tool_result") emit({ source: "claude", session, key: id, endTs: ts, error: c.is_error === true })
  }
}

function codexDuration(d) {
  if (typeof d === "number") return duration(d)
  if (d && typeof d === "object") return duration((Number(d.secs) || 0) * 1000 + (Number(d.nanos) || 0) / 1e6)
  const m = typeof d === "string" && /^([\d.]+)(ms|s)$/.exec(d)
  return m ? duration(Number(m[1]) * (m[2] === "s" ? 1000 : 1)) : null
}

function codexOutput(output) {
  if (typeof output !== "string") return {}
  if (output.startsWith("{") && output.length < 1 << 20) {
    try {
      const meta = JSON.parse(output).metadata
      if (meta) return { error: Number.isInteger(meta.exit_code) ? meta.exit_code !== 0 : undefined, durationMs: duration(meta.duration_seconds * 1000) }
    } catch {}
  }
  const [header] = output.slice(0, 4096).split(/^(?:Final output|Output):/m, 1)
  const code = /^(?:Exit code:|Process exited with code) (-?\d+)\r?$/m.exec(header)
  const wall = /^Wall time: ([\d.]+) seconds\r?$/m.exec(header)
  return { error: code ? Number(code[1]) !== 0 : undefined, durationMs: wall ? duration(Number(wall[1]) * 1000) : null }
}

const mcpError = (result) => !!result && typeof result === "object" && ("Err" in result || result.Ok?.isError === true || result.Ok?.is_error === true)
const SKILL_FILE = /skills\/([A-Za-z0-9][A-Za-z0-9._:-]{0,63})\/SKILL\.md/

export function codexLine(o, ctx, emit) {
  const ts = time(o.timestamp)
  const p = o.payload
  if (ts === null || !p || typeof p !== "object") return
  if (o.type === "session_meta" && opaque(p.id)) ctx.session = digest(p.id)
  if (o.type === "turn_context" && opaque(p.model)) ctx.model = model(p.model)
  const session = ctx.session
  if (!session) return
  const base = { source: "codex", session }
  let status
  if (o.type === "event_msg") {
    if (p.type === "task_complete") status = p.error == null ? "done" : "failed"
    else if (p.type === "turn_aborted" || p.type === "task_failed") status = "failed"
    else if (p.type === "task_started" || p.type === "mcp_tool_call_begin") status = "running"
  } else if (o.type === "response_item" && ["function_call", "custom_tool_call", "local_shell_call"].includes(p.type)) status = "running"
  emit({ ...base, key: `session:${session}`, kind: "session", name: "codex", server: "", ts, endTs: ts,
    status, project: o.type === "session_meta" ? project(p.cwd) : undefined })
  const last = o.type === "event_msg" && p.type === "token_count" ? p.info?.last_token_usage : undefined
  if (last && ctx.model && tokens(p.info.total_token_usage?.total_tokens) > 0) {
    // Codex counts cached tokens inside input and reasoning inside output.
    const cacheRead = Math.min(tokens(last.cached_input_tokens), tokens(last.input_tokens))
    emit({ ...base, key: `tokens:${tokens(p.info.total_token_usage?.total_tokens)}`, kind: "model", name: ctx.model, server: "", ts,
      tokens: { input: tokens(last.input_tokens) - cacheRead, cacheRead, cacheWrite: 0, output: tokens(last.output_tokens) } })
  }
  if (o.type === "event_msg" && p.type === "item_completed" && p.item?.type === "McpToolCall") {
    const item = p.item
    const key = opaque(item.id)
    if (key) emit({
      ...base, key, kind: "mcp", server: label(item.server), name: label(item.tool), endTs: ts,
      durationMs: codexDuration(item.duration), error: item.status === "failed" || item.result?.isError === true,
      measured: true,
    })
    return
  }
  const id = opaque(p.call_id)
  if (!id) return
  if (o.type === "response_item") {
    if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      emit({ ...base, key: id, ...classify(p.type === "local_shell_call" ? "local_shell" : p.name), ts })
      const args = typeof p.arguments === "string" ? p.arguments : typeof p.input === "string" ? p.input : JSON.stringify(p.action ?? "")
      const skill = SKILL_FILE.exec(args.slice(0, 8192))
      if (skill) emit({ ...base, key: `skill:${id}`, invocationKey: id, kind: "skill", name: label(skill[1]), server: "", ts })
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const out = codexOutput(typeof p.output === "string" ? p.output : p.output?.content)
      emit({ ...base, key: id, endTs: ts, error: out.error === true, durationMs: out.durationMs ?? null })
    }
  } else if (o.type === "event_msg") {
    const inv = p.invocation
    const mcp = inv ? { kind: "mcp", measured: true, server: label(inv.server), name: label(inv.tool) } : {}
    if (p.type === "mcp_tool_call_begin") emit({ ...base, key: id, ...mcp, ts })
    else if (p.type === "mcp_tool_call_end") emit({ ...base, key: id, ...mcp, endTs: ts, durationMs: codexDuration(p.duration), error: mcpError(p.result) })
    else if (p.type === "exec_command_end") emit({ ...base, key: id, endTs: ts, durationMs: codexDuration(p.duration), error: Number.isInteger(p.exit_code) && p.exit_code !== 0 })
  }
}

const PROXY_ID = /^[A-Za-z0-9._:-]{1,128}$/

export function proxyLine(o, _ctx, emit) {
  const ts = time(o.ts)
  if (o.v !== 1 || !opaque(o.name) || (o.kind === "mcp" && !opaque(o.server)) || ts === null || typeof o.id !== "string" || !PROXY_ID.test(o.id) || !KINDS.has(o.kind)) return
  const source = o.source === "claude" || o.source === "codex" ? o.source : "proxy"
  const raw = opaque(o.session)
  const session = source === "codex" && raw ? digest(raw) : raw
  const durationMs = duration(o.durationMs)
  if (session) emit({ source, session, key: `session:${session}`, kind: "session", name: source, server: "", ts, endTs: ts + (durationMs ?? 0) })
  emit({
    source, session, key: o.id, kind: o.kind, name: label(o.name), server: o.kind === "mcp" ? label(o.server) : "",
    ts, endTs: durationMs === null ? null : ts + durationMs, durationMs, error: o.error === true,
  })
}
