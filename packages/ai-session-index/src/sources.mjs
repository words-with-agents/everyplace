import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { makeAnchor, MAX_LINE, readFd, verifyAnchor, walk } from "./read.mjs"
import { claudeMessages, codexMessages } from "@loadsheet/harnesses/messages"
import { hostSteps, sessionSteps } from "@loadsheet/harnesses/workflows"
import { t3Database } from "@everyplace/t3-threads"

export const SEARCH_TOOL_LIMIT = 20

const CURSOR_VERSION = 1
const TERMINAL_EVENTS = new Set(["task_complete", "turn_aborted", "task_failed"])
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value)
const hashString = value => createHash("sha256").update(value).digest("hex")

// Keep only minimal parser flags in persisted cursors so neither prompts,
// tool payloads, nor foreign project paths ever enter the cache database.
function snapshotState(claude, state) {
  if (claude) {
    const out = {}
    if (typeof state.via === "string") out.via = state.via
    if (state.command && typeof state.command.hash === "string" && Number.isSafeInteger(state.command.lineIndex)) {
      out.command = { hash: state.command.hash, lineIndex: state.command.lineIndex }
    }
    return out
  }
  const out = {
    started: Boolean(state.started),
    copying: Boolean(state.copying),
  }
  if (typeof state.via === "string") out.via = state.via
  if (typeof state.child === "boolean") out.child = state.child
  if (typeof state.recordsTurnErrors === "boolean") out.recordsTurnErrors = state.recordsTurnErrors
  if (typeof state.since === "number" && Number.isFinite(state.since)) out.since = state.since
  if (state.task === true) out.task = true
  return out
}

function restoreState(claude, state, saved) {
  if (!isRecord(saved)) return false
  if (claude) {
    if (saved.via !== undefined) {
      if (typeof saved.via !== "string") return false
      state.via = saved.via
    }
    if (saved.command !== undefined) {
      if (!isRecord(saved.command) || typeof saved.command.hash !== "string" || !Number.isSafeInteger(saved.command.lineIndex)) return false
      state.command = { hash: saved.command.hash, lineIndex: saved.command.lineIndex }
    }
    return true
  }
  if (typeof saved.started !== "boolean" || typeof saved.copying !== "boolean") return false
  state.started = saved.started
  state.copying = saved.copying
  if (saved.via !== undefined) {
    if (typeof saved.via !== "string") return false
    state.via = saved.via
  }
  if (saved.child !== undefined) {
    if (typeof saved.child !== "boolean") return false
    state.child = saved.child
  }
  if (saved.recordsTurnErrors !== undefined) {
    if (typeof saved.recordsTurnErrors !== "boolean") return false
    state.recordsTurnErrors = saved.recordsTurnErrors
  }
  if (saved.since !== undefined) {
    if (typeof saved.since !== "number" || !Number.isFinite(saved.since)) return false
    state.since = saved.since
  }
  if (saved.task !== undefined) {
    if (typeof saved.task !== "boolean") return false
    state.task = saved.task
  }
  return true
}

