import { UnsupportedFeatureError, type Payload, type Protocol, type TranslateOptions } from "../contract.ts"
import { decodeBase64, isRecord, records, reportUnknown } from "../fields.ts"
import { REDACTED_PREFIX } from "./shared.ts"

const KNOWN = new Set([
  "model", "input", "instructions", "max_output_tokens", "temperature", "top_p", "stream", "tools", "tool_choice",
  "parallel_tool_calls", "reasoning", "text", "metadata", "user", "safety_identifier", "service_tier", "store",
  "include", "truncation", "previous_response_id", "conversation", "prompt", "background",
])
const MESSAGE_KEYS = new Set(["type", "role", "content", "id", "status"])
const CALL_KEYS = new Set(["type", "call_id", "name", "arguments", "id", "status"])
const OUTPUT_KEYS = new Set(["type", "call_id", "output", "id", "status"])
const REASONING_KEYS = new Set(["type", "id", "summary", "content", "encrypted_content", "status"])
const TOOL_KEYS = new Set(["type", "name", "description", "parameters", "strict"])
const REASONING_CONFIG_KEYS = new Set(["effort", "summary", "generate_summary"])
const TEXT_CONFIG_KEYS = new Set(["format", "verbosity"])
const TEXT_FORMAT_KEYS = new Set(["type", "name", "schema", "strict"])
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])
// Messages needs at least 1024 thinking tokens; the levels follow the
// effort-to-budget table of the upstream translator.
const BUDGETS: Record<string, number> = { minimal: 1024, low: 1024, medium: 8192, high: 24576, xhigh: 32768 }
// Fields that need state on an OpenAI server; translating them would lose the
// conversation they point to.
const STATEFUL = ["previous_response_id", "conversation", "prompt"]

type Role = "user" | "assistant"
interface Turn { role: Role; content: Payload[] }

export function request(payload: Payload, options: TranslateOptions = {}, target: Protocol = "messages"): Payload {
  const dropped = (path: string) => options.onDropped?.(path)
  reportUnknown(payload, KNOWN, "", options)
  for (const key of STATEFUL) if (payload[key] !== undefined && payload[key] !== null) throw new UnsupportedFeatureError(key)
  if (payload.background === true) throw new UnsupportedFeatureError("background")

  const maxTokens = typeof payload.max_output_tokens === "number" ? payload.max_output_tokens : options.maxTokens
  if (target === "messages" && maxTokens === undefined) throw new UnsupportedFeatureError("max_output_tokens")

  const out: Payload = {}
  if (payload.model !== undefined) out.model = payload.model
  if (maxTokens !== undefined) out.max_tokens = maxTokens

  const system: Payload[] = []
  if (typeof payload.instructions === "string" && payload.instructions.trim()) system.push({ type: "text", text: payload.instructions })
  const turns = convertInput(payload.input, system, options)
  if (system.length === 1) out.system = system[0]!.text
  else if (system.length > 1) out.system = system
  out.messages = turns

  const tools = payload.tools === undefined || payload.tools === null ? [] : records(payload.tools, "tools")
  if (tools.length) out.tools = tools.map((tool, index) => convertTool(tool, `tools.${index}`, options))
  const choice = convertToolChoice(payload.tool_choice)
  if (tools.length && payload.parallel_tool_calls === false) {
    if (!choice) out.tool_choice = { type: "auto", disable_parallel_tool_use: true }
    else if (choice.type !== "none") out.tool_choice = { ...choice, disable_parallel_tool_use: true }
    else out.tool_choice = choice
  } else if (choice) out.tool_choice = choice

  const outputConfig: Payload = {}
  const thinking = convertReasoning(payload.reasoning, maxTokens, options, outputConfig)
  if (thinking) {
    // Forced tool use skips thinking even on models that accept both settings.
    if (choice?.type === "any" || choice?.type === "tool") throw new UnsupportedFeatureError("tool_choice")
    if (typeof payload.temperature === "number") throw new UnsupportedFeatureError("temperature")
    if (typeof payload.top_p === "number") throw new UnsupportedFeatureError("top_p")
    out.thinking = thinking
  }
  if (typeof payload.temperature === "number") out.temperature = payload.temperature
  if (typeof payload.top_p === "number") out.top_p = payload.top_p

  const userId = payload.safety_identifier ?? payload.user
  if (typeof userId === "string" && userId) out.metadata = { user_id: userId }
  if (isRecord(payload.metadata)) for (const key of Object.keys(payload.metadata)) dropped(`metadata.${key}`)
  if (payload.service_tier === "auto") out.service_tier = "auto"
  else if (payload.service_tier === "default") out.service_tier = "standard_only"
  else if (payload.service_tier !== undefined && payload.service_tier !== null) dropped("service_tier")
  if (payload.store === true) dropped("store")
  if (payload.truncation !== undefined && payload.truncation !== null && payload.truncation !== "disabled") dropped("truncation")
  if (Array.isArray(payload.include)) {
    payload.include.forEach((entry, index) => {
      // Reasoning signatures always come back as encrypted_content.
      if (entry !== "reasoning.encrypted_content") dropped(`include.${index}`)
    })
  }

  const format = convertTextFormat(payload.text, options)
  if (format) outputConfig.format = format
  if (format || outputConfig.effort) out.output_config = outputConfig
  if (payload.stream !== undefined) out.stream = payload.stream === true
  return out
}

