import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"
import type { PiJsonObject, PiStopReason, PiUsage } from "./types.ts"

export function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

export function piUsage(raw: unknown): PiUsage {
  const usage: PiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  mergeUsage(usage, raw)
  return usage
}

// Pi counts cache reads and writes apart from `input`, as Messages does, and
// Messages repeats usage cumulatively, so later values replace earlier ones.
export function mergeUsage(usage: PiUsage, raw: unknown): void {
  if (!isRecord(raw)) return
  if (typeof raw.input_tokens === "number") usage.input = raw.input_tokens
  if (typeof raw.output_tokens === "number") usage.output = raw.output_tokens
  if (typeof raw.cache_read_input_tokens === "number") usage.cacheRead = raw.cache_read_input_tokens
  if (typeof raw.cache_creation_input_tokens === "number") usage.cacheWrite = raw.cache_creation_input_tokens
  usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite
}

export function messagesUsage(raw: unknown): Payload {
  const usage = isRecord(raw) ? raw : {}
  const out: Payload = { input_tokens: count(usage.input), output_tokens: count(usage.output) }
  if (count(usage.cacheRead)) out.cache_read_input_tokens = count(usage.cacheRead)
  if (count(usage.cacheWrite)) out.cache_creation_input_tokens = count(usage.cacheWrite)
  return out
}

const MESSAGES_STOP = new Set(["end_turn", "max_tokens", "stop_sequence", "tool_use", "refusal", "model_context_window_exceeded"])

/** Pi stop reason to Messages. A raw Messages reason that agrees with Pi's wins, so `stop_sequence` and `refusal` survive a round trip. */
export function messagesStopReason(reason: unknown, raw: unknown): string {
  if (typeof raw === "string" && MESSAGES_STOP.has(raw) && piStop(raw).reason === reason) return raw
  switch (reason) {
    case "stop": return "end_turn"
    case "length": return "max_tokens"
    case "toolUse": return "tool_use"
    // A deferred reply has no Messages counterpart; error and aborted replies become error payloads first.
    default: throw new UnsupportedFeatureError("stopReason")
  }
}

export interface PiStop {
  reason: PiStopReason
  error?: string
}

export function piStop(reason: unknown): PiStop {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case null:
    case undefined:
      return { reason: "stop" }
    case "max_tokens":
    case "model_context_window_exceeded":
      return { reason: "length" }
    case "tool_use":
      return { reason: "toolUse" }
    case "refusal":
      return { reason: "error", error: "The model refused to answer" }
    default:
      // pause_turn only follows server tools, which request translation rejects.
      throw new UnsupportedFeatureError("stop_reason")
  }
}

export function errorPayload(message: unknown, fallback: string): Payload {
  return { type: "error", error: { type: "api_error", message: text(message) || fallback } }
}

export function messagesId(id: unknown): string {
  return typeof id === "string" && id ? id : `msg_${crypto.randomUUID().replaceAll("-", "")}`
}

