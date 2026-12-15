import { existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readNew, walk } from "./read.mjs"
import { claudeMessages, codexMessages, sessionSteps, t3Steps } from "./workflow-library.mjs"

// A changed file is replayed one turn at a time. No prompt or unresolved tool
// output needs to be checkpointed to join a late result with its original call.
function transcript(home, source, path, stat, projects, record) {
  const claude = source === "claude"
  const reader = claude ? claudeMessages : codexMessages
  const state = reader.initial()
  const context = { place: { home, cwd: home, env: {} }, source: reader.fromPath(path), lineIndex: -1 }
  let session, cwd, turn, pendingTurn, sessionPair, cwdPair
  const flush = () => {
    if (!turn) return
    const { records, ...input } = turn
    record({ source, ...input, steps: sessionSteps(records) })
    turn = undefined
  }
  const cursor = readNew(path, stat, null, text => {
    context.lineIndex++
    if (!text.trim()) return
    if (claude) {
      if (!projects.has(cwd)) {
        const hasCwd = text.includes('"cwd"')
        const hasSession = text.includes('"sessionId"')
        if (!hasCwd && !hasSession) return
        if (session && (!hasSession || text.includes(sessionPair)) && (!hasCwd || (cwdPair && text.includes(cwdPair)))) return
      }
    } else if (session && !projects.has(cwd)
      && !text.includes('"turn_context"')
      && !text.includes('"task_started"')
      && !(pendingTurn && (text.includes('"task_complete"') || text.includes('"turn_aborted"') || text.includes('"task_failed"')))) {
      return
    }
    const row = JSON.parse(text)
    const p = row.payload
    const event = row.type === "event_msg" && p
    if (claude) {
      if (row.forkedFrom) return
      if (row.sessionId && row.sessionId !== session) {
        flush()
        session = row.sessionId
        sessionPair = `"sessionId":${JSON.stringify(session)}`
        cwd = undefined
        cwdPair = undefined
      }
      if (row.cwd && row.cwd !== cwd) {
        flush()
        cwd = row.cwd
        cwdPair = `"cwd":${JSON.stringify(cwd)}`
      }
    } else {
      if (row.type === "session_meta") {
        if (!session) {
          session = p.id
          cwd = p.cwd
          reader.parse(text, state, context)
        }
        return
      }
      if (event?.type === "task_started") {
        if (state.copying && typeof p.started_at !== "number") return
        reader.parse(text, state, context)
      }
      if (state.copying || row.metadata?.inherited_user_message) return
      if (row.type === "turn_context" && p.cwd && p.cwd !== cwd) {
        flush()
        cwd = p.cwd
      }
    }
    if (!session) return
    if (["task_complete", "turn_aborted", "task_failed"].includes(event?.type)) {
      flush()
      pendingTurn = undefined
      return
    }
    const at = Date.parse(row.timestamp)
    if (!Number.isFinite(at)) return
    const child = context.source.child || state.child || row.isSidechain
    const start = key => ({
      at, runId: key && JSON.stringify([session, key]), eventId: String(context.lineIndex),
      actor: child ? "agent" : undefined, records: [],
    })
    if (event?.type === "task_started") {
      flush()
      pendingTurn = start(p.turn_id)
      return
    }
    if (!projects.has(cwd)) return
    const currentTurn = key => {
      turn ??= pendingTurn ?? start(key)
      pendingTurn = undefined
      return turn
    }
    if (row.type === "user" || (row.type === "response_item" && p.role === "user") || event?.type === "user_message") {
      const line = event ? JSON.stringify({ ...row, type: "response_item", payload: {
        type: "message", role: "user", content: [{ type: "input_text", text: p.message }],
      } }) : text
      const message = reader.parse(line, state, context)[0]?.message
      if (message?.by === "user" && message.kind === "prompt") {
        if (claude) flush()
        currentTurn(row.uuid).prompt ??= message.text
      } else if (message?.by === "wake") {
        currentTurn(row.uuid).actor = "automation"
      }
    }
    const content = row.message?.content
    const call = claude ? Array.isArray(content) && content.some(block => ["tool_use", "tool_result"].includes(block?.type))
      : row.type === "response_item" && p.type === "function_call"
        || ["mcp_tool_call_begin", "mcp_tool_call_end", "item_completed"].includes(event?.type)
    if (call) currentTurn().records.push(row)
  }, { strict: true, returnCursor: false })
  flush()
  if (cursor.offset !== stat.size) throw new Error("A workflow transcript is incomplete. Retry after it finishes writing.")
}

export function scanTranscripts(home, source, projects, visit, archived) {
  const claude = source === "claude"
  const roots = [join(home, claude ? ".claude/projects" : ".codex/sessions")]
  const archive = join(home, ".codex/archived_sessions")
  if (!claude && (archived || existsSync(archive))) roots.push(archive)
  for (const root of roots) {
    for (const path of walk(root, claude ? /\.jsonl$/ : /^rollout-.*\.jsonl$/, 8, true)) {
      const stat = statSync(path)
      visit(path, [stat.ino, stat.size, stat.mtimeMs], record => transcript(home, source, path, stat, projects, record))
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
    const steps = t3Steps(payload, row.status)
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

export function scanT3(home, projects, visit) {
  const db = new DatabaseSync(join(home, ".t3", "userdata", "statev2.sqlite"), { readOnly: true })
  try {
    db.exec("BEGIN")
    const projectList = JSON.stringify([...projects])
    const matched = db.prepare(`SELECT t.thread_id, t.updated_at, t.payload_json
      FROM orchestration_v2_projection_threads t JOIN projection_projects p USING (project_id)
      WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL AND p.workspace_root IN (SELECT value FROM json_each(?))`).all(projectList)
    if (!matched.length) return
    const itemRevisions = new Map()
    for (const row of db.prepare(`SELECT i.thread_id,
      json_group_array(json_array(i.turn_item_id, i.run_id, i.ordinal, i.status, i.updated_at) ORDER BY i.ordinal, i.turn_item_id) AS revision
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
      JOIN projection_projects p USING (project_id)
      WHERE i.type = 'dynamic_tool' AND t.deleted_at IS NULL AND p.deleted_at IS NULL
        AND p.workspace_root IN (SELECT value FROM json_each(?))
      GROUP BY i.thread_id`).all(projectList)) {
      itemRevisions.set(row.thread_id, row.revision)
    }
    const messageRevisions = new Map()
    for (const row of db.prepare(`SELECT m.thread_id,
      json_group_array(json_array(m.message_id, m.run_id, m.updated_at) ORDER BY m.created_at, m.message_id) AS revision
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      JOIN projection_projects p USING (project_id)
      WHERE m.role = 'user' AND t.deleted_at IS NULL AND p.deleted_at IS NULL
        AND p.workspace_root IN (SELECT value FROM json_each(?))
      GROUP BY m.thread_id`).all(projectList)) {
      messageRevisions.set(row.thread_id, row.revision)
    }
    const items = db.prepare(`SELECT turn_item_id, run_id, status, updated_at, payload_json
      FROM orchestration_v2_projection_turn_items WHERE thread_id = ? AND type = 'dynamic_tool' ORDER BY ordinal, turn_item_id`)
    const messages = db.prepare(`SELECT run_id, created_at, payload_json
      FROM orchestration_v2_projection_messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at, message_id`)
    for (const thread of matched) {
      const id = thread.thread_id
      const revision = [thread.updated_at, { revision: itemRevisions.get(id) ?? "[]" }, { revision: messageRevisions.get(id) ?? "[]" }]
      visit(id, revision, record => readThread(thread, items, messages, record))
    }
  } finally {
    db.close()
  }
}
