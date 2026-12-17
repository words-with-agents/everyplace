import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord, records, reportUnknown } from "../fields.ts"
import { emptyUsage, errorObject, finish, idCore, mergeUsage, now, REDACTED_PREFIX, responseObject, responsesUsage } from "./shared.ts"

const KNOWN = new Set(["id", "type", "role", "model", "content", "stop_reason", "stop_sequence", "usage"])

export function response(payload: Payload, options: TranslateOptions = {}): Payload {
  if (payload.type === "error") {
    return responseObject({ id: `resp_${crypto.randomUUID()}`, model: undefined, createdAt: now(), status: "failed", output: [], usage: null, error: errorObject(payload.error) })
  }
  if (typeof payload.id !== "string") throw new UnsupportedFeatureError("id")
  reportUnknown(payload, KNOWN, "", options)
  if (payload.stop_sequence !== undefined && payload.stop_sequence !== null) options.onDropped?.("stop_sequence")

  const core = idCore(payload.id)
  const output: Payload[] = []
  let message: Payload | undefined
  records(payload.content ?? [], "content").forEach((block, index) => {
    const path = `content.${index}`
    if (block.type === "text") {
      if (!message) {
        message = messageItem(core, index)
        output.push(message)
      }
      if (Array.isArray(block.citations) && block.citations.length) options.onDropped?.(`${path}.citations`)
      ;(message.content as Payload[]).push(outputText(typeof block.text === "string" ? block.text : ""))
      return
    }
    message = undefined
    output.push(convertBlock(block, core, index, path))
  })

  const end = finish(payload.stop_reason, options)
  for (const item of output) item.status = "completed"
  if (end.status === "incomplete" && output.length) output.at(-1)!.status = "incomplete"
  const usage = emptyUsage()
  mergeUsage(usage, payload.usage)
  return responseObject({
    id: `resp_${core}`,
    model: payload.model,
    createdAt: now(),
    status: end.status,
    output,
    usage: responsesUsage(usage),
    incompleteDetails: end.incompleteDetails,
  })
}

function convertBlock(block: Payload, core: string, index: number, path: string): Payload {
  switch (block.type) {
    case "thinking": {
      const item = reasoningItem(core, index)
      item.summary = [{ type: "summary_text", text: typeof block.thinking === "string" ? block.thinking : "" }]
      if (typeof block.signature === "string" && block.signature) item.encrypted_content = block.signature
      return item
    }
    case "redacted_thinking": {
      if (typeof block.data !== "string") throw new UnsupportedFeatureError(`${path}.data`)
      return { ...reasoningItem(core, index), encrypted_content: REDACTED_PREFIX + block.data }
    }
    case "tool_use": {
      if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError(path)
      const item = functionCallItem(block.id, block.name)
      item.arguments = isRecord(block.input) ? JSON.stringify(block.input) : "{}"
      return item
    }
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

export function messageItem(core: string, index: number): Payload {
  return { type: "message", id: `msg_${core}_${index}`, status: "in_progress", role: "assistant", content: [] }
}

export function outputText(text: string): Payload {
  return { type: "output_text", text, annotations: [], logprobs: [] }
}

export function reasoningItem(core: string, index: number): Payload {
  return { type: "reasoning", id: `rs_${core}_${index}`, summary: [] }
}

// call_id keeps the Messages tool_use id, so the next request() sends the same
// id back and the tool_result pairs with it.
export function functionCallItem(callId: string, name: string): Payload {
  return { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: "", status: "in_progress" }
}