// Keep only the minimal MCP call/result fields that sessionSteps inspects so
// long turns with large built-in Read/Bash/CommandExecution payloads do not
// accumulate tens of megabytes in turn.records.
function extractMcpRecord(claude, row, p, event, mcpIds) {
  if (claude) {
    const content = row.message?.content
    if (!Array.isArray(content)) return null
    if (row.type === "assistant") {
      let uses
      for (const block of content) {
        if (block?.type === "tool_use" && typeof block.name === "string" && block.name.startsWith("mcp__")) {
          uses ??= []
          uses.push({ type: "tool_use", id: block.id, name: block.name })
          if (typeof block.id === "string" && block.id) mcpIds.add(block.id)
        }
      }
      return uses ? { type: "assistant", message: { content: uses } } : null
    }
    if (row.type === "user" && mcpIds.size > 0) {
      let results
      for (const block of content) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string" && mcpIds.has(block.tool_use_id)) {
          results ??= []
          results.push({ type: "tool_result", tool_use_id: block.tool_use_id, is_error: block.is_error, content: block.content })
        }
      }
      if (!results) return null
      return content.length === 1 && row.toolUseResult !== undefined
        ? { type: "user", toolUseResult: row.toolUseResult, message: { content: results } }
        : { type: "user", message: { content: results } }
    }
    return null
  }
  if (row.type === "response_item" && p.type === "function_call") {
    const isMcp = (typeof p.namespace === "string" && p.namespace.startsWith("mcp__"))
      || (typeof p.name === "string" && p.name.startsWith("mcp__"))
    if (!isMcp) return null
    return { type: "response_item", payload: { type: "function_call", call_id: p.call_id, namespace: p.namespace, name: p.name } }
  }
  if (event?.type === "mcp_tool_call_begin" || event?.type === "mcp_tool_call_end") return row
  if (event?.type === "item_completed" && p.item?.type === "McpToolCall") return row
  return null
}