function convertInput(input: unknown, system: Payload[], options: TranslateOptions): Turn[] {
  if (typeof input === "string") {
    if (!input) throw new UnsupportedFeatureError("input")
    return [{ role: "user", content: [{ type: "text", text: input }] }]
  }
  const items = input === undefined || input === null ? [] : records(input, "input")
  const turns: Turn[] = []
  const ids = new ToolIds()

  let current: Turn | undefined
  let results: Payload[] = []

  // Messages requires tool results first, even when Responses interleaves them with user text.
  function finishTurn() {
    if (!current || !results.length) return
    current.content = current.content.length ? results.concat(current.content) : results
    results = []
  }

  function push(role: Role, block: Payload) {
    if (current?.role !== role) {
      finishTurn()
      current = { role, content: [] }
      turns.push(current)
    }
    if (block.type === "tool_result") results.push(block)
    else current.content.push(block)
  }

  items.forEach((item, index) => {
    const path = `input.${index}`
    const type = item.type ?? "message"
    switch (type) {
      case "message": {
        reportUnknown(item, MESSAGE_KEYS, path, options)
        const role = item.role
        if (role === "system" || role === "developer") {
          if (turns.length) throw new UnsupportedFeatureError(`${path}.role`)
          const blocks = convertContent(item.content, `${path}.content`, "user", options)
          blocks.forEach((block, partIndex) => {
            if (block.type !== "text") throw new UnsupportedFeatureError(`${path}.content.${partIndex}.type`)
            system.push(block)
          })
          return
        }
        if (role !== "user" && role !== "assistant") throw new UnsupportedFeatureError(`${path}.role`)
        for (const block of convertContent(item.content, `${path}.content`, role, options)) push(role, block)
        return
      }
      case "function_call": {
        reportUnknown(item, CALL_KEYS, path, options)
        if (typeof item.call_id !== "string" || !item.call_id) throw new UnsupportedFeatureError(`${path}.call_id`)
        if (typeof item.name !== "string" || !item.name) throw new UnsupportedFeatureError(`${path}.name`)
        push("assistant", { type: "tool_use", id: ids.declare(item.call_id), name: item.name, input: parseArguments(item.arguments, `${path}.arguments`) })
        return
      }
      case "function_call_output": {
        reportUnknown(item, OUTPUT_KEYS, path, options)
        const id = typeof item.call_id === "string" ? ids.find(item.call_id) : undefined
        if (!id) throw new UnsupportedFeatureError(`${path}.call_id`)
        const block: Payload = { type: "tool_result", tool_use_id: id }
        if (typeof item.output === "string") block.content = item.output
        else block.content = convertContent(item.output, `${path}.output`, "user", options)
        if (item.status === "incomplete") block.is_error = true
        push("user", block)
        return
      }
      case "reasoning": {
        reportUnknown(item, REASONING_KEYS, path, options)
        const block = convertReasoningItem(item)
        if (block) {
          push("assistant", block)
        } else options.onDropped?.(path)
        return
      }
      default:
        throw new UnsupportedFeatureError(`${path}.type`)
    }
  })
  finishTurn()
  if (!turns.length) throw new UnsupportedFeatureError("input")
  return turns
}

// Responses call ids may hold characters Messages rejects in tool_use ids.
// Ids are sanitized in order of first appearance, so a client that resends
// the same history gets the same ids on every turn.
class ToolIds {
  #map = new Map<string, string>()
  #used = new Set<string>()
  #nextSuffix = new Map<string, number>()

