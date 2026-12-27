/**
 * ACP context-window updates are observations, not billed prompt usage.
 * Historical updates from session/load are ignored before a turn starts.
 */
import { lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import type { CreateElicitationRequest, CreateElicitationResponse, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import { unrestricted } from "./acp-launch.js"
import { eventQueue, object, string, type OpenOptions } from "./shared.js"

function isWithinRoot(root: string, resolved: string) {
  const local = relative(root, resolved)
  return !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep)
}

function insideWorkspace(cwd: string, root: string, value: string, dirInside: Map<string, boolean>) {
  if (!value.trim() || value.includes("\0") || value.split(/[\\/]/).includes("..")) return false
  if (!isAbsolute(value) && (/^(~|[a-z][a-z0-9+.-]*:)/i.test(value) || (sep === "/" && value.includes("\\")))) return false
  const full = resolve(cwd, value)
  try {
    const st = lstatSync(full, { throwIfNoEntry: false })
    if (st?.isSymbolicLink()) return isWithinRoot(root, realpathSync(full))
    let dir = st?.isDirectory() ? full : dirname(full)
    let exists = Boolean(st?.isDirectory())
    const walked: string[] = []
    let inside: boolean | undefined
    for (;;) {
      const cached = dirInside.get(dir)
      if (cached !== undefined) {
        inside = cached
        break
      }
      if (exists || lstatSync(dir, { throwIfNoEntry: false })) {
        inside = isWithinRoot(root, realpathSync(dir))
        dirInside.set(dir, inside)
        break
      }
      exists = false
      walked.push(dir)
      const parent = dirname(dir)
      if (parent === dir) return false
      dir = parent
    }
    for (const ancestor of walked) dirInside.set(ancestor, inside)
    return inside
  }
  catch {
    return false
  }
}

function autoApprove(options: OpenOptions, call: RequestPermissionRequest["toolCall"]) {
  if (unrestricted(options)) return true
  if (["read", "search", "think"].includes(call.kind ?? "")) return true
  if (options.runtimeMode !== "auto-accept-edits" || options.sandboxPolicy || !["edit", "delete", "move"].includes(call.kind ?? "")) return false
  const input = object(call.rawInput)
  const paths: unknown[] = (call.locations ?? []).map(location => location.path)
  if (call.kind === "move") {
    // Locations can describe only the source. Require an unambiguous input pair.
    const pairs = [["path", "destination"], ["source", "destination"], ["oldPath", "newPath"], ["oldPath", "path"], ["from", "to"]]
    if (Object.keys(input).length !== 2 || !pairs.some(([from, to]) => from in input && to in input)) return false
    paths.push(...Object.values(input))
  }
  else {
    for (const key of ["path", "filePath", "file_path", "oldPath", "newPath"]) {
      if (key in input) paths.push(input[key])
    }
  }
  for (const part of call.content ?? []) {
    if (part.type !== "diff") continue
    paths.push(part.path)
    const changes = object(part).changes
    if (Array.isArray(changes)) for (const item of changes) {
      const change = object(item)
      paths.push(change.path)
      if (change.operation === "move") paths.push(change.oldPath)
    }
  }
  if (paths.length === 0 || paths.length > 256) return false
  const unique = new Set<string>()
  for (const path of paths) {
    if (typeof path !== "string") return false
    unique.add(path)
  }
  let root: string
  try {
    root = realpathSync(options.cwd)
  }
  catch {
    return false
  }
  const dirInside = new Map<string, boolean>([[resolve(options.cwd), true], [root, true]])
  for (const path of unique) {
    if (!insideWorkspace(options.cwd, root, path, dirInside)) return false
  }
  return true
}

export function acpEvents(options: OpenOptions) {
  const queue = eventQueue()
  const { emit } = queue
  const tools = new Map<string, { name: string, title?: string, input: unknown }>()
  const pending = new Set<string>()
  let cancelled = false
  let message = crypto.randomUUID()
  let hasSubagents = false

  function update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return
        const id = update.messageId ?? message
        const text = update.content.text
        if (update.sessionUpdate === "agent_thought_chunk") emit({ type: "reasoning", id, text })
        else emit({ type: "text", id, messageId: id, phase: update._meta?.phase === "commentary" ? "commentary" : "final", text })
        break
      }
      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId
        const previous = tools.get(id)
        const tool = {
          name: update.name ?? previous?.name ?? update.title ?? update.kind ?? "tool",
          title: update.title ?? previous?.title, input: update.rawInput ?? previous?.input,
        }
        if (!previous) {
          emit({ type: "tool-start", id, ...tool })
          message = crypto.randomUUID()
        }
        for (const entry of update.content ?? []) {
          if (entry.type === "diff") emit({ type: "diff", id, kind: "file", value: entry })
        }
        if (update.status === "completed" || update.status === "failed") {
          emit({ type: "tool-end", id, ...tool, output: update.rawOutput ?? update.content,
            error: update.status === "failed" ? string(update.rawOutput) ?? tool.title ?? "Tool failed" : undefined })
          tools.delete(id)
        }
        else tools.set(id, tool)
        break
      }
      case "plan": case "plan_update": case "plan_removed":
        emit({ type: "plan", kind: update.sessionUpdate, value: update })
        break
      case "subagent_update":
        hasSubagents = true
        emit({ type: "task", kind: update.sessionUpdate, value: update })
        break
      case "notice":
        emit({ type: update.severity === "error" ? "failure" : "warning", message: update.description ?? update.title })
        break
      case "usage_update":
        emit({ type: "data", kind: "context-usage", value: update })
        break
    }
  }

  async function permission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const { toolCall } = request
    const id = crypto.randomUUID()
    const cancel = { outcome: { outcome: "cancelled" as const } }
    if (cancelled || queue.done) return cancel
    let approved = autoApprove(options, toolCall)
    if (!approved && options.approvalPolicy !== "never") {
      pending.add(id)
      const answer = await queue.request({ type: "approval", id, name: toolCall.name ?? toolCall.title ?? toolCall.kind ?? "tool", input: toolCall.rawInput, reason: toolCall.title ?? undefined })
      pending.delete(id)
      if (!answer || !("approved" in answer)) return cancel
      approved = answer.approved
    }
    const selected = request.options.find(option => option.kind === (approved ? "allow_once" : "reject_once"))
    return selected ? { outcome: { outcome: "selected", optionId: selected.optionId } } : cancel
  }

  async function elicitation(request: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    if (cancelled || queue.done || request.mode !== "form") return { action: "cancel" }
    const id = crypto.randomUUID()
    const schema = object(request.requestedSchema)
    const questions = Object.entries(object(schema.properties)).map(([key, value]) => ({
      id: key, question: string(object(value).title) ?? request.message, schema: value,
    }))
    pending.add(id)
    const response = await queue.request({ type: "input", id, questions })
    pending.delete(id)
    return response && "answers" in response ? { action: "accept", content: response.answers } : { action: "cancel" }
  }

  function finish({ stopReason, usage }: PromptResponse) {
    const tokens = usage && {
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedReadTokens ?? undefined,
      cacheCreationTokens: usage.cachedWriteTokens ?? undefined, reasoningOutputTokens: usage.thoughtTokens ?? undefined,
    }
    if (tokens) emit({ type: "usage", scope: "turn", tokens, raw: usage })
    emit({ type: "terminal", reason: stopReason, outcome: cancelled || stopReason === "cancelled" ? "aborted" : stopReason === "end_turn" ? "completed" : "failed",
      usage: tokens ? { ...tokens, usageStatus: "complete", usageScope: "main_agent", hasSubagents, reasoningTokens: tokens.reasoningOutputTokens } : undefined })
  }

  return {
    queue, update, finish, permission, elicitation,
    get active() { return !cancelled && !queue.done },
    cancel() {
      cancelled = true
      for (const id of pending) queue.cancel(id)
    },
    fail(error: unknown) {
      if (cancelled) emit({ type: "terminal", outcome: "aborted" })
      else queue.fail(error)
    },
  }
}
