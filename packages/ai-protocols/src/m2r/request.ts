import { UnsupportedFeatureError } from "../contract.ts"
import type { Payload, TranslateOptions } from "../contract.ts"
import { reportUnknown, isRecord } from "../fields.ts"
import { text } from "./shared.ts"

type Options = TranslateOptions | undefined

/** Translates a Messages request body into a Responses request body. */
export function request(payload: Payload, options?: TranslateOptions): Payload {
  const out: Payload = {}
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue
    switch (key) {
      case "model":
      case "stream":
      case "temperature":
      case "top_p":
      case "metadata":
        out[key] = value
        break
      case "max_tokens":
        out.max_output_tokens = value
        break
      case "service_tier":
        out.service_tier = value === "standard_only" ? "default" : value
        break
      case "stop_sequences":
        if (!Array.isArray(value) || value.length > 0) throw new UnsupportedFeatureError(key)
        break
      case "system":
        out.instructions = system(value, options)
        break
      case "messages":
        out.input = input(value, options)
        break
      case "tools":
        out.tools = tools(value, options)
        break
      case "tool_choice":
        Object.assign(out, toolChoice(value, options))
        break
      case "output_config":
      case "output_format":
      case "thinking":
        break
      case "container":
      case "context_management":
      case "mcp_servers":
        throw new UnsupportedFeatureError(key)
      default:
        options?.onDropped?.(key)
    }
  }
  if (out.max_output_tokens === undefined && options?.maxTokens !== undefined) out.max_output_tokens = options.maxTokens

  const config = isRecord(payload.output_config) ? payload.output_config : {}
  reportUnknown(config, ["effort", "format"], "output_config", options)
  const format = config.format ?? payload.output_format
  if (format !== undefined) out.text = { format: textFormat(format, config.format === undefined ? "output_format" : "output_config.format") }
  Object.assign(out, reasoning(payload.thinking, config.effort, options))
  return out
}

function system(value: unknown, options: Options): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) throw new UnsupportedFeatureError("system")
  return value.map((block, index) => {
    const path = `system[${index}]`
    if (!isRecord(block) || block.type !== "text") throw new UnsupportedFeatureError(`${path}.type`)
    reportUnknown(block, ["type", "text"], path, options)
    return text(block.text)
  }).join("\n\n")
}

function input(value: unknown, options: Options): Payload[] {
  if (!Array.isArray(value)) throw new UnsupportedFeatureError("messages")
  const items: Payload[] = []
  value.forEach((message, index) => {
    const path = `messages[${index}]`
    if (!isRecord(message)) throw new UnsupportedFeatureError(path)
    const role = message.role
    if (role !== "user" && role !== "assistant") throw new UnsupportedFeatureError(`${path}.role`)
    reportUnknown(message, ["role", "content"], path, options)
    const textType = role === "user" ? "input_text" : "output_text"
    if (typeof message.content === "string") {
      items.push({ type: "message", role, content: [{ type: textType, text: message.content }] })
      return
    }
    if (!Array.isArray(message.content)) throw new UnsupportedFeatureError(`${path}.content`)

    const parts: Payload[] = []
    const flush = () => {
      if (parts.length > 0) items.push({ type: "message", role, content: parts.splice(0) })
    }
    message.content.forEach((block, blockIndex) => {
      const blockPath = `${path}.content[${blockIndex}]`
      if (!isRecord(block)) throw new UnsupportedFeatureError(blockPath)
      const kind = `${role}:${String(block.type)}`
      switch (kind) {
        case "user:text":
        case "assistant:text":
          reportUnknown(block, ["type", "text"], blockPath, options)
          parts.push({ type: textType, text: text(block.text) })
          break
        case "user:image":
          reportUnknown(block, ["type", "source"], blockPath, options)
          parts.push(image(block.source, blockPath))
          break
        case "user:document":
          parts.push(document(block, blockPath, options))
          break
        case "user:tool_result":
          flush()
          items.push(toolResult(block, blockPath, options))
          break
        case "assistant:tool_use":
          flush()
          reportUnknown(block, ["type", "id", "name", "input"], blockPath, options)
          items.push({ type: "function_call", call_id: text(block.id), name: text(block.name), arguments: JSON.stringify(block.input ?? {}) })
          break
        case "assistant:thinking":
          flush()
          reportUnknown(block, ["type", "thinking", "signature"], blockPath, options)
          // Responses only replays reasoning through `encrypted_content`; text without it cannot be sent back.
          if (text(block.signature)) {
            items.push({ type: "reasoning", summary: [{ type: "summary_text", text: text(block.thinking) }], encrypted_content: block.signature })
          } else {
            options?.onDropped?.(blockPath)
          }
          break
        case "assistant:redacted_thinking":
          flush()
          reportUnknown(block, ["type", "data"], blockPath, options)
          items.push({ type: "reasoning", summary: [], encrypted_content: text(block.data) })
          break
        default:
          throw new UnsupportedFeatureError(`${blockPath}.type`)
      }
    })
    flush()
  })
  return items
}

function image(source: unknown, path: string): Payload {
  const sourcePath = `${path}.source`
  if (!isRecord(source)) throw new UnsupportedFeatureError(sourcePath)
  if (source.type === "base64") return { type: "input_image", image_url: `data:${text(source.media_type)};base64,${text(source.data)}`, detail: "auto" }
  if (source.type === "url") return { type: "input_image", image_url: text(source.url), detail: "auto" }
  throw new UnsupportedFeatureError(`${sourcePath}.type`)
}