  declare(callId: string): string {
    const known = this.#map.get(callId)
    if (known) return known
    const base = callId.replace(/[^a-zA-Z0-9_-]/g, "_")
    let candidate = base
    if (this.#used.has(candidate)) {
      let suffix = this.#nextSuffix.get(base) ?? 2
      candidate = `${base}_${suffix}`
      while (this.#used.has(candidate)) {
        suffix++
        candidate = `${base}_${suffix}`
      }
      this.#nextSuffix.set(base, suffix + 1)
    }
    this.#map.set(callId, candidate)
    this.#used.add(candidate)
    return candidate
  }

  find(callId: string): string | undefined {
    return this.#map.get(callId)
  }
}

function parseArguments(raw: unknown, path: string): Payload {
  if (raw === undefined || raw === null || raw === "") return {}
  if (typeof raw !== "string") throw new UnsupportedFeatureError(path)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new UnsupportedFeatureError(path)
  }
  if (!isRecord(parsed)) throw new UnsupportedFeatureError(path)
  return parsed
}

function convertReasoningItem(item: Payload): Payload | undefined {
  const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : ""
  if (encrypted.startsWith(REDACTED_PREFIX)) {
    const data = encrypted.slice(REDACTED_PREFIX.length)
    return data ? { type: "redacted_thinking", data } : undefined
  }
  // Messages rejects thinking without the signature it issued.
  if (!encrypted) return undefined
  const text = reasoningText(item.summary, "summary_text") || reasoningText(item.content, "reasoning_text")
  return { type: "thinking", thinking: text, signature: encrypted }
}

function reasoningText(parts: unknown, type: string): string {
  if (!Array.isArray(parts)) return ""
  const texts: string[] = []
  for (const part of parts) {
    if (isRecord(part) && part.type === type && typeof part.text === "string") texts.push(part.text)
  }
  return texts.join("\n\n")
}

function convertContent(content: unknown, path: string, role: Role, options: TranslateOptions): Payload[] {
  if (typeof content === "string") {
    const block = textBlock(content, path, options)
    return block ? [block] : []
  }
  const parts = records(content, path)
  const blocks: Payload[] = []
  for (let i = 0; i < parts.length; i++) {
    const block = convertPart(parts[i], `${path}.${i}`, role, options)
    if (block) blocks.push(block)
  }
  return blocks
}

function textBlock(text: string, path: string, options: TranslateOptions): Payload | undefined {
  if (text.trim()) return { type: "text", text }
  // Messages rejects empty and whitespace-only text blocks.
  if (text) options.onDropped?.(path)
  return undefined
}

