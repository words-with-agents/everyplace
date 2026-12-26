import { isRecoveryPrompt } from "../recovery-policy.mjs"
import { claudeMessages, codexMessages } from "./workflow-library.mjs"

// Only allow-listed facts cross into the resumable cursor. Loadsheet's full reader state
// can contain a working directory and other data that must never reach the usage store.
export function attribution({ home, path, codex, hash }) {
  const reader = codex ? codexMessages : claudeMessages
  const context = { place: { home, cwd: home, env: {} }, source: reader.fromPath(path), lineIndex: -1 }
  const state = reader.initial()
  return (row, ctx) => {
    context.lineIndex++
    const event = row.type === "event_msg" && row.payload
    if (codex && (row.type === "session_meta" || event?.type === "task_started")) {
      if (row.type === "session_meta" && ctx.started) return false
      Object.assign(state, { started: ctx.started, copying: ctx.copying, since: ctx.since })
      reader.parseRecord(row, state, context)
      ctx.started = state.started
      ctx.copying = state.copying
      ctx.since = state.since
      ctx.child = state.child ?? ctx.child
      if (state.via) ctx.t3 = /^t3[- ]code$/i.test(state.via)
      if (event) {
        ctx.run = typeof event.turn_id === "string" ? hash("codex", ctx.session, "run", event.turn_id) : null
        ctx.actor = null
      }
    }
    if (!codex && row.entrypoint) ctx.t3 = /^t3[- ]code$/i.test(row.entrypoint)
    if (row.forkedFrom || (ctx.copying && row.type !== "session_meta")) return false
    if (context.source.child || ctx.child) ctx.actor = "delegated"
    if (row.type === "user" || row.type === "attachment" || (row.type === "response_item" && row.payload?.role === "user")) {
      if (!codex && (
        (row.type === "attachment" && row.attachment?.type !== "queued_command")
        || (row.type === "user" && row.isMeta !== true && (
          row.toolUseResult !== undefined
          || (Array.isArray(row.message?.content) && row.message.content.length > 0
            && row.message.content.every(b => b !== null && typeof b === "object" && !Array.isArray(b) && b.type === "tool_result"))
        ))
      )) return true
      state.via = ctx.t3 ? "t3-code" : "unknown"
      const message = reader.parseRecord(row, state, context)[0]?.message
      if (message?.by === "wake" || ["prompt", "queued", "command", "brief"].includes(message?.kind)) {
        if (!codex) ctx.run = typeof row.uuid === "string" ? hash("claude", row.sessionId, "run", row.uuid) : null
        if (!ctx.child && !context.source.child && !row.isSidechain)
          ctx.actor = message.by === "wake" || isRecoveryPrompt(message.text) ? "automation" : message.by === "user" ? "human" : "delegated"
      }
    }
    return true
  }
}
