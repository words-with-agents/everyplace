import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"
import type { PiJsonObject, PiJsonValue, PiStopReason, PiUsage } from "./types.ts"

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

function isParsedJsonObject(value: unknown): value is PiJsonObject {
  return isRecord(value)
}

function isPiObject(value: PiJsonValue | undefined): value is PiJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function setOwnPiProperty(target: PiJsonObject, key: string, value: PiJsonValue): void {
  if (key === "__proto__") {
    Object.defineProperty(target, "__proto__", { value, enumerable: true, configurable: true, writable: true })
  } else {
    target[key] = value
  }
}

interface ContainerFrame {
  type: "{" | "["
  idx: number
  capturingKey: boolean
  rawKeyStart: number
  rawKeyEnd: number
  key: string | undefined
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

// Only the active string grows between deltas. Copy mutable siblings so
// callers can edit any snapshot without changing the parser's template.
function cloneSibling(value: PiJsonValue): PiJsonValue {
  return value !== null && typeof value === "object" ? structuredClone(value) : value
}

function cloneObjectWithChild(source: PiJsonObject, key: string, child: PiJsonValue): PiJsonObject {
  const clone = { ...source }
  for (const name of Object.keys(source)) {
    if (name !== key) clone[name] = cloneSibling(source[name]!)
  }
  setOwnPiProperty(clone, key, child)
  return clone
}

function clonePathWithLeaf(root: PiJsonObject, frames: readonly ContainerFrame[], leaf: string): PiJsonObject | undefined {
  const depth = frames.length
  if (depth === 0) return undefined
  const first = frames[0]!
  if (first.type !== "{" || first.key === undefined) return undefined
  if (depth === 1) {
    return cloneObjectWithChild(root, first.key, leaf)
  }
  const containers: Array<PiJsonObject | readonly PiJsonValue[]> = [root]
  for (let d = 0; d < depth - 1; d++) {
    const frame = frames[d]!
    const cur = containers[d]!
    let next: PiJsonValue | undefined
    if (frame.type === "{") {
      if (!isPiObject(cur) || frame.key === undefined) return undefined
      next = cur[frame.key]
    } else {
      if (!Array.isArray(cur)) return undefined
      next = cur[frame.idx]
    }
    if (!isPiObject(next) && !Array.isArray(next)) return undefined
    containers.push(next)
  }
  let child: PiJsonValue = leaf
  for (let d = depth - 1; d >= 0; d--) {
    const frame = frames[d]!
    const cur = containers[d]!
    if (frame.type === "{") {
      if (!isPiObject(cur) || frame.key === undefined) return undefined
      child = cloneObjectWithChild(cur, frame.key, child)
    } else {
      if (!Array.isArray(cur)) return undefined
      const clone: PiJsonValue[] = cur.slice()
      for (let i = 0; i < clone.length; i++) clone[i] = i === frame.idx ? child : cloneSibling(clone[i]!)
      child = clone
    }
  }
  return isPiObject(child) ? child : undefined
}

/** Parses complete tool arguments the way Pi does: anything but a JSON object becomes `{}` plus `argumentsError`. */
export function finalArguments(source: string): { arguments: PiJsonObject, argumentsError?: string } {
  if (!source.trim()) return { arguments: {} }
  try {
    const value: unknown = JSON.parse(source)
    if (isParsedJsonObject(value)) return { arguments: value }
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
  #frames: ContainerFrame[] = []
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
  #liveRoot: PiJsonObject | undefined
  #liveStr = ""
  #livePendingEsc = false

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

  #armLiveString(source: string, root: PiJsonObject): void {
    this.#liveRoot = undefined
    const depth = this.#frames.length
    if (!this.#inString || this.#expectingKey || depth === 0 || this.#frames[0]!.type !== "{") return
    let cur: PiJsonValue | undefined = root
    for (let d = 0; d < depth; d++) {
      const frame = this.#frames[d]!
      if (frame.type === "{") {
        if (!isPiObject(cur)) return
        if (frame.key === undefined) {
          if (frame.rawKeyStart < 0 || frame.rawKeyEnd <= frame.rawKeyStart) return
          let decoded: unknown
          try {
            decoded = JSON.parse(source.slice(frame.rawKeyStart, frame.rawKeyEnd))
          } catch {
            return
          }
          if (typeof decoded !== "string") return
          frame.key = decoded
        }
        if (!Object.hasOwn(cur, frame.key)) return
        cur = cur[frame.key]
      } else {
        if (!Array.isArray(cur)) return
        if (frame.idx < 0 || frame.idx >= cur.length) return
        cur = cur[frame.idx]
      }
    }
    if (typeof cur !== "string") return
    try {
      this.#liveRoot = clonePathWithLeaf(root, this.#frames, "")
    } catch {
      // Deep siblings can exceed structuredClone's stack. Keep the full parse.
      return
    }
    this.#liveStr = cur
    this.#livePendingEsc = this.#escaped
  }

  #tryLiveString(root: PiJsonObject): PiJsonObject | undefined {
    const delta = this.#pending.length === 1 ? this.#pending[0]! : this.#pending.join("")
    let pendingEsc = this.#livePendingEsc
    let hasEscape = pendingEsc
    let out = ""
    let segStart = 0
    const len = delta.length
    for (let i = 0; i < len; i++) {
      const code = delta.charCodeAt(i)
      if (pendingEsc) {
        pendingEsc = false
        switch (code) {
          case 34: out += "\""; break
          case 92: out += "\\"; break
          case 47: out += "/"; break
          case 98: out += "\b"; break
          case 102: out += "\f"; break
          case 110: out += "\n"; break
          case 114: out += "\r"; break
          case 116: out += "\t"; break
          case 117: {
            if (i + 4 >= len) return undefined
            const h0 = hexDigit(delta.charCodeAt(i + 1))
            const h1 = hexDigit(delta.charCodeAt(i + 2))
            const h2 = hexDigit(delta.charCodeAt(i + 3))
            const h3 = hexDigit(delta.charCodeAt(i + 4))
            if ((h0 | h1 | h2 | h3) < 0) return undefined
            out += String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3)
            i += 4
            break
          }
          default:
            return undefined
        }
        segStart = i + 1
        continue
      }
      if (code === 92 /* \ */) {
        if (i > segStart) out += delta.slice(segStart, i)
        hasEscape = true
        pendingEsc = true
        segStart = i + 1
      } else if (code === 34 /* " */ || code < 0x20) {
        return undefined
      }
    }
    const added = !hasEscape ? delta : (segStart < len ? out + delta.slice(segStart) : out)
    const nextStr = added ? this.#liveStr + added : this.#liveStr
    const cloned = clonePathWithLeaf(root, this.#frames, nextStr)
    if (!cloned) return undefined
    this.#length += len
    this.#chunks.push(delta)
    this.#pending.length = 0
    this.#escaped = pendingEsc
    this.#livePendingEsc = pendingEsc
    this.#liveStr = nextStr
    this.#cached = cloned
    return cloned
  }

  parse(): PiJsonObject {
    if (!this.#dirty) return this.#cached
    this.#dirty = false
    if (this.#liveRoot) {
      const live = this.#tryLiveString(this.#liveRoot)
      if (live) return live
      this.#liveRoot = undefined
    }
    for (let p = 0; p < this.#pending.length; p++) {
      const chunk = this.#pending[p]!
      const base = this.#length
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i)
        if (this.#inString) {
          if (this.#escaped) this.#escaped = false
          else if (code === 92 /* \ */) this.#escaped = true
          else if (code === 34 /* " */) {
            this.#inString = false
            const top = this.#frames[this.#frames.length - 1]
            if (top && top.capturingKey) {
              top.capturingKey = false
              top.rawKeyEnd = base + i + 1
            }
          }
          continue
        }
        if (code === 34 /* " */) {
          this.#inString = true
          this.#lastNonWs = 34
          const top = this.#frames[this.#frames.length - 1]
          if (this.#expectingKey && top && top.type === "{") {
            top.capturingKey = true
            top.rawKeyStart = base + i
            top.rawKeyEnd = -1
            top.key = undefined
          }
        } else if (code === 123 /* { */) {
          this.#frames.push({ type: "{", idx: 0, capturingKey: false, rawKeyStart: -1, rawKeyEnd: -1, key: undefined })
          this.#cut = base + i + 1
          this.#lastNonWs = 123
          this.#expectingKey = true
        } else if (code === 91 /* [ */) {
          this.#frames.push({ type: "[", idx: 0, capturingKey: false, rawKeyStart: -1, rawKeyEnd: -1, key: undefined })
          this.#cut = base + i + 1
          this.#lastNonWs = 91
          this.#expectingKey = false
        } else if (code === 125 /* } */ || code === 93 /* ] */) {
          this.#frames.pop()
          this.#cut = base + i + 1
          this.#lastNonWs = code
          this.#expectingKey = false
        } else if (code === 44 /* , */) {
          this.#cut = base + i
          this.#lastNonWs = 44
          const top = this.#frames[this.#frames.length - 1]
          if (top && top.type === "{") {
            this.#expectingKey = true
            top.capturingKey = false
            top.rawKeyStart = -1
            top.rawKeyEnd = -1
            top.key = undefined
          } else {
            if (top) top.idx++
            this.#expectingKey = false
          }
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
    for (let i = this.#frames.length - 1; i >= 0; i--) suffix += this.#frames[i]!.type === "{" ? "}" : "]"

    // An incomplete object key or a trailing `,` or `:` outside a string cannot parse before closing brackets.
    if (!this.#expectingKey && (this.#inString || (this.#lastNonWs !== 44 && this.#lastNonWs !== 58))) {
      const source = this.source
      // A trailing backslash would escape the closing quote, so it goes.
      const whole = this.#inString ? (this.#escaped ? source.slice(0, -1) : source) + "\"" : source
      try {
        const value: unknown = JSON.parse(whole + suffix)
        if (isParsedJsonObject(value)) {
          this.#cached = value
          this.#armLiveString(source, value)
          return value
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
      if (isParsedJsonObject(value)) fallback = value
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
