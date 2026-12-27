import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { encodeBase64 } from "../fields.ts"
import { blocksToModelParts, mediaBlock, partsToBlocks } from "./parts.ts"
import { GENERATED_ID_PREFIX, isRecord, records, reportUnknown, sanitizeId, stripModelPrefix } from "./shared.ts"

const KNOWN = new Set([
  "model", "contents", "systemInstruction", "generationConfig", "tools", "toolConfig", "safetySettings", "labels",
  "serviceTier", "store", "cacheControl", "cachedContent", "continuationToken",
])
const CONFIG_KEYS = new Set([
  "maxOutputTokens", "temperature", "topP", "topK", "stopSequences", "candidateCount", "responseMimeType",
  "responseSchema", "responseJsonSchema", "_responseJsonSchema", "responseFormat", "responseModalities", "thinkingConfig",
  "seed", "presencePenalty", "frequencyPenalty", "responseLogprobs", "logprobs", "mediaResolution",
])
// Gemini can only produce these with server state or output Messages lacks.
const STATEFUL = ["cachedContent", "continuationToken"]
const OUTPUT_CONFIGS = ["speechConfig", "imageConfig", "translationConfig", "audioTranscriptionConfig", "enableAffectiveDialog", "enableEnhancedCivicAnswers"]
const ALL_CONFIG_KEYS = new Set([...CONFIG_KEYS, ...OUTPUT_CONFIGS])
const SYSTEM_INSTRUCTION_KEYS = new Set(["parts", "role"])
const CONTENT_KEYS = new Set(["role", "parts"])
const FUNCTION_RESPONSE_KEYS = new Set(["id", "name", "response", "parts", "willContinue", "scheduling"])
const DECLARATION_KEYS = new Set(["name", "description", "parameters", "parametersJsonSchema", "response", "responseJsonSchema", "behavior"])
const TOOL_CONFIG_KEYS = new Set(["functionCallingConfig", "retrievalConfig", "includeServerSideToolInvocations"])
const FUNCTION_CALLING_CONFIG_KEYS = new Set(["mode", "allowedFunctionNames"])
const THINKING_CONFIG_KEYS = new Set(["thinkingBudget", "thinkingLevel", "includeThoughts"])
const MESSAGES_REQUEST_KEYS = new Set([
  "model", "max_tokens", "messages", "system", "tools", "tool_choice", "temperature", "top_p", "top_k", "stop_sequences",
  "stream", "metadata", "output_config", "thinking", "service_tier", "container", "mcp_servers", "context_management",
])
const OUTPUT_CONFIG_KEYS = new Set(["effort", "format"])
const MESSAGE_KEYS = new Set(["role", "content"])
const MESSAGES_TOOL_KEYS = new Set(["type", "name", "description", "input_schema", "strict", "cache_control"])
const IMAGE_EXTENSIONS: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
const LEVELS: Record<string, string> = { MINIMAL: "low", LOW: "low", MEDIUM: "medium", HIGH: "high", XHIGH: "xhigh" }
// Messages needs at least 1024 thinking tokens; same table as r2m.
const BUDGETS: Record<string, number> = { low: 1024, medium: 8192, high: 24576, xhigh: 32768 }

type Role = "user" | "assistant"
interface Turn { role: Role; content: Payload[] }
interface Call { id: string; raw: string | undefined; name: string; answered: boolean }
interface CallQueue { list: Call[]; head: number }

function enqueueCall(map: Map<string, CallQueue>, key: string, entry: Call): void {
  let queue = map.get(key)
  if (!queue) {
    queue = { list: [], head: 0 }
    map.set(key, queue)
  }
  queue.list.push(entry)
}

function dequeueCall(map: Map<string, CallQueue>, key: string): Call | undefined {
  const queue = map.get(key)
  if (!queue) return undefined
  while (queue.head < queue.list.length) {
    const entry = queue.list[queue.head++]!
    if (!entry.answered) return entry
  }
  return undefined
}