// Replay from the start of the open turn (when verified) or from byte 0 so late
// tool results join their original call without checkpointing prompts or outputs.
function transcript(home, source, path, stat, projects, record, search, buffer, resumeOptions, projectHashes) {
  const claude = source === "claude"
  const reader = claude ? claudeMessages : codexMessages
  const state = reader.initial()
  const context = { place: { home, cwd: home, env: {} }, source: reader.fromPath(path), lineIndex: -1 }
  let session, cwd, turn, pendingTurn
  let mcpIds = new Set()
  let openCheckpoint = null

  let fd
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (search && error.code === "ENOENT") return false
    throw error
  }

  try {
    let startOffset = 0
    const prevCursor = search && resumeOptions?.cursor && !resumeOptions.cursor.skipped ? resumeOptions.cursor : null
    if (prevCursor) {
      const valid = prevCursor.v === CURSOR_VERSION
        && Number.isSafeInteger(prevCursor.lineIndex)
        && prevCursor.lineIndex >= -1
        && (prevCursor.session === null || typeof prevCursor.session === "string")
        && (prevCursor.cwdHash === null || (typeof prevCursor.cwdHash === "string" && projectHashes.hashToProject.has(prevCursor.cwdHash)))
        && verifyAnchor(fd, stat, prevCursor)
        && restoreState(claude, state, prevCursor.state)
      if (!valid) return "reset"
      startOffset = prevCursor.offset
      context.lineIndex = prevCursor.lineIndex
      session = prevCursor.session ?? undefined
      cwd = prevCursor.cwdHash !== null ? projectHashes.hashToProject.get(prevCursor.cwdHash) : undefined
      resumeOptions.onResume?.(startOffset)
    } else if (search && resumeOptions) {
      resumeOptions.onFull?.()
    }

    const flush = () => {
      if (!turn) return
      const { records, ...input } = turn
      record({ source, ...input, ...(search && { session }), steps: records.length ? sessionSteps(records) : [] })
      turn = undefined
      if (mcpIds.size) mcpIds = new Set()
      if (!pendingTurn) openCheckpoint = null
    }

    const done = readFd(fd, stat, startOffset, null, (text, _ctx, lineStart) => {
      const preLineIndex = context.lineIndex
      const preSession = session
      const preCwd = cwd
      let preState = null
      const capturePreState = () => {
        if (search && preState === null) preState = snapshotState(claude, state)
      }

      context.lineIndex++
      if (!text.trim()) return
      const row = JSON.parse(text)
      if (!isRecord(row)) throw new SyntaxError("Expected a transcript record.")
      if (row.timestamp !== null && typeof row.timestamp === "object") throw new SyntaxError("Invalid transcript timestamp.")
      const p = row.payload
      if ((row.type === "session_meta" || row.type === "turn_context" || row.type === "response_item") && !isRecord(p))
        throw new SyntaxError("Expected a transcript payload.")
      const event = row.type === "event_msg" && p
      if (claude) {
        if (row.forkedFrom) return
        if (row.sessionId && row.sessionId !== session) {
          flush()
          session = row.sessionId
          cwd = undefined
        }
        if (row.cwd && row.cwd !== cwd) {
          flush()
          cwd = row.cwd
        }
      } else {
        if (row.type === "session_meta") {
          if (!session) {
            session = p.id
            cwd = p.cwd
            reader.parseRecord(row, state, context)
          }
          return
        }
        if (event?.type === "task_started") {
          if (state.copying && typeof p.started_at !== "number") return
          capturePreState()
          reader.parseRecord(row, state, context)
        }
        if (state.copying || row.metadata?.inherited_user_message) return
        if (row.type === "turn_context" && p.cwd && p.cwd !== cwd) {
          flush()
          cwd = p.cwd
        }
      }
      if (!session) return
      if (TERMINAL_EVENTS.has(event?.type)) {
        flush()
        pendingTurn = undefined
        openCheckpoint = null
        return
      }
      const taskStarted = event?.type === "task_started"
      if (!taskStarted && !projects.has(cwd)) return
      const at = Date.parse(row.timestamp)
      if (!Number.isFinite(at)) return
      const child = context.source.child || state.child || row.isSidechain
      const start = key => {
        if (typeof session !== "string" || (key && typeof key !== "string")) throw new SyntaxError("Invalid transcript identifier.")
        if (search) {
          openCheckpoint = {
            offset: lineStart,
            lineIndex: preLineIndex,
            session: preSession,
            cwd: preCwd,
            state: preState ?? snapshotState(claude, state),
          }
        }
        return {
          at, runId: key && JSON.stringify([session, key]), eventId: String(context.lineIndex),
          actor: child ? "agent" : undefined, records: [], ...(search && { turnOffset: lineStart }),
        }
      }
      if (taskStarted) {
        flush()
        pendingTurn = start(p.turn_id)
        return
      }
      const currentTurn = key => {
        turn ??= pendingTurn ?? start(key)
        pendingTurn = undefined
        return turn
      }
      if (row.type === "user" || (row.type === "response_item" && p.role === "user") || event?.type === "user_message") {
        const entry = event ? { ...row, type: "response_item", payload: {
          type: "message", role: "user", content: [{ type: "input_text", text: p.message }],
        } } : row
        capturePreState()
        const message = reader.parseRecord(entry, state, context)[0]?.message
        if (message?.by === "user" && message.kind === "prompt") {
          if (claude || (search && turn?.prompt && turn.prompt !== message.text)) flush()
          currentTurn(row.uuid).prompt ??= message.text
        } else if (message?.by === "wake") {
          currentTurn(row.uuid).actor = "automation"
        }
      }
      const mcpRecord = extractMcpRecord(claude, row, p, event, mcpIds)
      if (mcpRecord) currentTurn().records.push(mcpRecord)
    }, { strict: true, buffer })

    let nextCursor = null
    if (search && resumeOptions) {
      const cp = openCheckpoint ?? {
        offset: done,
        lineIndex: context.lineIndex,
        session,
        cwd,
        state: snapshotState(claude, state),
      }
      if (cp.offset > 0 && (cp.session == null || typeof cp.session === "string")) {
        nextCursor = {
          v: CURSOR_VERSION,
          ...makeAnchor(fd, stat, cp.offset),
          lineIndex: cp.lineIndex,
          session: cp.session ?? null,
          cwdHash: cp.cwd !== undefined ? (projectHashes.projectToHash.get(cp.cwd) ?? null) : null,
          state: cp.state,
        }
      }
    }
    flush()
    if (!search && done !== stat.size) throw new Error("A workflow transcript is incomplete. Retry after it finishes writing.")
    return search && resumeOptions ? { cursor: nextCursor } : undefined
  } finally {
    closeSync(fd)
  }
}

