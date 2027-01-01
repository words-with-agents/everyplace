/**
 * Translate Muse MSP notifications for one session and one native turn.
 * Item snapshots can repeat streamed deltas. Only publish the new suffix
 * and keep the latest approval requirement for each outstanding request.
 */
import type { HarnessEvent, Turn } from "./index.js"
import { count, detachedSuffix, eventQueue, object, string, type OpenOptions } from "./shared.js"
import type { Frame } from "./stdio-rpc.js"

type Command = (method: string, params: object) => Promise<Frame>
type Usage = NonNullable<Extract<HarnessEvent, { type: "terminal" }>["usage"]>

const SUMMARY_FIELD = /^summary\.(\d+)$/

type SummarySlot = { chunks: string[], length: number }
type SummaryState = { slots: (SummarySlot | undefined)[], totalLen: number }

function initSummaryState(summary: unknown): SummaryState {
  if (!Array.isArray(summary)) return { slots: [], totalLen: 0 }
  const slots: (SummarySlot | undefined)[] = []
  slots.length = summary.length
  let totalLen = summary.length > 1 ? summary.length - 1 : 0
  for (let i = 0; i < summary.length; i++) {
    const entry = summary[i]
    if (entry !== undefined && entry !== null) {
      const value = String(entry)
      slots[i] = { chunks: value ? [value] : [], length: value.length }
      totalLen += value.length
    }
  }
  return { slots, totalLen }
}

function summaryTail(slots: (SummarySlot | undefined)[], need: number): string {
  const parts: string[] = []
  let remaining = need
  for (let i = slots.length - 1; i >= 0 && remaining > 0; i--) {
    const slot = slots[i]
    if (slot && slot.length > 0) {
      const chunks = slot.chunks
      for (let j = chunks.length - 1; j >= 0 && remaining > 0; j--) {
        const chunk = chunks[j]
        if (chunk.length <= remaining) {
          parts.push(chunk)
          remaining -= chunk.length
        }
        else {
          parts.push(chunk.slice(chunk.length - remaining))
          remaining = 0
        }
      }
    }
    if (i > 0 && remaining > 0) {
      parts.push("\n")
      remaining--
    }
  }
  if (parts.length === 1) return parts[0]
  parts.reverse()
  return parts.join("")
}

function itemText(value?: Frame) {
  return string(value?.text) ?? (Array.isArray(value?.summary) ? value.summary.join("\n") : string(value?.fallbackText) ?? "")
}

function toolArgs(value: unknown): unknown {
  if (typeof value !== "string") return value
  try { return JSON.parse(value) }
  catch { return value }
}

function choiceId(approval: Frame, approved: boolean) {
  const choices = Array.isArray(approval.availableChoices) ? approval.availableChoices.map(object) : []
  const choice = approved ? choices.find(choice => choice.decision === "approved" && choice.scope === "once")
    : choices.find(choice => choice.decision === "denied") ?? choices.find(choice => choice.decision === "deniedPolicyAmendment")
      ?? choices.find(choice => choice.decision === "abort")
  if (!choice) throw new Error("Muse did not offer this approval decision")
  return choice.choiceId
}

function answersFor(questions: Frame[], answers: Frame) {
  return questions.map(question => {
    const questionId = String(question.id)
    const raw = answers[questionId]
    const values = [...new Set(Array.isArray(raw) ? raw : [raw])].filter((value): value is string => typeof value === "string")
    const labels = new Set(Array.isArray(question.options) ? question.options.map(option => object(option).label) : [])
    const selected = values.filter(value => labels.has(value))
    const custom = values.filter(value => !labels.has(value)).join("\n")
    const selection = object(question.selection)
    if (custom.length > 500 || !custom && !selected.length) throw new Error("Invalid Muse custom answer")
    if (selected.length && (selected.length < (count(selection.minSelections) ?? 0)
      || selected.length > (selection.mode === "single" ? 1 : count(selection.maxSelections) ?? Infinity))) {
      throw new Error("Invalid Muse selection count")
    }
    return {
      questionId,
      ...selected.length ? selection.mode === "single" ? { selectedLabel: selected[0] } : { selectedLabels: selected } : {},
      ...custom ? selected.length ? { note: custom } : { freeText: custom } : {},
    }
  })
}