/** Gemini generateContent body → Messages request. */
export function toMessagesRequest(payload: Payload, options: TranslateOptions = {}): Payload {
  reportUnknown(payload, KNOWN, "", options)
  for (const key of STATEFUL) if (payload[key] !== undefined && payload[key] !== null) throw new UnsupportedFeatureError(key)
  if (Array.isArray(payload.safetySettings) && payload.safetySettings.length) throw new UnsupportedFeatureError("safetySettings")
  for (const key of ["labels", "serviceTier", "cacheControl"]) if (payload[key] !== undefined && payload[key] !== null) options.onDropped?.(key)
  if (payload.store === true) options.onDropped?.("store")

  const config = isRecord(payload.generationConfig) ? payload.generationConfig : {}
  const out: Payload = {}
  const model = stripModelPrefix(payload.model) ?? options.model
  if (model) out.model = model
  const maxTokens = typeof config.maxOutputTokens === "number" ? config.maxOutputTokens : options.maxTokens
  // Left absent so the dispatcher can demand it where Messages is the final destination.
  if (maxTokens !== undefined) out.max_tokens = maxTokens

  const system = systemText(payload.systemInstruction, options)
  if (system !== undefined) out.system = system
  out.messages = convertContents(payload.contents, options)

  const declarations = convertTools(payload.tools, options)
  if (declarations.length) out.tools = declarations
  const choice = convertToolConfig(payload.toolConfig, declarations, options)
  if (choice) out.tool_choice = choice

  const outputConfig: Payload = {}
  const thinking = convertThinking(config.thinkingConfig, maxTokens, options, outputConfig)
  if (thinking) {
    // Forced tool use and sampling settings do not combine with thinking in Messages.
    if (choice?.type === "any" || choice?.type === "tool") throw new UnsupportedFeatureError("toolConfig.functionCallingConfig.mode")
    for (const key of ["temperature", "topP", "topK"]) if (typeof config[key] === "number") throw new UnsupportedFeatureError(`generationConfig.${key}`)
    out.thinking = thinking
  }
  convertGenerationConfig(config, out, outputConfig, options)
  if (Object.keys(outputConfig).length) out.output_config = outputConfig
  return out
}

function systemText(instruction: unknown, options: TranslateOptions): string | undefined {
  if (instruction === undefined || instruction === null) return undefined
  if (typeof instruction === "string") return instruction || undefined
  if (!isRecord(instruction)) throw new UnsupportedFeatureError("systemInstruction")
  reportUnknown(instruction, SYSTEM_INSTRUCTION_KEYS, "systemInstruction", options)
  const texts = records(instruction.parts ?? [], "systemInstruction.parts").map((part, index) => {
    if (typeof part.text !== "string" || part.thought === true) throw new UnsupportedFeatureError(`systemInstruction.parts.${index}`)
    return part.text
  })
  const text = texts.join("\n")
  return text.trim() ? text : undefined
}