function convertPart(part: Payload, path: string, role: Role, options: TranslateOptions): Payload | undefined {
  switch (part.type) {
    case "input_text":
      return textBlock(stringField(part, "text", path), path, options)
    case "output_text":
      if (Array.isArray(part.annotations) && part.annotations.length) options.onDropped?.(`${path}.annotations`)
      return textBlock(stringField(part, "text", path), path, options)
    case "refusal":
      if (role !== "assistant") throw new UnsupportedFeatureError(`${path}.type`)
      return textBlock(stringField(part, "refusal", path), path, options)
    case "input_image":
      if (role !== "user") throw new UnsupportedFeatureError(`${path}.type`)
      return convertImage(part, path, options)
    case "input_file":
      if (role !== "user") throw new UnsupportedFeatureError(`${path}.type`)
      return convertFile(part, path)
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

function stringField(part: Payload, key: string, path: string): string {
  const value = part[key]
  if (typeof value !== "string") throw new UnsupportedFeatureError(`${path}.${key}`)
  return value
}

function parseDataUrl(value: string): { mediaType: string; data: string } | undefined {
  if (!value.startsWith("data:")) return undefined
  const semi = value.indexOf(";", 5)
  if (semi <= 5 || !value.startsWith(";base64,", semi)) return undefined
  const mediaType = value.slice(5, semi)
  if (mediaType.includes(",")) return undefined
  return { mediaType: mediaType.toLowerCase(), data: value.slice(semi + 8) }
}

function convertImage(part: Payload, path: string, options: TranslateOptions): Payload {
  if (part.file_id !== undefined && part.file_id !== null) throw new UnsupportedFeatureError(`${path}.file_id`)
  if (part.detail !== undefined && part.detail !== null && part.detail !== "auto") options.onDropped?.(`${path}.detail`)
  const url = stringField(part, "image_url", path)
  const inline = parseDataUrl(url)
  if (inline) {
    if (!IMAGE_TYPES.has(inline.mediaType)) throw new UnsupportedFeatureError(`${path}.image_url`)
    return { type: "image", source: { type: "base64", media_type: inline.mediaType, data: inline.data } }
  }
  if (!/^https?:\/\//i.test(url)) throw new UnsupportedFeatureError(`${path}.image_url`)
  return { type: "image", source: { type: "url", url } }
}

function convertFile(part: Payload, path: string): Payload {
  if (part.file_id !== undefined && part.file_id !== null) throw new UnsupportedFeatureError(`${path}.file_id`)
  const block: Payload = { type: "document" }
  if (typeof part.file_data === "string") {
    const inline = parseDataUrl(part.file_data)
    if (inline?.mediaType === "application/pdf") block.source = { type: "base64", media_type: "application/pdf", data: inline.data }
    else if (inline?.mediaType === "text/plain") block.source = { type: "text", media_type: "text/plain", data: decodeBase64(inline.data) }
    else throw new UnsupportedFeatureError(`${path}.file_data`)
  } else if (typeof part.file_url === "string" && /^https?:\/\//i.test(part.file_url)) {
    block.source = { type: "url", url: part.file_url }
  } else throw new UnsupportedFeatureError(path)
  if (typeof part.filename === "string" && part.filename) block.title = part.filename
  return block
}

function convertTool(tool: Payload, path: string, options: TranslateOptions): Payload {
  if (tool.type !== "function") throw new UnsupportedFeatureError(`${path}.type`)
  reportUnknown(tool, TOOL_KEYS, path, options)
  const out: Payload = { name: stringField(tool, "name", path) }
  if (typeof tool.description === "string") out.description = tool.description
  out.input_schema = isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} }
  if (tool.strict === true) out.strict = true
  return out
}

function convertToolChoice(choice: unknown): Payload | undefined {
  if (choice === undefined || choice === null) return undefined
  if (choice === "auto") return { type: "auto" }
  if (choice === "required") return { type: "any" }
  if (choice === "none") return { type: "none" }
  if (isRecord(choice) && choice.type === "function" && typeof choice.name === "string") return { type: "tool", name: choice.name }
  throw new UnsupportedFeatureError("tool_choice")
}

function convertReasoning(reasoning: unknown, maxTokens: number | undefined, options: TranslateOptions, outputConfig: Payload): Payload | undefined {
  if (!isRecord(reasoning)) return undefined
  reportUnknown(reasoning, REASONING_CONFIG_KEYS, "reasoning", options)
  // Messages returns its own thinking summary and has no length setting for it.
  if (reasoning.summary === "concise" || reasoning.summary === "detailed") options.onDropped?.("reasoning.summary")
  const effort = reasoning.effort
  if (effort === undefined || effort === null || effort === "none") return undefined
  const budget = typeof effort === "string" ? BUDGETS[effort] : undefined
  if (typeof budget !== "number") throw new UnsupportedFeatureError("reasoning.effort")
  if (options.messagesThinking !== "manual") {
    outputConfig.effort = effort === "minimal" ? "low" : effort
    return { type: "adaptive" }
  }
  // The budget has to stay below max_tokens and at or above 1024.
  const fitted = maxTokens === undefined ? budget : Math.min(budget, maxTokens - 1)
  if (fitted < 1024) throw new UnsupportedFeatureError("reasoning.effort")
  return { type: "enabled", budget_tokens: fitted }
}

function convertTextFormat(text: unknown, options: TranslateOptions): Payload | undefined {
  if (!isRecord(text)) return undefined
  reportUnknown(text, TEXT_CONFIG_KEYS, "text", options)
  if (text.verbosity !== undefined && text.verbosity !== null && text.verbosity !== "medium") options.onDropped?.("text.verbosity")
  const format = text.format
  if (format === undefined || format === null) return undefined
  if (!isRecord(format)) throw new UnsupportedFeatureError("text.format")
  if (format.type === "text") return undefined
  if (format.type !== "json_schema" || !isRecord(format.schema)) throw new UnsupportedFeatureError("text.format")
  reportUnknown(format, TEXT_FORMAT_KEYS, "text.format", options)
  return { type: "json_schema", schema: format.schema }
}
