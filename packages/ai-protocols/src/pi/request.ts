import { UnsupportedFeatureError, type Payload, type Protocol, type TranslateOptions } from "../contract.ts"
import { isRecord, records, reportUnknown } from "../fields.ts"
import { assistantMeta, piBlock, piUsage, text, toolUse } from "./shared.ts"

const PI_KEYS = new Set(["systemPrompt", "messages", "tools", "model", "maxTokens", "temperature"])
const PI_SYSTEM_KEYS = new Set(["role", "content", "sections", "toolsAdded", "toolsRemoved", "timestamp"])
const PI_USER_KEYS = new Set(["role", "content", "timestamp"])
// Pi keeps these on assistant messages for its own records; providers never send them.
const PI_ASSISTANT_KEYS = new Set([
  "role", "content", "api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel", "thinkingLevel",
  "diagnostics", "usage", "stopReason", "errorMessage", "rawStopReason", "endTurn", "timestamp", "durationMs",
])
const PI_RESULT_KEYS = new Set(["role", "toolCallId", "toolName", "content", "details", "usage", "nestedCalls", "isError", "timestamp", "durationMs"])
const PI_TOOL_KEYS = new Set(["name", "description", "parameters", "constrainedSampling"])

const MESSAGES_KEYS = new Set([
  "model", "max_tokens", "messages", "system", "tools", "tool_choice", "temperature", "stream",
  "top_p", "top_k", "stop_sequences", "metadata", "output_config", "thinking",
])
const MESSAGE_KEYS = new Set(["role", "content"])
const MESSAGES_TOOL_KEYS = new Set(["name", "description", "input_schema", "strict", "cache_control", "type"])

type Role = "user" | "assistant"
interface Turn { role: Role, content: Payload[] }

/** Pi request to a Messages request. `max_tokens` stays absent when neither the request nor `options.maxTokens` sets it. */
export function toMessagesRequest(payload: Payload, options: TranslateOptions = {}, target: Protocol = "messages"): Payload {
  reportUnknown(payload, PI_KEYS, "", options)
  const out: Payload = {}
  const model = typeof payload.model === "string" ? payload.model : options.model
  if (model !== undefined) out.model = model
  const maxTokens = typeof payload.maxTokens === "number" ? payload.maxTokens : options.maxTokens
  if (maxTokens !== undefined) out.max_tokens = maxTokens

  const system = new SystemState()
  // `systemPrompt` and `tools` are Pi's shorthand for a leading system message.
  if (typeof payload.systemPrompt === "string") system.apply({ content: payload.systemPrompt }, "systemPrompt", options)
  if (payload.tools !== undefined && payload.tools !== null) system.addTools(payload.tools, "tools", options)

  const turns: Turn[] = []
  let current: Turn | undefined
  let results: Payload[] = []

  // Messages requires tool results first, even when Pi interleaves them with user messages.
  const finishTurn = () => {
    if (!current || !results.length) return
    current.content = current.content.length ? results.concat(current.content) : results
    results = []
  }

  const push = (role: Role, blocks: Payload[]) => {
    if (!blocks.length) return
    if (current?.role !== role) {
      finishTurn()
      current = { role, content: [] }
      turns.push(current)
    }
    if (blocks[0]!.type === "tool_result") {
      for (let i = 0; i < blocks.length; i++) results.push(blocks[i]!)
    } else {
      for (let i = 0; i < blocks.length; i++) current.content.push(blocks[i]!)
    }
  }

  records(payload.messages ?? [], "messages").forEach((message, index) => {
    const path = `messages.${index}`
    switch (message.role) {
      // Messages has no system turns, so later system messages are replayed into the
      // system prompt and tool list, as Pi does for providers without them.
      case "system":
        reportUnknown(message, PI_SYSTEM_KEYS, path, options)
        system.apply(message, path, options)
        break
      case "user":
        reportUnknown(message, PI_USER_KEYS, path, options)
        push("user", userContent(message.content, `${path}.content`, options))
        break
      case "assistant":
        reportUnknown(message, PI_ASSISTANT_KEYS, path, options)
        // Pi providers skip failed and aborted replies when they replay a transcript.
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          options.onDropped?.(path)
          break
        }
        if (message.deferred !== undefined) throw new UnsupportedFeatureError(`${path}.deferred`)
        push("assistant", records(message.content, `${path}.content`).flatMap((block, blockIndex) => assistantBlock(block, `${path}.content.${blockIndex}`, options, target)))
        break
      case "toolResult":
        reportUnknown(message, PI_RESULT_KEYS, path, options)
        push("user", [toolResult(message, path, options)])
        break
      default:
        throw new UnsupportedFeatureError(`${path}.role`)
    }
  })
  finishTurn()

  const prompt = system.prompt()
  if (prompt) out.system = prompt
  out.messages = turns
  const tools = system.tools()
  if (tools.length) out.tools = tools
  if (typeof payload.temperature === "number") out.temperature = payload.temperature
  return out
}