function convertContents(contents: unknown, options: TranslateOptions): Turn[] {
  const items = records(contents, "contents")
  const turns: Turn[] = []
  const byRaw = new Map<string, CallQueue>()
  const byNameWithoutRaw = new Map<string, CallQueue>()
  const byName = new Map<string, CallQueue>()
  const used = new Set<string>()
  const nextSuffix = new Map<string, number>()

  const declareCall = (call: Payload, path: string): string => {
    const raw = typeof call.id === "string" && call.id ? call.id : undefined
    const base = raw ? sanitizeId(raw) : `${GENERATED_ID_PREFIX}${path.replace(/\D+/g, "_").replace(/^_|_$/g, "")}`
    let id = base
    if (used.has(id)) {
      let suffix = nextSuffix.get(base) ?? 2
      id = `${base}_${suffix}`
      while (used.has(id)) {
        suffix++
        id = `${base}_${suffix}`
      }
      nextSuffix.set(base, suffix + 1)
    }
    used.add(id)
    const entry: Call = { id, raw, name: call.name as string, answered: false }
    if (raw !== undefined) enqueueCall(byRaw, raw, entry)
    else enqueueCall(byNameWithoutRaw, entry.name, entry)
    enqueueCall(byName, entry.name, entry)
    return id
  }

  // Gemini matches a response by id when both sides have one, otherwise by
  // name in call order, so missing ids and parallel calls resolve the same way.
  const findCall = (response: Payload, path: string): Call => {
    const name = typeof response.name === "string" ? response.name : undefined
    const call = typeof response.id === "string" && response.id
      ? dequeueCall(byRaw, response.id) ?? (name !== undefined ? dequeueCall(byNameWithoutRaw, name) : undefined)
      : (name !== undefined ? dequeueCall(byName, name) : undefined)
    if (!call) throw new UnsupportedFeatureError(`${path}.${response.id ? "id" : "name"}`)
    call.answered = true
    return call
  }

  items.forEach((item, index) => {
    const path = `contents.${index}`
    reportUnknown(item, CONTENT_KEYS, path, options)
    const role: Role = item.role === "model" ? "assistant" : item.role === undefined || item.role === null || item.role === "user" || item.role === "function" ? "user" : invalidRole(path)
    const blocks = partsToBlocks(records(item.parts ?? [], `${path}.parts`), `${path}.parts`, role, {
      options,
      response: false,
      callId: declareCall,
      toolResult: (response, responsePath) => toolResult(response, responsePath, findCall, options),
    })
    const last = turns.at(-1)
    if (last?.role === role) last.content.push(...blocks)
    else if (blocks.length) turns.push({ role, content: blocks })
  })

  // Messages wants tool results before anything else in their user message.
  for (const turn of turns) {
    if (turn.role === "user") turn.content = [...turn.content.filter(isResult), ...turn.content.filter((block) => !isResult(block))]
  }
  if (!turns.length) throw new UnsupportedFeatureError("contents")
  return turns
}

function invalidRole(path: string): never {
  throw new UnsupportedFeatureError(`${path}.role`)
}

function isResult(block: Payload): boolean {
  return block.type === "tool_result"
}

function toolResult(response: Payload, path: string, findCall: (response: Payload, path: string) => Call, options: TranslateOptions): Payload {
  reportUnknown(response, FUNCTION_RESPONSE_KEYS, path, options)
  if (response.willContinue === true) throw new UnsupportedFeatureError(`${path}.willContinue`)
  if (response.scheduling !== undefined && response.scheduling !== null) options.onDropped?.(`${path}.scheduling`)
  const call = findCall(response, path)
  const body = isRecord(response.response) ? response.response : {}
  const block: Payload = { type: "tool_result", tool_use_id: call.id }
  const keys = Object.keys(body)
  let text: string
  if (keys.length === 1 && "error" in body) {
    block.is_error = true
    text = typeof body.error === "string" ? body.error : JSON.stringify(body.error)
  } else if (keys.length === 1 && ["output", "result", "content"].includes(keys[0]!) && typeof body[keys[0]!] === "string") {
    text = body[keys[0]!] as string
  } else text = keys.length ? JSON.stringify(body) : ""

  const media = response.parts === undefined || response.parts === null ? [] : records(response.parts, `${path}.parts`)
  if (!media.length) {
    if (text) block.content = text
    return block
  }
  const content: Payload[] = text ? [{ type: "text", text }] : []
  media.forEach((part, index) => {
    const attachment = mediaBlock(part, `${path}.parts.${index}`)
    if (attachment.type !== "image" && !(attachment.type === "document" && isRecord(attachment.source) && attachment.source.type === "base64")) throw new UnsupportedFeatureError(`${path}.parts.${index}`)
    content.push(attachment)
  })
  block.content = content
  return block
}