/** Pi content block to a Messages response block. Unsigned thinking keeps an empty signature. */
export function messagesBlock(block: Payload, path: string, options: TranslateOptions): Payload {
  switch (block.type) {
    case "text":
      if (block.textSignature !== undefined) options.onDropped?.(`${path}.textSignature`)
      return { type: "text", text: text(block.text) }
    case "thinking":
      if (block.redacted === true) return { type: "redacted_thinking", data: text(block.thinkingSignature) }
      return { type: "thinking", thinking: text(block.thinking), signature: text(block.thinkingSignature) }
    case "toolCall":
      return toolUse(block, path, options)
    default:
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}

export function toolUse(block: Payload, path: string, options: TranslateOptions): Payload {
  if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError(path)
  if (block.argumentsError !== undefined) throw new UnsupportedFeatureError(`${path}.argumentsError`)
  for (const key of ["thoughtSignature", "namespace"]) {
    if (block[key] !== undefined) options.onDropped?.(`${path}.${key}`)
  }
  return { type: "tool_use", id: block.id, name: block.name, input: isRecord(block.arguments) ? block.arguments : {} }
}

/** Parses complete tool arguments the way Pi does: anything but a JSON object becomes `{}` plus `argumentsError`. */
export function finalArguments(source: string): { arguments: PiJsonObject, argumentsError?: string } {
  if (!source.trim()) return { arguments: {} }
  try {
    const value: unknown = JSON.parse(source)
    if (isRecord(value)) return { arguments: value as PiJsonObject }
  } catch {
    // Reported below with the text the model sent.
  }
  return { arguments: {}, argumentsError: `Tool arguments are not a JSON object: ${source}` }
}

/**
 * Incremental parser for streamed JSON tool arguments. Lexer state advances
 * only over new delta bytes, and parsing runs on demand with fallback caching.
 */
export class PartialArguments {
  #source = ""
  #chunks: string[] = []
  #pending: string[] = []
  #length = 0
  #stack: string[] = []
  // Last position where the text can be cut and still parse once brackets close.
  #cut = 0
  #inString = false
  #escaped = false
  #expectingKey = false
  #lastNonWs = 0
  #dirty = false
  #cached: PiJsonObject = {}
  #lastCut = -1
  #lastCutSuffix = ""
  #lastCutValue: PiJsonObject = {}

  get source(): string {
    if (this.#chunks.length) {
      this.#source += this.#chunks.join("")
      this.#chunks.length = 0
    }
    return this.#pending.length ? this.#source + this.#pending.join("") : this.#source
  }

  push(delta: string): void {
    if (!delta) return
    this.#pending.push(delta)
    this.#dirty = true
  }

  parse(): PiJsonObject {
    if (!this.#dirty) return this.#cached
    this.#dirty = false
    for (let p = 0; p < this.#pending.length; p++) {
      const chunk = this.#pending[p]!
      const base = this.#length
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i)
        if (this.#inString) {
          if (this.#escaped) this.#escaped = false
          else if (code === 92 /* \ */) this.#escaped = true
          else if (code === 34 /* " */) this.#inString = false
          continue
        }
        if (code === 34 /* " */) {
          this.#inString = true
          this.#lastNonWs = 34
        } else if (code === 123 /* { */) {
          this.#stack.push("}")
          this.#cut = base + i + 1
          this.#lastNonWs = 123
          this.#expectingKey = true
        } else if (code === 91 /* [ */) {
          this.#stack.push("]")
          this.#cut = base + i + 1
          this.#lastNonWs = 91
          this.#expectingKey = false
        } else if (code === 125 /* } */ || code === 93 /* ] */) {
          this.#stack.pop()
          this.#cut = base + i + 1
          this.#lastNonWs = code
          this.#expectingKey = false
        } else if (code === 44 /* , */) {
          this.#cut = base + i
          this.#lastNonWs = 44
          this.#expectingKey = this.#stack[this.#stack.length - 1] === "}"
        } else if (code === 58 /* : */) {
          this.#lastNonWs = 58
          this.#expectingKey = false
        } else if (code > 32) {
          this.#lastNonWs = code
        }
      }
      this.#length = base + chunk.length
      this.#chunks.push(chunk)
    }
    this.#pending.length = 0

    let suffix = ""
    for (let i = this.#stack.length - 1; i >= 0; i--) suffix += this.#stack[i]!

    // An incomplete object key or a trailing `,` or `:` outside a string cannot parse before closing brackets.
    if (!this.#expectingKey && (this.#inString || (this.#lastNonWs !== 44 && this.#lastNonWs !== 58))) {
      const source = this.source
      // A trailing backslash would escape the closing quote, so it goes.
      const whole = this.#inString ? (this.#escaped ? source.slice(0, -1) : source) + "\"" : source
      try {
        const value: unknown = JSON.parse(whole + suffix)
        if (isRecord(value)) {
          this.#cached = value as PiJsonObject
          return this.#cached
        }
      } catch {
        // Fall through to the last safe cut.
      }
    }

    if (this.#cut === this.#lastCut && suffix === this.#lastCutSuffix) {
      this.#cached = this.#lastCutValue
      return this.#cached
    }
    let fallback: PiJsonObject = {}
    try {
      const value: unknown = JSON.parse(this.source.slice(0, this.#cut) + suffix)
      if (isRecord(value)) fallback = value as PiJsonObject
    } catch {
      // Unparseable prefix falls back to `{}`.
    }
    this.#lastCut = this.#cut
    this.#lastCutSuffix = suffix
    this.#lastCutValue = fallback
    this.#cached = fallback
    return fallback
  }
}

export function assistantMeta(model: unknown, options: TranslateOptions): { api: string, provider: string, model: string } {
  return {
    api: options.pi?.api ?? "anthropic-messages",
    provider: options.pi?.provider ?? "anthropic",
    model: options.model ?? text(model),
  }
}

/** Messages content block to Pi assistant content. */
export function piBlock(block: Payload, path: string, options: TranslateOptions): Payload {
  switch (block.type) {
    case "text":
      if (Array.isArray(block.citations) && block.citations.length) options.onDropped?.(`${path}.citations`)
      return { type: "text", text: text(block.text) }
    case "thinking":
      return { type: "thinking", thinking: text(block.thinking), thinkingSignature: text(block.signature) }
    case "redacted_thinking":
      return { type: "thinking", thinking: "", thinkingSignature: text(block.data), redacted: true }
    case "tool_use":
      if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError(path)
      return { type: "toolCall", id: block.id, name: block.name, arguments: isRecord(block.input) ? block.input : {} }
    default:
      // server_tool_use and its results only follow server tools, which Pi cannot declare.
      throw new UnsupportedFeatureError(`${path}.type`)
  }
}
