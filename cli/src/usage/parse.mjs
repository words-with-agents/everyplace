// Turns transcript and proxy lines into usage records. Only labels, times and outcomes
// leave this file: arguments, outputs, messages and paths are read and dropped here.
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { claudeTokens, codexTokens } from "./model-library.mjs"
import { label } from "./label.mjs"
import { projectLabel } from "./project-label.mjs"

export { label, projectLabel }
export const digest = (value) => createHash("sha256").update(value).digest("hex")

const KINDS = new Set(["tool", "skill", "mcp"])
const DAY = 86_400_000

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

const PROJECT_CACHE_MAX = 2048

function project(cwd, projectCache) {
  if (typeof cwd !== "string") return
  const cached = projectCache?.get(cwd)
  if (cached !== undefined) return cached || undefined
  const name = projectLabel(cwd)
  if (!name) return
  const resolved = existsSync(join(cwd, ".git")) ? name : null
  if (projectCache?.size >= PROJECT_CACHE_MAX) projectCache.delete(projectCache.keys().next().value)
  projectCache?.set(cwd, resolved)
  return resolved ?? undefined
}

// Only per-request costs count. Session and turn totals would double count earlier calls.
const cost = value => Number.isFinite(value) && value >= 0 ? value : null
const tokens = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0)
const model = (value) => (typeof value === "string" ? label(value.replace(/\[[^\]]*\]$/, "")) : "other")

export function claudeLine(o, ctx, emit, projectCache) {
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
  if (o.cwd && ctx.project === undefined) ctx.project = project(o.cwd, projectCache) ?? null
  emit({ source: "claude", session, key: `session:${session}`, kind: "session", name: "claude", server: "", ts, endTs: ts, status, project: ctx.project })
  const usage = o.type === "assistant" ? o.message?.usage : undefined
  const message = opaque(o.message?.id)
  if (usage && message && o.message.model !== "<synthetic>") emit({
    source: "claude", session, key: `tokens:${message}`, kind: "model", name: model(o.message.model), server: "", ts,
    tokens: claudeTokens(usage), actor: o.isSidechain ? "delegated" : ctx.actor, run: ctx.run, costUsd: cost(usage.cost_usd ?? o.costUSD),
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

const isJsonWs = (code) => code === 32 || code === 9 || code === 10 || code === 13

function parseTrailingMetadata(output, metaIdx) {
  let first = 1
  while (first < output.length && isJsonWs(output.charCodeAt(first))) first++
  if (output.charCodeAt(first) !== 34) return undefined

  let before = metaIdx - 1
  while (before >= 0 && isJsonWs(output.charCodeAt(before))) before--
  if (before < 0 || (output.charCodeAt(before) !== 44 && output.charCodeAt(before) !== 123)) return undefined

  let i = metaIdx + 10
  while (i < output.length && isJsonWs(output.charCodeAt(i))) i++
  if (output.charCodeAt(i) !== 58) return undefined
  i++
  while (i < output.length && isJsonWs(output.charCodeAt(i))) i++
  if (output.charCodeAt(i) !== 123) return undefined

  const objStart = i
  const limit = Math.min(output.length, objStart + 4096)
  let depth = 0
  let inString = false
  let escaped = false
  let objEnd = -1
  for (; i < limit; i++) {
    const ch = output.charCodeAt(i)
    if (inString) {
      if (escaped) escaped = false
      else if (ch === 92) escaped = true
      else if (ch === 34) inString = false
      continue
    }
    if (ch === 34) inString = true
    else if (ch === 123) depth++
    else if (ch === 125) {
      depth--
      if (depth === 0) {
        objEnd = i
        break
      }
    }
  }
  if (objEnd === -1) return undefined

  let tail = objEnd + 1
  while (tail < output.length && isJsonWs(output.charCodeAt(tail))) tail++
  if (output.charCodeAt(tail) !== 125) return undefined
  tail++
  while (tail < output.length && isJsonWs(output.charCodeAt(tail))) tail++
  if (tail !== output.length) return undefined

  try {
    return JSON.parse(output.slice(objStart, objEnd + 1))
  } catch {
    return undefined
  }
}

export function codexOutput(output) {
  if (typeof output !== "string") return {}
  if (output.startsWith("{") && output.length < 1 << 20) {
    const metaIdx = output.lastIndexOf("\"metadata\"")
    if (metaIdx !== -1) {
      let meta = output.length > 4096 ? parseTrailingMetadata(output, metaIdx) : undefined
      if (meta === undefined) {
        try {
          meta = JSON.parse(output).metadata
        } catch {}
      }
      if (meta) return { error: Number.isInteger(meta.exit_code) ? meta.exit_code !== 0 : undefined, durationMs: duration(meta.duration_seconds * 1000) }
    }
  }
  const [header] = output.slice(0, 4096).split(/^(?:Final output|Output):/m, 1)
  const code = /^(?:Exit code:|Process exited with code) (-?\d+)\r?$/m.exec(header)
  const wall = /^Wall time: ([\d.]+) seconds\r?$/m.exec(header)
  return { error: code ? Number(code[1]) !== 0 : undefined, durationMs: wall ? duration(Number(wall[1]) * 1000) : null }
}

const mcpError = (result) => !!result && typeof result === "object" && ("Err" in result || result.Ok?.isError === true || result.Ok?.is_error === true)
// Archived transcripts can replay a call already indexed by its first POSIX match.
const LEGACY_SKILL_FILE = /skills\/([A-Za-z0-9][A-Za-z0-9._:-]{0,63})\/SKILL\.md/
const SKILL_FILE = /(?:^|[/\\\s"'`=(<])skills[/\\]+([A-Za-z0-9][A-Za-z0-9._:-]{0,63})[/\\]+SKILL\.md(?=$|[\s"'`;&|<>)\]])/g

export function codexLine(o, ctx, emit, projectCache) {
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
    status, project: o.type === "session_meta" ? project(p.cwd, projectCache) : undefined })
  const last = o.type === "event_msg" && p.type === "token_count" ? p.info?.last_token_usage : undefined
  if (last && ctx.model && tokens(p.info.total_token_usage?.total_tokens) > 0) {
    emit({ ...base, key: `tokens:${tokens(p.info.total_token_usage?.total_tokens)}`, kind: "model", name: ctx.model, server: "", ts,
      tokens: codexTokens(last), actor: ctx.actor, run: ctx.run, costUsd: cost(last.cost_usd) })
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
      const sample = args.slice(0, 8192)
      if (!sample.includes("SKILL.md")) return
      const legacy = LEGACY_SKILL_FILE.exec(sample)
      const first = legacy && label(legacy[1])
      const names = new Set()
      // Only JSON arguments escape whitespace and double Windows path separators.
      const paths = typeof p.input === "string" ? sample : sample.replace(/\\(\\|[nrt"])/g, (_, c) => c === "\\" ? "/" : " ")
      for (const match of paths.matchAll(SKILL_FILE)) names.add(label(match[1]))
      for (const name of names) {
        const key = name === first ? `skill:${id}` : `skill-ref:${JSON.stringify([id, name])}`
        emit({ ...base, key, invocationKey: id, kind: "skill", name, server: "", ts })
      }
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