function convertTools(tools: unknown, options: TranslateOptions): Payload[] {
  if (tools === undefined || tools === null) return []
  const out: Payload[] = []
  records(tools, "tools").forEach((tool, index) => {
    const path = `tools.${index}`
    for (const key of Object.keys(tool)) {
      if (key !== "functionDeclarations" && tool[key] !== undefined && tool[key] !== null) throw new UnsupportedFeatureError(`${path}.${key}`)
    }
    records(tool.functionDeclarations ?? [], `${path}.functionDeclarations`).forEach((declaration, declarationIndex) => {
      const declarationPath = `${path}.functionDeclarations.${declarationIndex}`
      reportUnknown(declaration, DECLARATION_KEYS, declarationPath, options)
      if (typeof declaration.name !== "string" || !declaration.name) throw new UnsupportedFeatureError(`${declarationPath}.name`)
      if (declaration.behavior === "NON_BLOCKING") throw new UnsupportedFeatureError(`${declarationPath}.behavior`)
      for (const key of ["response", "responseJsonSchema"]) if (declaration[key] !== undefined) options.onDropped?.(`${declarationPath}.${key}`)
      const converted: Payload = { name: declaration.name }
      if (typeof declaration.description === "string") converted.description = declaration.description
      if (isRecord(declaration.parametersJsonSchema)) converted.input_schema = declaration.parametersJsonSchema
      else if (isRecord(declaration.parameters)) converted.input_schema = openApiToJsonSchema(declaration.parameters)
      else converted.input_schema = { type: "object", properties: {} }
      out.push(converted)
    })
  })
  return out
}

function setOwnProperty(target: Payload, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  else target[key] = value
}

/** Gemini's OpenAPI subset (`type: "STRING"`, `nullable`) → JSON Schema. */
export function openApiToJsonSchema(schema: Payload): Payload {
  const out: Payload = {}
  const keys = Object.keys(schema)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    const value = schema[key]
    switch (key) {
      case "type":
        out.type = typeof value === "string" ? value.toLowerCase() : value
        break
      case "nullable":
      case "propertyOrdering":
        break
      case "properties":
        if (isRecord(value)) {
          const props: Payload = {}
          const propKeys = Object.keys(value)
          for (let j = 0; j < propKeys.length; j++) {
            const name = propKeys[j]!
            const property = value[name]
            setOwnProperty(props, name, isRecord(property) ? openApiToJsonSchema(property) : property)
          }
          out.properties = props
        } else out.properties = value
        break
      case "items":
        out.items = isRecord(value) ? openApiToJsonSchema(value) : value
        break
      case "anyOf":
        if (Array.isArray(value)) {
          const entries: unknown[] = []
          for (let j = 0; j < value.length; j++) {
            const entry: unknown = value[j]
            entries.push(isRecord(entry) ? openApiToJsonSchema(entry) : entry)
          }
          out.anyOf = entries
        } else out.anyOf = value
        break
      case "minLength":
      case "maxLength":
      case "minItems":
      case "maxItems":
      case "minProperties":
      case "maxProperties":
        // int64 fields arrive as strings in the REST encoding.
        out[key] = typeof value === "string" ? Number(value) : value
        break
      case "example":
        out.examples = [value]
        break
      default:
        setOwnProperty(out, key, value)
    }
  }
  if (schema.nullable === true) {
    if (typeof out.type === "string") out.type = [out.type, "null"]
    else if (Array.isArray(out.anyOf)) out.anyOf.push({ type: "null" })
    else out.anyOf = [{ type: "null" }]
  }
  return out
}