const CWD_KEY = Buffer.from('"cwd"')
const TURN_CONTEXT = Buffer.from('"turn_context"')

function hasEscapedCwd(buf, hasMore) {
  const len = buf.length
  let from = 0
  while (from < len) {
    const idx = buf.indexOf(CWD_KEY, from)
    if (idx === -1) return false
    let i = idx + CWD_KEY.length
    while (i < len && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++
    if (i >= len) return hasMore
    if (buf[i] !== 0x3a) {
      from = idx + CWD_KEY.length
      continue
    }
    i++
    while (i < len && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++
    if (i >= len) return hasMore
    if (buf[i] !== 0x22) {
      from = i
      continue
    }
    i++
    let closed = false
    while (i < len) {
      const b = buf[i]
      if (b === 0x22) {
        closed = true
        i++
        break
      }
      if (b === 0x5c) {
        if (i + 1 >= len) return hasMore
        const next = buf[i + 1]
        if (next === 0x75 || next === 0x2f) return true
        i += 2
        continue
      }
      i++
    }
    if (!closed && hasMore) return true
    from = i
  }
  return false
}

// Claude sessions can change cwd after launch, so the directory alone cannot exclude them.
function projectPrefilter(path, stat, claude, projects, needles, maxOverlap, buffer, prevCursor = null) {
  if (maxOverlap >= buffer.length >> 1) return { status: "parse", cursor: null, verified: false }
  let fd
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing", cursor: null, verified: false }
    throw error
  }
  try {
    if (stat.size === 0) return { status: "skip", cursor: null, verified: false }
    let pos = 0
    let overlap = 0
    let carried = 0
    let checkedHead = claude
    let inTurnContextLine = false
    let verified = false

    if (
      prevCursor
      && prevCursor.skipped === true
      && prevCursor.v === CURSOR_VERSION
      && Number.isSafeInteger(prevCursor.carried)
      && prevCursor.carried >= 0
      && typeof prevCursor.inTurnContextLine === "boolean"
      && verifyAnchor(fd, stat, prevCursor)
    ) {
      verified = true
      pos = prevCursor.offset
      carried = prevCursor.carried
      checkedHead = true
      inTurnContextLine = prevCursor.inTurnContextLine
      if (pos < stat.size && maxOverlap > 0 && carried > 0) {
        overlap = Math.min(maxOverlap, carried, pos)
        if (overlap > 0) {
          const got = readSync(fd, buffer, 0, overlap, pos - overlap)
          if (got !== overlap) {
            verified = false
            pos = 0
            overlap = 0
            carried = 0
            checkedHead = claude
            inTurnContextLine = false
          }
        }
      }
    }

    while (pos < stat.size) {
      const n = readSync(fd, buffer, overlap, Math.min(buffer.length - overlap, stat.size - pos), pos)
      if (n === 0) break
      const fresh = buffer.subarray(overlap, overlap + n)
      const hasMore = pos + n < stat.size
      let scanStart = 0
      if (!checkedHead) {
        checkedHead = true
        const nl = fresh.indexOf(10)
        if (nl === -1) return { status: "parse", cursor: null, verified }
        try {
          const head = JSON.parse(fresh.toString("utf8", 0, nl))
          if (
            !isRecord(head)
            || head.type !== "session_meta"
            || (head.timestamp !== null && typeof head.timestamp === "object")
            || !isRecord(head.payload)
            || typeof head.payload.cwd !== "string"
            || projects.has(head.payload.cwd)
          ) return { status: "parse", cursor: null, verified }
        } catch {
          return { status: "parse", cursor: null, verified }
        }
        scanStart = nl + 1
      }
      const scanView = buffer.subarray(scanStart, overlap + n)
      let scanChunk = claude
      if (!claude) {
        const firstTc = inTurnContextLine ? 0 : scanView.indexOf(TURN_CONTEXT)
        if (firstTc !== -1) {
          scanChunk = true
          const lastTc = scanView.lastIndexOf(TURN_CONTEXT)
          if (lastTc !== -1) inTurnContextLine = scanView.indexOf(10, lastTc + TURN_CONTEXT.length) === -1
          else inTurnContextLine = fresh.indexOf(10) === -1
        }
      }
      if (scanChunk) {
        const unfinished = !hasMore && fresh[n - 1] !== 10
        if (hasEscapedCwd(scanView, hasMore || unfinished)) return { status: "parse", cursor: null, verified }
        for (const needle of needles) {
          if (scanView.indexOf(needle) !== -1) return { status: "parse", cursor: null, verified }
        }
      }
      if (carried + n > MAX_LINE) {
        const firstNl = fresh.indexOf(10)
        if (firstNl !== -1) {
          if (carried + firstNl > MAX_LINE)
            throw Object.assign(new Error("A transcript line was too large."), { code: "ERR_TRANSCRIPT_LINE_TOO_LARGE" })
          carried = n - 1 - fresh.lastIndexOf(10)
        } else {
          carried += n
        }
      } else {
        const lastNl = fresh.lastIndexOf(10)
        carried = lastNl === -1 ? carried + n : n - 1 - lastNl
      }
      pos += n
      if (pos < stat.size && maxOverlap > 0) {
        overlap = Math.min(maxOverlap, scanView.length)
        scanView.copy(buffer, 0, scanView.length - overlap)
      } else {
        overlap = 0
      }
    }
    const cursor = pos > 0
      ? {
          v: CURSOR_VERSION,
          skipped: true,
          ...makeAnchor(fd, stat, pos),
          carried,
          inTurnContextLine,
        }
      : null
    return { status: "skip", cursor, verified }
  } finally {
    closeSync(fd)
  }
}

export function scanTranscripts(home, source, projects, visit, archived, { search, env = {} } = {}) {
  const claude = source === "claude"
  const codexHome = env.CODEX_HOME || join(home, ".codex")
  const roots = [claude ? join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects") : join(codexHome, "sessions")]
  const archive = join(codexHome, "archived_sessions")
  if (!claude && (archived || existsSync(archive))) roots.push(archive)
  let sharedBuf
  let needles
  let maxOverlap = 0
  let projectHashes
  if (search) {
    const projectToHash = new Map()
    const hashToProject = new Map()
    for (const project of projects) {
      if (!project) continue
      const digest = hashString(project)
      projectToHash.set(project, digest)
      hashToProject.set(digest, project)
    }
    projectHashes = { projectToHash, hashToProject }
  }
  if (search && projects.size) {
    const list = []
    for (const project of projects) {
      if (!project) {
        list.length = 0
        break
      }
      const buf = Buffer.from(JSON.stringify(project), "utf8")
      list.push(buf)
      if (buf.length - 1 > maxOverlap) maxOverlap = buf.length - 1
    }
    if (list.length) {
      needles = list
      maxOverlap = Math.max(maxOverlap, TURN_CONTEXT.length - 1, CWD_KEY.length - 1)
    }
  }
  for (const root of roots) {
    const files = walk(root, claude ? /\.jsonl$/ : /^rollout-.*\.jsonl$/, 8, true, search)
    for (const path of files) {
      const stat = statSync(path, { throwIfNoEntry: !search })
      if (!stat) continue
      visit(path, [stat.ino, stat.size, stat.mtimeMs, ...(search ? [stat.ctimeMs] : [])], (record, resumeOptions) => {
        sharedBuf ??= Buffer.allocUnsafe(1 << 20)
        const prevCursor = search ? resumeOptions?.cursor ?? null : null
        if (prevCursor && !prevCursor.skipped) {
          const res = transcript(home, source, path, stat, projects, record, search, sharedBuf, resumeOptions, projectHashes)
          if (res !== "reset") return res
        }
        if (needles) {
          const pre = projectPrefilter(path, stat, claude, projects, needles, maxOverlap, sharedBuf, prevCursor?.skipped ? prevCursor : null)
          if (pre.status === "missing") return false
          if (pre.status === "skip") {
            if (resumeOptions) {
              if (pre.verified) resumeOptions.onSkip?.()
              else resumeOptions.onFull?.()
              return { cursor: pre.cursor }
            }
            return
          }
        }
        const fullOpts = resumeOptions ? { onFull: resumeOptions.onFull } : undefined
        return transcript(home, source, path, stat, projects, record, search, sharedBuf, fullOpts, projectHashes)
      })
    }
  }
  return roots.includes(archive)
}

function readThread(thread, items, messages, record) {
  const groups = new Map()
  const requests = new Map()
  const attempted = new Set()
  const agent = JSON.parse(thread.payload_json).lineage?.relationshipToParent === "subagent"
  for (const row of messages.iterate(thread.thread_id)) {
    const msg = JSON.parse(row.payload_json)
    if (!row.run_id || agent || requests.has(row.run_id)) continue
    const human = msg.createdBy === "user" && !msg.notification && !msg.delegatedCompletion
    requests.set(row.run_id, { at: Date.parse(row.created_at), actor: human ? "user" : "automation", prompt: human ? msg.text : undefined })
  }
  for (const row of items.iterate(thread.thread_id)) {
    const payload = JSON.parse(row.payload_json)
    const steps = hostSteps(payload, row.status)
    if (!steps.length) continue
    attempted.add(row.run_id)
    const name = payload.toolName
    const source = /^(executor\.invoke|mcp__executor__invoke)$/.test(name) ? "invoke"
      : /^(executor\.|mcp__executor__)/.test(name) ? "executor" : "t3"
    const runId = row.run_id && JSON.stringify([thread.thread_id, row.run_id])
    const key = JSON.stringify([source, runId, runId ? null : row.turn_item_id])
    const group = groups.get(key) ?? {
      source, runId, eventId: row.turn_item_id, steps: [], actor: agent ? "agent" : "unknown",
      at: Date.parse(payload.startedAt ?? row.updated_at), ...requests.get(row.run_id),
    }
    group.steps.push(...steps)
    groups.set(key, group)
  }
  for (const group of groups.values()) record(group)
  for (const [id, request] of requests) {
    if (!attempted.has(id) && request.prompt)
      record({ source: "t3", ...request, runId: JSON.stringify([thread.thread_id, id]), steps: [] })
  }
}

const T3_WORKTREE = "CASE WHEN json_valid(t.payload_json) THEN json_extract(t.payload_json, '$.worktreePath') END"

export const T3_SEARCH_THREADS = `WITH wanted(path) AS (SELECT value FROM json_each(?))
  SELECT t.thread_id, t.updated_at, t.payload_json
  FROM projection_projects p
  CROSS JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
  WHERE p.deleted_at IS NULL AND p.archived_at IS NULL AND p.workspace_root IN (SELECT path FROM wanted)
    AND t.deleted_at IS NULL AND t.archived_at IS NULL AND (${T3_WORKTREE}) IS NULL
  UNION ALL
  SELECT t.thread_id, t.updated_at, t.payload_json
  FROM orchestration_v2_projection_threads t
  JOIN projection_projects p ON p.project_id = t.project_id
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    AND (${T3_WORKTREE}) IS NOT NULL AND (${T3_WORKTREE}) IN (SELECT path FROM wanted)
    AND p.deleted_at IS NULL AND p.archived_at IS NULL`

export function scanT3(home, projects, visit, { search, dir = join(home, ".t3"), db: existingDb } = {}) {
  const db = existingDb ?? new DatabaseSync(t3Database(dir), { readOnly: true, timeout: 5000 })
  const ownsDb = !existingDb
  let inTx = false
  try {
    db.exec("BEGIN")
    inTx = true
    const projectList = JSON.stringify([...projects])
    const threads = db.prepare(search ? T3_SEARCH_THREADS : `SELECT t.thread_id, t.updated_at, t.payload_json
      FROM projection_projects p
      CROSS JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
      WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
        AND p.workspace_root IN (SELECT value FROM json_each(?))`).all(projectList)
    const matched = search ? threads.filter(thread => {
      const { delegatedFrom, lineage, handoff } = JSON.parse(thread.payload_json)
      return !delegatedFrom && lineage?.relationshipToParent !== "subagent" && !lineage?.sideChat && !lineage?.workflowStep && handoff?.state !== "departed"
    }) : threads
    if (!matched.length) return
    const threadList = JSON.stringify(matched.map(thread => thread.thread_id))
    const userMessages = search ? "role = 'user' AND streaming = 0" : "role = 'user'"
    const itemRevisions = new Map()
    for (const row of db.prepare(`SELECT i.thread_id,
      json_group_array(json_array(i.turn_item_id, i.run_id, i.ordinal, i.status, i.updated_at) ORDER BY i.ordinal, i.turn_item_id) AS revision
      FROM orchestration_v2_projection_turn_items i
      WHERE type = 'dynamic_tool' AND thread_id IN (SELECT value FROM json_each(?))
      GROUP BY i.thread_id`).iterate(threadList)) {
      itemRevisions.set(row.thread_id, row.revision)
    }
    const messageRevisions = new Map()
    for (const row of db.prepare(`SELECT m.thread_id,
      json_group_array(json_array(m.message_id, m.run_id, m.updated_at) ORDER BY m.created_at, m.message_id) AS revision
      FROM orchestration_v2_projection_messages m
      WHERE ${userMessages} AND thread_id IN (SELECT value FROM json_each(?))
      GROUP BY m.thread_id`).iterate(threadList)) {
      messageRevisions.set(row.thread_id, row.revision)
    }
    const items = db.prepare(`SELECT turn_item_id, run_id, status, updated_at, payload_json
      FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type = 'dynamic_tool' ORDER BY ordinal, turn_item_id`)
    const messages = db.prepare(`SELECT message_id, run_id, created_at, payload_json
      FROM orchestration_v2_projection_messages WHERE thread_id = ? AND ${userMessages} ORDER BY created_at, message_id`)
    for (const thread of matched) {
      const id = thread.thread_id
      const revision = [thread.updated_at, thread.payload_json, itemRevisions.get(id) ?? null, messageRevisions.get(id) ?? null]
      if (search) visit(id, revision, record => readPrompts(id, items, messages, record))
      else visit(id, revision, record => readThread(thread, items, messages, record))
    }
  } finally {
    if (inTx) {
      try {
        db.exec("COMMIT")
      } catch {
        // Ignore rollback/commit cleanup errors.
      }
    }
    if (ownsDb) db.close()
  }
}

// Workflow reports group by executor. Search keeps all human messages, even
// when several were sent during one run or that run never used a tool.
function readPrompts(id, items, messages, record) {
  const byRun = new Map()
  for (const row of items.iterate(id)) {
    if (!row.run_id) continue
    const steps = byRun.get(row.run_id) ?? []
    if (steps.length >= SEARCH_TOOL_LIMIT) continue
    steps.push(...hostSteps(JSON.parse(row.payload_json), row.status).slice(0, SEARCH_TOOL_LIMIT - steps.length))
    byRun.set(row.run_id, steps)
  }
  for (const row of messages.iterate(id)) {
    const msg = JSON.parse(row.payload_json)
    if (msg.createdBy !== "user" || msg.notification || msg.delegatedCompletion) continue
    if (/^(?:Ultrathink:\s*)?\[User attached one or more files without additional text\./i.test(msg.text)) continue
    record({
      session: id, runId: row.run_id && JSON.stringify([id, row.run_id]), eventId: row.message_id,
      at: Date.parse(row.created_at), prompt: msg.text, steps: byRun.get(row.run_id) ?? [],
    })
  }
}