export function museTurn(sessionId: string, id: string, command: Command, options: OpenOptions) {
  const queue = eventQueue()
  const { emit, events } = queue
  const items = new Map<string, Frame>()
  const textLengths = new Map<string, number>()
  const outputChunks = new Map<string, string[]>()
  const summarySlots = new Map<string, SummaryState>()
  const requests = new Map<string, Frame>()
  let usage: Usage | undefined
  let hasSubagents = false
  let interrupted = false

  function reportUsage(raw: Frame, promptTokens?: number) {
    const complete = promptTokens === undefined
    const previous = complete ? undefined : usage
    usage = {
      usageStatus: complete ? "complete" : "partial", usageScope: "main_agent", hasSubagents,
      inputTokens: complete ? usage?.inputTokens ?? count(raw.inputTokens) : (usage?.inputTokens ?? 0) + promptTokens,
      outputTokens: (previous?.outputTokens ?? 0) + (count(raw.outputTokens) ?? 0),
      cachedInputTokens: (previous?.cachedInputTokens ?? 0) + (count(raw.cacheReadTokens) ?? count(raw.cachedTokens) ?? 0),
      cacheCreationTokens: (previous?.cacheCreationTokens ?? 0) + (count(raw.cacheWriteTokens) ?? 0),
      reasoningTokens: (previous?.reasoningTokens ?? 0) + (count(raw.reasoningTokens) ?? 0),
    }
    emit({ type: "usage", scope: "turn", tokens: { ...usage, reasoningOutputTokens: usage.reasoningTokens }, raw })
  }

  function publish(item: Frame, delta?: Frame) {
    const key = String(item.itemId)
    const previous = items.get(key)
    let directSuffix: string | undefined
    let prevChunks: string[] | undefined
    if (delta) {
      if (!previous || previous.status !== "inProgress") return
      const field = string(delta.field) ?? "text"
      if (field === "text") {
        item = { ...previous, text: String(previous.text ?? "") + delta.delta }
        if (typeof delta.delta === "string" && (
          typeof previous.text === "string" && previous.text.length > 0
          || (previous.text === undefined || previous.text === "") && !Array.isArray(previous.summary) && !summarySlots.has(key) && !string(previous.fallbackText)
        )) {
          directSuffix = delta.delta
        }
      }
      else if (field === "visibleOutput" || field === "output") {
        let chunks = outputChunks.get(key)
        if (!chunks) {
          chunks = previous.visibleOutput !== undefined ? [String(previous.visibleOutput)] : []
          outputChunks.set(key, chunks)
        }
        chunks.push(String(delta.delta))
        emit({ type: "data", id: key, kind: "item/delta", value: delta.delta })
        return
      }
      else {
        const index = SUMMARY_FIELD.exec(field)?.[1]
        const idx = index ? Number(index) : -1
        if (idx < 0 || idx >= 100) return
        let state = summarySlots.get(key)
        if (!state) {
          state = initSummaryState(previous.summary)
          summarySlots.set(key, state)
        }
        const chunk = String(delta.delta)
        if (idx >= state.slots.length) {
          const oldCount = state.slots.length
          const newCount = idx + 1
          state.totalLen += (newCount > 1 ? newCount - 1 : 0) - (oldCount > 1 ? oldCount - 1 : 0)
          state.slots.length = newCount
        }
        let slot = state.slots[idx]
        if (!slot) {
          slot = { chunks: [], length: 0 }
          state.slots[idx] = slot
        }
        if (chunk.length > 0) {
          slot.chunks.push(chunk)
          slot.length += chunk.length
          state.totalLen += chunk.length
        }
        if (previous.kind !== "agentMessage" && previous.kind !== "reasoning") return
        if (string(previous.text)) return
        const prevLen = textLengths.get(key) ?? itemText(previous).length
        const need = state.totalLen - prevLen
        textLengths.set(key, state.totalLen)
        if (need <= 0) return
        const suffix = idx === state.slots.length - 1 && need === chunk.length
          ? chunk
          : summaryTail(state.slots, need)
        if (!suffix) return
        if (previous.kind === "reasoning") emit({ type: "reasoning", id: key, text: suffix })
        else emit({ type: "text", id: key, messageId: key, phase: "final", text: suffix })
        return
      }
    }
    else {
      if (previous && Number(previous.revision) >= Number(item.revision)) return
      prevChunks = outputChunks.get(key)
      outputChunks.delete(key)
      summarySlots.delete(key)
    }
    items.set(key, item)
    if (item.kind === "agentMessage" || item.kind === "reasoning") {
      const prevLen = textLengths.get(key) ?? itemText(previous).length
      let suffix: string
      if (directSuffix !== undefined) {
        suffix = directSuffix
        textLengths.set(key, prevLen + suffix.length)
      }
      else {
        const full = itemText(item)
        suffix = detachedSuffix(full, prevLen)
        textLengths.set(key, full.length)
      }
      if (!suffix) return
      if (item.kind === "reasoning") emit({ type: "reasoning", id: key, text: suffix })
      else emit({ type: "text", id: key, messageId: key, phase: "final", text: suffix })
    }
    else {
      textLengths.delete(key)
      if (item.kind === "workflow" || item.kind === "subagent") {
        hasSubagents = true
        emit({ type: "task", id: key, kind: item.kind, value: item })
      }
      else if (item.kind === "toolCall" || item.kind === "userShell") {
        const starting = !previous
        const ending = item.status !== "inProgress" && (!previous || previous.status === "inProgress")
        if (starting || ending) {
          const name = string(item.tool) ?? String(item.kind)
          const input = toolArgs(item.args ?? item.commandText)
          if (starting) emit({ type: "tool-start", id: key, name, input })
          if (ending) {
            emit({
              type: "tool-end", id: key, name, input, durationMs: count(item.durationMs),
              output: item.visibleOutput ?? item.result ?? item.text ?? item.fallbackText ?? prevChunks?.join(""),
              error: item.status === "completed" ? undefined : string(item.failureReason) ?? "Muse tool failed",
            })
          }
        }
      }
    }
  }

  const respond: Turn["respond"] = async (requestId, response) => {
    const request = requests.get(requestId)
    if (queue.done || !request) throw new Error("No matching Muse request")
    if ("approved" in response && request.approvalId) {
      const choice = choiceId(request, response.approved)
      requests.delete(requestId)
      emit({ type: "decision", id: requestId, approved: response.approved })
      await command("approval/decide", { approvalId: requestId, requirementId: request.currentRequirementId, choiceId: choice })
    }
    else if ("answers" in response && Array.isArray(request.questions)) {
      const answers = answersFor(request.questions.map(object), object(response.answers))
      requests.delete(requestId)
      emit({ type: "answered", id: requestId, answers: response.answers })
      await command("userInput/answer", { userInputId: requestId, answers })
    }
    else throw new Error("Mismatched Muse response")
  }

  function receive(frame: Frame) {
    const params = object(frame.params)
    const item = object(params.item)
    if (params.sessionId !== sessionId) return
    if (params.turnId && params.turnId !== id || item.turnId && item.turnId !== id) return
    switch (frame.method) {
      case "item/started":
      case "item/updated":
      case "item/completed":
        publish(item)
        break
      case "item/delta":
        publish(params, params)
        break
      case "approval/requested":
      case "approval/updated": {
        const id = String(params.approvalId)
        const previous = requests.get(id)
        requests.set(id, params)
        if (previous && object(previous.currentRequirementId).sourceIndex === object(params.currentRequirementId).sourceIndex) break
        if (options.approvalPolicy === "never") void respond(id, { approved: false }).catch(queue.fail)
        else emit({
          type: "approval", id, name: string(params.toolName) ?? String(object(params.subject).kind),
          input: toolArgs(params.rawArgs ?? params.subject), reason: string(object(params.subject).command),
        })
        break
      }
      case "userInput/requested": {
        const id = String(params.userInputId)
        requests.set(id, params)
        const questions = Array.isArray(params.questions) ? params.questions.map(object) : []
        emit({ type: "input", id, questions: questions.map(question => ({
          ...question, multiSelect: object(question.selection).mode === "multiple", required: true, allowCustomAnswer: true,
        })) })
        break
      }
      case "approval/resolved":
      case "userInput/settled":
        requests.delete(String(params.approvalId ?? params.userInputId))
        break
      case "session/tokenUsage":
        reportUsage(object(params.usage), count(params.promptTokens))
        break
      case "session/todoListChanged":
        emit({ type: "plan", kind: frame.method, value: params })
        break
      case "view/gap":
        queue.fail("Muse delivery gap requires session recovery")
        break
      case "turn/completed":
        if (params.turnId !== id) break
        if (params.usage) reportUsage(object(params.usage))
        emit({
          type: "terminal", usage, reason: string(object(params.error).message) ?? string(params.reason),
          outcome: params.terminal === "completed" ? "completed" : params.terminal === "cancelled" ? "aborted" : "failed",
        })
        break
    }
  }

  const handle: Turn = {
    id, events, respond,
    async steer(text) {
      if (queue.done || interrupted) return "unavailable"
      const ack = await command("turn/steer", { expectedTurnId: id, input: [{ type: "text", text }] })
      return ack.turnId === id ? "accepted" : "unavailable"
    },
    async interrupt() {
      if (queue.done || interrupted) return
      interrupted = true
      await command("turn/interrupt", { turnId: id })
    },
  }
  return { handle, queue, receive }
}