function convertToolConfig(config: unknown, tools: readonly Payload[], options: TranslateOptions): Payload | undefined {
  if (!isRecord(config)) return undefined
  reportUnknown(config, TOOL_CONFIG_KEYS, "toolConfig", options)
  if (config.retrievalConfig !== undefined) options.onDropped?.("toolConfig.retrievalConfig")
  if (config.includeServerSideToolInvocations === true) options.onDropped?.("toolConfig.includeServerSideToolInvocations")
  const calling = config.functionCallingConfig
  if (!isRecord(calling)) return undefined
  reportUnknown(calling, FUNCTION_CALLING_CONFIG_KEYS, "toolConfig.functionCallingConfig", options)
  const allowed = Array.isArray(calling.allowedFunctionNames) ? calling.allowedFunctionNames.filter((name) => typeof name === "string") : []
  const allowedSet = allowed.length > 0 ? new Set(allowed) : undefined
  const restricts = allowedSet !== undefined && tools.some((tool) => !allowedSet.has(tool.name as string))
  switch (calling.mode) {
    case undefined:
    case null:
    case "MODE_UNSPECIFIED":
    case "AUTO":
      if (restricts) throw new UnsupportedFeatureError("toolConfig.functionCallingConfig.allowedFunctionNames")
      return calling.mode === "AUTO" ? { type: "auto" } : undefined
    case "VALIDATED":
      // Messages validates tool input against the schema only with strict tools.
      options.onDropped?.("toolConfig.functionCallingConfig.mode")
      if (restricts) throw new UnsupportedFeatureError("toolConfig.functionCallingConfig.allowedFunctionNames")
      return { type: "auto" }
    case "ANY":
      if (allowed.length === 1) return { type: "tool", name: allowed[0] }
      if (restricts) throw new UnsupportedFeatureError("toolConfig.functionCallingConfig.allowedFunctionNames")
      return { type: "any" }
    case "NONE":
      return { type: "none" }
    default:
      throw new UnsupportedFeatureError("toolConfig.functionCallingConfig.mode")
  }
}

function convertThinking(raw: unknown, maxTokens: number | undefined, options: TranslateOptions, outputConfig: Payload): Payload | undefined {
  if (!isRecord(raw)) return undefined
  reportUnknown(raw, THINKING_CONFIG_KEYS, "generationConfig.thinkingConfig", options)
  if (raw.includeThoughts === false && raw.thinkingBudget !== 0) throw new UnsupportedFeatureError("generationConfig.thinkingConfig.includeThoughts")
  let effort: string | undefined
  let budget: number | undefined
  if (typeof raw.thinkingLevel === "string" && raw.thinkingLevel !== "THINKING_LEVEL_UNSPECIFIED") {
    effort = LEVELS[raw.thinkingLevel]
    if (typeof effort !== "string") throw new UnsupportedFeatureError("generationConfig.thinkingConfig.thinkingLevel")
  } else if (typeof raw.thinkingBudget === "number") {
    if (raw.thinkingBudget === 0) return undefined
    // -1 asks Gemini to pick the budget itself.
    if (raw.thinkingBudget < 0) effort = "medium"
    else budget = raw.thinkingBudget
  } else if (raw.includeThoughts !== true) return undefined
  else effort = "medium"

  if (options.messagesThinking !== "manual") {
    outputConfig.effort = effort ?? effortFor(budget!)
    return { type: "adaptive" }
  }
  const wanted = Math.max(budget ?? BUDGETS[effort!]!, 1024)
  const fitted = maxTokens === undefined ? wanted : Math.min(wanted, maxTokens - 1)
  if (fitted < 1024) throw new UnsupportedFeatureError("generationConfig.thinkingConfig")
  return { type: "enabled", budget_tokens: fitted }
}

function effortFor(budget: number): string {
  if (budget <= BUDGETS.low!) return "low"
  if (budget <= BUDGETS.medium!) return "medium"
  if (budget <= BUDGETS.high!) return "high"
  return "xhigh"
}