class SystemState {
  #content: string[] = []
  #sections = new Map<string, string>()
  #tools = new Map<string, Payload>()

  apply(message: Payload, path: string, options: TranslateOptions): void {
    const content = typeof message.content === "string"
      ? message.content
      : records(message.content ?? [], `${path}.content`).map((block, index) => {
          if (block.type !== "text") throw new UnsupportedFeatureError(`${path}.content.${index}.type`)
          if (block.textSignature !== undefined) options.onDropped?.(`${path}.content.${index}.textSignature`)
          return text(block.text)
        }).join("\n\n")
    if (content.trim()) this.#content.push(content)
    if (isRecord(message.sections)) {
      for (const [name, section] of Object.entries(message.sections)) {
        if (typeof section === "string") this.#sections.set(name, section)
        else if (section === null) this.#sections.delete(name)
        else throw new UnsupportedFeatureError(`${path}.sections.${name}`)
      }
    }
    if (message.toolsAdded !== undefined) this.addTools(message.toolsAdded, `${path}.toolsAdded`, options)
    if (message.toolsRemoved !== undefined) {
      records(message.toolsRemoved, `${path}.toolsRemoved`).forEach(tool => this.#tools.delete(text(tool.name)))
    }
  }

  addTools(value: unknown, path: string, options: TranslateOptions): void {
    records(value, path).forEach((tool, index) => {
      const converted = messagesTool(tool, `${path}.${index}`, options)
      // A redefinition replaces the tool but keeps its place in the list.
      this.#tools.set(converted.name as string, converted)
    })
  }

  // Sections follow the instructions verbatim, in declaration order.
  prompt(): string {
    return [...this.#content, ...this.#sections.values()].join("\n\n")
  }

  tools(): Payload[] {
    return [...this.#tools.values()]
  }
}

function messagesTool(tool: Payload, path: string, options: TranslateOptions): Payload {
  if (typeof tool.name !== "string") throw new UnsupportedFeatureError(`${path}.name`)
  reportUnknown(tool, PI_TOOL_KEYS, path, options)
  const out: Payload = { name: tool.name }
  if (typeof tool.description === "string" && tool.description) out.description = tool.description
  out.input_schema = isRecord(tool.parameters) ? tool.parameters : { type: "object", properties: {} }
  const sampling = tool.constrainedSampling
  if (isRecord(sampling)) {
    if (sampling.type === "json_schema") out.strict = true
    else options.onDropped?.(`${path}.constrainedSampling`)
  }
  return out
}

function userContent(content: unknown, path: string, options: TranslateOptions): Payload[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  return records(content, path).map((block, index) => userBlock(block, `${path}.${index}`, options))
}

function userBlock(block: Payload, path: string, options: TranslateOptions): Payload {
  switch (block.type) {
    case "text":
      if (block.textSignature !== undefined) options.onDropped?.(`${path}.textSignature`)
      return { type: "text", text: text(block.text) }
    case "image":
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") throw new UnsupportedFeatureError(path)
      return { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

function assistantBlock(block: Payload, path: string, options: TranslateOptions, target: Protocol): Payload[] {
  switch (block.type) {
    case "text":
      if (block.textSignature !== undefined) options.onDropped?.(`${path}.textSignature`)
      // Messages rejects empty text blocks.
      return text(block.text) ? [{ type: "text", text: text(block.text) }] : []
    case "thinking":
      if (block.redacted === true) return [{ type: "redacted_thinking", data: text(block.thinkingSignature) }]
      // Messages only accepts thinking it signed; unsigned thinking from another provider cannot go back.
      if (!text(block.thinkingSignature)) {
        options.onDropped?.(path)
        return []
      }
      return [{ type: "thinking", thinking: text(block.thinking), signature: text(block.thinkingSignature) }]
    case "toolCall":
      if (target === "gemini" && typeof block.thoughtSignature === "string") {
        // Gemini reattaches an empty signed block to the following function call.
        const { thoughtSignature, ...call } = block
        return [{ type: "thinking", thinking: "", signature: thoughtSignature }, toolUse(call, path, options)]
      }
      return [toolUse(block, path, options)]
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

function toolResult(message: Payload, path: string, options: TranslateOptions): Payload {
  if (typeof message.toolCallId !== "string") throw new UnsupportedFeatureError(`${path}.toolCallId`)
  const content = userContent(message.content ?? [], `${path}.content`, options)
  const out: Payload = { type: "tool_result", tool_use_id: message.toolCallId }
  if (content.length) out.content = content
  if (message.isError === true) out.is_error = true
  return out
}

/** Messages request to a Pi request. */
export function fromMessagesRequest(payload: Payload, options: TranslateOptions = {}): Payload {
  reportUnknown(payload, MESSAGES_KEYS, "", options)
  const out: Payload = {}
  const model = typeof payload.model === "string" ? payload.model : options.model
  if (model !== undefined) out.model = model
  const maxTokens = typeof payload.max_tokens === "number" ? payload.max_tokens : options.maxTokens
  if (maxTokens !== undefined) out.maxTokens = maxTokens

  const system = messagesSystem(payload.system, options)
  if (system) out.systemPrompt = system

  const tools = payload.tools === undefined || payload.tools === null ? [] : records(payload.tools, "tools")
  if (tools.length) out.tools = tools.map((tool, index) => piTool(tool, `tools.${index}`, options))
  toolChoice(payload.tool_choice, options)

  const timestamp = Date.now()
  const names = new Map<string, string>()
  const messages: Payload[] = []
  records(payload.messages ?? [], "messages").forEach((message, index) => {
    const path = `messages.${index}`
    reportUnknown(message, MESSAGE_KEYS, path, options)
    const blocks = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : records(message.content, `${path}.content`)
    if (message.role === "assistant") messages.push(piAssistant(blocks, path, names, model, timestamp, options))
    else if (message.role === "user") messages.push(...piUser(blocks, path, names, timestamp, options))
    else throw new UnsupportedFeatureError(`${path}.role`)
  })
  out.messages = messages
  if (typeof payload.temperature === "number") out.temperature = payload.temperature
  // Pi takes reasoning and sampling settings as stream options, not in the context.
  for (const key of ["top_p", "top_k", "stop_sequences", "metadata", "output_config"]) {
    if (payload[key] !== undefined && payload[key] !== null) options.onDropped?.(key)
  }
  if (isRecord(payload.thinking) && payload.thinking.type !== "disabled") options.onDropped?.("thinking")
  return out
}

function messagesSystem(system: unknown, options: TranslateOptions): string {
  if (system === undefined || system === null) return ""
  if (typeof system === "string") return system
  return records(system, "system").map((block, index) => {
    if (block.type !== "text") throw new UnsupportedFeatureError(`system.${index}.type`)
    dropCache(block, `system.${index}`, options)
    return text(block.text)
  }).join("\n\n")
}

function piTool(tool: Payload, path: string, options: TranslateOptions): Payload {
  // Server tools (web search, code execution...) run on Anthropic's side.
  if (tool.type !== undefined && tool.type !== "custom") throw new UnsupportedFeatureError(`${path}.type`)
  if (typeof tool.name !== "string") throw new UnsupportedFeatureError(`${path}.name`)
  reportUnknown(tool, MESSAGES_TOOL_KEYS, path, options)
  dropCache(tool, path, options)
  const out: Payload = { name: tool.name, description: text(tool.description), parameters: isRecord(tool.input_schema) ? tool.input_schema : { type: "object", properties: {} } }
  if (tool.strict === true) out.constrainedSampling = { type: "json_schema", strict: "require" }
  return out
}

// A Pi context has no tool choice; only the default `auto` carries over.
function toolChoice(choice: unknown, options: TranslateOptions): void {
  if (choice === undefined || choice === null) return
  if (!isRecord(choice) || choice.type !== "auto") throw new UnsupportedFeatureError("tool_choice")
  if (choice.disable_parallel_tool_use === true) options.onDropped?.("tool_choice.disable_parallel_tool_use")
}

function piUser(blocks: readonly Payload[], path: string, names: ReadonlyMap<string, string>, timestamp: number, options: TranslateOptions): Payload[] {
  const out: Payload[] = []
  const content: Payload[] = []
  blocks.forEach((block, index) => {
    const blockPath = `${path}.content.${index}`
    if (block.type !== "tool_result") {
      content.push(piInput(block, blockPath, options))
      return
    }
    if (typeof block.tool_use_id !== "string") throw new UnsupportedFeatureError(`${blockPath}.tool_use_id`)
    dropCache(block, blockPath, options)
    const result = typeof block.content === "string"
      ? [{ type: "text", text: block.content }]
      : records(block.content ?? [], `${blockPath}.content`).map((part, partIndex) => piInput(part, `${blockPath}.content.${partIndex}`, options))
    out.push({
      role: "toolResult",
      toolCallId: block.tool_use_id,
      toolName: names.get(block.tool_use_id) ?? "",
      content: result,
      isError: block.is_error === true,
      timestamp,
    })
  })
  if (content.length) out.push({ role: "user", content, timestamp })
  return out
}

function piInput(block: Payload, path: string, options: TranslateOptions): Payload {
  dropCache(block, path, options)
  switch (block.type) {
    case "text":
      if (Array.isArray(block.citations) && block.citations.length) options.onDropped?.(`${path}.citations`)
      return { type: "text", text: text(block.text) }
    case "image": {
      const source = isRecord(block.source) ? block.source : {}
      // Pi images carry their bytes; it cannot fetch a URL.
      if (source.type !== "base64" || typeof source.data !== "string" || typeof source.media_type !== "string") throw new UnsupportedFeatureError(`${path}.source`)
      return { type: "image", data: source.data, mimeType: source.media_type }
    }
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

function piAssistant(blocks: readonly Payload[], path: string, names: Map<string, string>, model: string | undefined, timestamp: number, options: TranslateOptions): Payload {
  let toolCalls = false
  const content = blocks.map((block, index) => {
    const blockPath = `${path}.content.${index}`
    dropCache(block, blockPath, options)
    const converted = piBlock(block, blockPath, options)
    if (converted.type === "toolCall") {
      names.set(converted.id as string, converted.name as string)
      toolCalls = true
    }
    return converted
  })
  return {
    role: "assistant",
    content,
    ...assistantMeta(model, options),
    usage: piUsage(undefined),
    stopReason: toolCalls ? "toolUse" : "stop",
    timestamp,
  }
}

function dropCache(block: Payload, path: string, options: TranslateOptions): void {
  if (block.cache_control !== undefined && block.cache_control !== null) options.onDropped?.(`${path}.cache_control`)
}
