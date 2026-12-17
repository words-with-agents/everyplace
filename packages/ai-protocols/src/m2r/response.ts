import { UnsupportedFeatureError } from "../contract.ts"
import type { Payload, TranslateOptions } from "../contract.ts"
import { isRecord, records } from "../fields.ts"
import { errorPayload, messagesUsage, reasoningText, stopReason, text } from "./shared.ts"

/** Translates a Responses reply, or a terminal `response.*` event wrapping one, into a Messages reply. */
export function response(payload: Payload, options?: TranslateOptions): Payload {
  const reply = isRecord(payload.response) && text(payload.type).startsWith("response.") ? payload.response : payload
  if (reply.status === "failed" || reply.status === "cancelled" || isRecord(reply.error)) {
    return errorPayload(reply.error, `Responses reply ${text(reply.status) || "failed"}`)
  }

  const content: Payload[] = []
  let toolUse = false
  let refusal = false
  records(reply.output ?? [], "output").forEach((item, index) => {
    const path = `output[${index}]`
    switch (item.type) {
      case "message":
        records(item.content ?? [], "content").forEach((part, partIndex) => {
          const partPath = `${path}.content[${partIndex}]`
          if (part.type === "refusal") {
            refusal = true
            content.push({ type: "text", text: text(part.refusal) })
            return
          }
          if (part.type !== "output_text") throw new UnsupportedFeatureError(`${partPath}.type`)
          if (Array.isArray(part.annotations) && part.annotations.length > 0) options?.onDropped?.(`${partPath}.annotations`)
          content.push({ type: "text", text: text(part.text) })
        })
        break
      case "reasoning": {
        const block = reasoningBlock(item)
        if (block) content.push(block)
        break
      }
      case "function_call": {
        const input = parseArguments(item.arguments)
        if (!input) throw new UnsupportedFeatureError(`${path}.arguments`)
        toolUse = true
        content.push({ type: "tool_use", id: text(item.call_id), name: text(item.name), input })
        break
      }
      default:
        throw new UnsupportedFeatureError(`${path}.type`)
    }
  })

  return {
    id: text(reply.id),
    type: "message",
    role: "assistant",
    model: text(reply.model),
    content,
    stop_reason: stopReason(reply, toolUse, refusal),
    stop_sequence: null,
    usage: messagesUsage(reply.usage),
  }
}

/** Reasoning with readable text becomes `thinking`; opaque reasoning becomes `redacted_thinking`. */
function reasoningBlock(item: Payload): Payload | undefined {
  const thinking = reasoningText(item)
  const signature = text(item.encrypted_content)
  if (thinking) return { type: "thinking", thinking, signature }
  if (signature) return { type: "redacted_thinking", data: signature }
  return undefined
}

function parseArguments(value: unknown): Payload | undefined {
  if (value === undefined || value === "") return {}
  try {
    const parsed: unknown = JSON.parse(text(value))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}