function convertGenerationConfig(config: Payload, out: Payload, outputConfig: Payload, options: TranslateOptions): void {
  for (const key of OUTPUT_CONFIGS) if (config[key] !== undefined && config[key] !== null && config[key] !== false) throw new UnsupportedFeatureError(`generationConfig.${key}`)
  reportUnknown(config, ALL_CONFIG_KEYS, "generationConfig", options)
  if (typeof config.temperature === "number") out.temperature = config.temperature
  if (typeof config.topP === "number") out.top_p = config.topP
  if (typeof config.topK === "number") out.top_k = config.topK
  if (Array.isArray(config.stopSequences) && config.stopSequences.length) out.stop_sequences = config.stopSequences
  if (typeof config.candidateCount === "number" && config.candidateCount > 1) throw new UnsupportedFeatureError("generationConfig.candidateCount")
  if (Array.isArray(config.responseModalities) && config.responseModalities.some((modality) => modality !== "TEXT")) throw new UnsupportedFeatureError("generationConfig.responseModalities")
  if (config.responseLogprobs === true || typeof config.logprobs === "number") throw new UnsupportedFeatureError("generationConfig.responseLogprobs")
  for (const key of ["seed", "presencePenalty", "frequencyPenalty", "mediaResolution"]) if (config[key] !== undefined && config[key] !== null) options.onDropped?.(`generationConfig.${key}`)

  const schema = responseSchema(config)
  if (schema) outputConfig.format = { type: "json_schema", schema }
}

function responseSchema(config: Payload): Payload | undefined {
  const format = isRecord(config.responseFormat) && isRecord(config.responseFormat.text) ? config.responseFormat.text : undefined
  if (isRecord(config.responseFormat) && Object.keys(config.responseFormat).some((key) => key !== "text")) throw new UnsupportedFeatureError("generationConfig.responseFormat")
  const mimeType = config.responseMimeType ?? (format?.mimeType === "APPLICATION_JSON" ? "application/json" : undefined)
  const jsonSchema = config.responseJsonSchema ?? config["_responseJsonSchema"] ?? format?.schema
  if (mimeType === undefined || mimeType === "text/plain") {
    if (jsonSchema !== undefined || config.responseSchema !== undefined) throw new UnsupportedFeatureError("generationConfig.responseMimeType")
    return undefined
  }
  if (mimeType !== "application/json") throw new UnsupportedFeatureError("generationConfig.responseMimeType")
  if (isRecord(jsonSchema)) return jsonSchema
  if (isRecord(config.responseSchema)) return openApiToJsonSchema(config.responseSchema)
  // Messages has no schemaless JSON mode.
  throw new UnsupportedFeatureError("generationConfig.responseMimeType")
}

/** Messages request → Gemini generateContent body (flattened, with `model`). */
export function fromMessagesRequest(payload: Payload, options: TranslateOptions = {}): Payload {
  reportUnknown(payload, MESSAGES_REQUEST_KEYS, "", options)
  for (const key of ["container", "mcp_servers", "context_management"]) if (payload[key] !== undefined && payload[key] !== null) throw new UnsupportedFeatureError(key)
  if (isRecord(payload.metadata) && payload.metadata.user_id !== undefined) options.onDropped?.("metadata.user_id")
  if (payload.service_tier !== undefined && payload.service_tier !== null) options.onDropped?.("service_tier")

  const out: Payload = {}
  const model = typeof payload.model === "string" && payload.model ? payload.model : options.model
  if (model) out.model = model

  const system = messagesSystem(payload.system, options)
  if (system) out.systemInstruction = { parts: [{ text: system }] }
  out.contents = messagesContents(payload.messages, options)

  const tools = payload.tools === undefined || payload.tools === null ? [] : records(payload.tools, "tools")
  if (tools.length) out.tools = [{ functionDeclarations: tools.map((tool, index) => geminiDeclaration(tool, `tools.${index}`, options)) }]
  const calling = functionCallingConfig(payload.tool_choice, options)
  if (calling) out.toolConfig = { functionCallingConfig: calling }

  const config: Payload = {}
  const maxTokens = typeof payload.max_tokens === "number" ? payload.max_tokens : options.maxTokens
  if (maxTokens !== undefined) config.maxOutputTokens = maxTokens
  if (typeof payload.temperature === "number") config.temperature = payload.temperature
  if (typeof payload.top_p === "number") config.topP = payload.top_p
  if (typeof payload.top_k === "number") config.topK = payload.top_k
  if (Array.isArray(payload.stop_sequences) && payload.stop_sequences.length) config.stopSequences = payload.stop_sequences

  const outputConfig = isRecord(payload.output_config) ? payload.output_config : {}
  reportUnknown(outputConfig, OUTPUT_CONFIG_KEYS, "output_config", options)
  const thinking = thinkingConfig(payload.thinking, outputConfig.effort)
  if (thinking) config.thinkingConfig = thinking
  if (outputConfig.format !== undefined && outputConfig.format !== null) {
    const format = outputConfig.format
    if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.schema)) throw new UnsupportedFeatureError("output_config.format")
    config.responseMimeType = "application/json"
    config.responseJsonSchema = format.schema
  }
  if (Object.keys(config).length) out.generationConfig = config
  return out
}