function document(block: Payload, path: string, options: Options): Payload {
  if (block.context !== undefined) throw new UnsupportedFeatureError(`${path}.context`)
  reportUnknown(block, ["type", "source", "title"], path, options)
  const source = isRecord(block.source) ? block.source : {}
  const title = text(block.title)
  if (source.type === "base64") {
    return { type: "input_file", filename: title || "document.pdf", file_data: `data:${text(source.media_type)};base64,${text(source.data)}` }
  }
  if (source.type === "url") return { type: "input_file", file_url: text(source.url), ...(title ? { filename: title } : {}) }
  if (source.type === "text") return { type: "input_text", text: text(source.data) }
  throw new UnsupportedFeatureError(`${path}.source.type`)
}

function toolResult(block: Payload, path: string, options: Options): Payload {
  reportUnknown(block, ["type", "tool_use_id", "content", "is_error"], path, options)
  // Responses has no error flag on tool output; the content still reaches the model.
  if (block.is_error === true) options?.onDropped?.(`${path}.is_error`)
  const result: Payload = { type: "function_call_output", call_id: text(block.tool_use_id), output: "" }
  if (typeof block.content === "string") result.output = block.content
  else if (Array.isArray(block.content)) {
    result.output = block.content.map((part, index) => {
      const partPath = `${path}.content[${index}]`
      if (!isRecord(part)) throw new UnsupportedFeatureError(partPath)
      if (part.type === "text") {
        reportUnknown(part, ["type", "text"], partPath, options)
        return { type: "input_text", text: text(part.text) }
      }
      if (part.type === "image") {
        reportUnknown(part, ["type", "source"], partPath, options)
        return image(part.source, partPath)
      }
      if (part.type === "document") return document(part, partPath, options)
      throw new UnsupportedFeatureError(`${partPath}.type`)
    })
  } else if (block.content !== undefined) throw new UnsupportedFeatureError(`${path}.content`)
  return result
}

function tools(value: unknown, options: Options): Payload[] {
  if (!Array.isArray(value)) throw new UnsupportedFeatureError("tools")
  return value.map((tool, index) => {
    const path = `tools[${index}]`
    if (!isRecord(tool)) throw new UnsupportedFeatureError(path)
    if (tool.type !== undefined && tool.type !== "custom") throw new UnsupportedFeatureError(`${path}.type`)
    if (tool.defer_loading === true) throw new UnsupportedFeatureError(`${path}.defer_loading`)
    reportUnknown(tool, ["type", "name", "description", "input_schema", "strict", "defer_loading"], path, options)
    const out: Payload = { type: "function", name: text(tool.name) }
    if (tool.description !== undefined) out.description = tool.description
    out.parameters = tool.input_schema ?? { type: "object", properties: {} }
    // Responses enforces strict schemas by default; Messages only does when asked.
    out.strict = tool.strict === true
    return out
  })
}

function toolChoice(value: unknown, options: Options): Payload {
  if (!isRecord(value)) throw new UnsupportedFeatureError("tool_choice")
  reportUnknown(value, ["type", "name", "disable_parallel_tool_use"], "tool_choice", options)
  const out: Payload = {}
  if (value.type === "auto") out.tool_choice = "auto"
  else if (value.type === "any") out.tool_choice = "required"
  else if (value.type === "none") out.tool_choice = "none"
  else if (value.type === "tool") out.tool_choice = { type: "function", name: text(value.name) }
  else throw new UnsupportedFeatureError("tool_choice.type")
  if (typeof value.disable_parallel_tool_use === "boolean") out.parallel_tool_calls = !value.disable_parallel_tool_use
  return out
}

const efforts: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" }

function reasoning(thinking: unknown, effort: unknown, options: Options): Payload {
  let mapped: string | undefined
  if (effort !== undefined) {
    mapped = typeof effort === "string" ? efforts[effort] : undefined
    if (typeof mapped !== "string") throw new UnsupportedFeatureError("output_config.effort")
  }
  if (thinking === undefined || (isRecord(thinking) && thinking.type === "disabled")) {
    return mapped ? { reasoning: { effort: mapped } } : {}
  }
  if (!isRecord(thinking)) throw new UnsupportedFeatureError("thinking")
  reportUnknown(thinking, ["type", "budget_tokens", "display"], "thinking", options)
  if (thinking.type === "enabled") mapped ??= budgetEffort(thinking.budget_tokens)
  else if (thinking.type !== "adaptive") throw new UnsupportedFeatureError("thinking.type")
  const config: Payload = mapped ? { effort: mapped } : {}
  if (thinking.display !== "omitted") config.summary = "auto"
  // Thinking signatures carry the encrypted reasoning back on the next turn.
  return { reasoning: config, include: ["reasoning.encrypted_content"] }
}

function budgetEffort(budget: unknown): string {
  const tokens = typeof budget === "number" ? budget : 0
  if (tokens < 4096) return "low"
  if (tokens < 16384) return "medium"
  return "high"
}

function textFormat(format: unknown, path: string): Payload {
  if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.schema)) throw new UnsupportedFeatureError(`${path}.type`)
  return { type: "json_schema", name: "output", schema: format.schema, strict: strictSchema(format.schema) }
}

/** Responses strict mode needs every property required and no extra properties, which Messages does not demand. */
function strictSchema(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(strictSchema)
  if (!isRecord(schema)) return true
  if (isRecord(schema.properties)) {
    if (schema.additionalProperties !== false) return false
    const keys = Object.keys(schema.properties)
    if (keys.length > 0) {
      if (!Array.isArray(schema.required)) return false
      const required = new Set(schema.required)
      for (const key of keys) {
        if (!required.has(key)) return false
      }
    }
  }
  return Object.values(schema).every(strictSchema)
}