function messagesSystem(system: unknown, options: TranslateOptions): string | undefined {
  if (system === undefined || system === null) return undefined
  if (typeof system === "string") return system || undefined
  const texts = records(system, "system").map((block, index) => {
    if (block.type !== "text" || typeof block.text !== "string") throw new UnsupportedFeatureError(`system.${index}`)
    if (block.cache_control !== undefined) options.onDropped?.(`system.${index}.cache_control`)
    return block.text
  })
  return texts.join("\n") || undefined
}

function messagesContents(messages: unknown, options: TranslateOptions): Payload[] {
  const names = new Map<string, string>()
  const contents: Payload[] = []
  records(messages, "messages").forEach((message, index) => {
    const path = `messages.${index}`
    reportUnknown(message, MESSAGE_KEYS, path, options)
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : records(message.content, `${path}.content`)
    blocks.forEach((block, blockIndex) => {
      if (block.cache_control !== undefined) options.onDropped?.(`${path}.content.${blockIndex}.cache_control`)
    })
    let parts: Payload[]
    if (message.role === "assistant") {
      for (const block of blocks) if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") names.set(block.id, block.name)
      parts = blocksToModelParts(blocks, `${path}.content`, options, "request", (id) => !id.startsWith(GENERATED_ID_PREFIX))
    } else if (message.role === "user") {
      parts = blocks.flatMap((block, blockIndex) => userPart(block, `${path}.content.${blockIndex}`, names, options))
    } else throw new UnsupportedFeatureError(`${path}.role`)
    if (parts.length) contents.push({ role: message.role === "assistant" ? "model" : "user", parts })
  })
  return contents
}

function userPart(block: Payload, path: string, names: Map<string, string>, options: TranslateOptions): Payload[] {
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") throw new UnsupportedFeatureError(`${path}.text`)
      if (Array.isArray(block.citations) && block.citations.length) options.onDropped?.(`${path}.citations`)
      return block.text ? [{ text: block.text }] : []
    case "image":
    case "document":
      return [mediaPart(block, path, options)]
    case "tool_result": {
      const id = typeof block.tool_use_id === "string" ? block.tool_use_id : ""
      const name = names.get(id)
      if (!name) throw new UnsupportedFeatureError(`${path}.tool_use_id`)
      const texts: string[] = []
      const media: Payload[] = []
      const content = typeof block.content === "string" ? [{ type: "text", text: block.content }] : block.content === undefined ? [] : records(block.content, `${path}.content`)
      content.forEach((entry, index) => {
        if (entry.type === "text" && typeof entry.text === "string") texts.push(entry.text)
        else media.push(mediaPart(entry, `${path}.content.${index}`, options))
      })
      const text = texts.join("\n")
      const response: Payload = { name, response: block.is_error === true ? { error: text } : { output: text } }
      if (!id.startsWith(GENERATED_ID_PREFIX)) response.id = id
      if (media.length) response.parts = media
      return [{ functionResponse: response }]
    }
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

function mediaPart(block: Payload, path: string, options: TranslateOptions): Payload {
  const source = isRecord(block.source) ? block.source : {}
  if (block.type !== "image" && block.type !== "document") throw new UnsupportedFeatureError(`${path}.type`)
  for (const key of ["title", "context", "citations"]) if (block[key] !== undefined && block[key] !== null) options.onDropped?.(`${path}.${key}`)
  if (source.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string") return { inlineData: { mimeType: source.media_type, data: source.data } }
  if (source.type === "text" && typeof source.data === "string") return { inlineData: { mimeType: "text/plain", data: encodeBase64(source.data) } }
  if (source.type === "url" && typeof source.url === "string") {
    const mimeType = block.type === "document" ? "application/pdf" : imageType(source.url)
    if (!mimeType) throw new UnsupportedFeatureError(`${path}.source.url`)
    return { fileData: { mimeType, fileUri: source.url } }
  }
  throw new UnsupportedFeatureError(`${path}.source`)
}

function imageType(url: string): string | undefined {
  const extension = /\.([a-z]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase()
  return extension && Object.hasOwn(IMAGE_EXTENSIONS, extension) ? IMAGE_EXTENSIONS[extension] : undefined
}

function geminiDeclaration(tool: Payload, path: string, options: TranslateOptions): Payload {
  // Server tools such as web_search carry a versioned type; custom tools may say "custom".
  if (tool.type !== undefined && tool.type !== "custom") throw new UnsupportedFeatureError(`${path}.type`)
  reportUnknown(tool, MESSAGES_TOOL_KEYS, path, options)
  if (typeof tool.name !== "string" || !tool.name) throw new UnsupportedFeatureError(`${path}.name`)
  if (tool.strict === true) options.onDropped?.(`${path}.strict`)
  if (tool.cache_control !== undefined) options.onDropped?.(`${path}.cache_control`)
  const out: Payload = { name: tool.name }
  if (typeof tool.description === "string") out.description = tool.description
  if (isRecord(tool.input_schema)) out.parametersJsonSchema = tool.input_schema
  return out
}

function functionCallingConfig(choice: unknown, options: TranslateOptions): Payload | undefined {
  if (choice === undefined || choice === null) return undefined
  if (!isRecord(choice)) throw new UnsupportedFeatureError("tool_choice")
  if (choice.disable_parallel_tool_use === true) options.onDropped?.("tool_choice.disable_parallel_tool_use")
  switch (choice.type) {
    case "auto":
      return { mode: "AUTO" }
    case "any":
      return { mode: "ANY" }
    case "none":
      return { mode: "NONE" }
    case "tool":
      if (typeof choice.name !== "string") throw new UnsupportedFeatureError("tool_choice.name")
      return { mode: "ANY", allowedFunctionNames: [choice.name] }
    default:
      throw new UnsupportedFeatureError("tool_choice.type")
  }
}

const EFFORT_LEVELS: Record<string, string> = { low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH", max: "XHIGH" }

function thinkingConfig(thinking: unknown, effort: unknown): Payload | undefined {
  const level = typeof effort === "string" && Object.hasOwn(EFFORT_LEVELS, effort) ? EFFORT_LEVELS[effort] : undefined
  if (effort !== undefined && effort !== null && !level) throw new UnsupportedFeatureError("output_config.effort")
  if (!isRecord(thinking) || thinking.type === "disabled") return level ? { thinkingLevel: level } : undefined
  if (thinking.type === "enabled") {
    if (typeof thinking.budget_tokens !== "number") throw new UnsupportedFeatureError("thinking.budget_tokens")
    return { includeThoughts: true, thinkingBudget: thinking.budget_tokens }
  }
  if (thinking.type === "adaptive") return level ? { includeThoughts: true, thinkingLevel: level } : { includeThoughts: true }
  throw new UnsupportedFeatureError("thinking.type")
}
