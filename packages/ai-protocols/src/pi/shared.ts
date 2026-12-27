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

function isPiArray(value: PiJsonValue): value is readonly PiJsonValue[] {
  return Array.isArray(value)
}

function setOwnPiProperty(target: PiJsonObject, key: string, value: PiJsonValue): void {
  if (key === "__proto__") {
    Object.defineProperty(target, "__proto__", { value, enumerable: true, configurable: true, writable: true })
  } else {
    target[key] = value
  }
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 65 && code <= 70) return code - 55
  if (code >= 97 && code <= 102) return code - 87
  return -1
}

function isJsonWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13
}

function isNumDelim(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 44 || code === 125 || code === 93
}

type TemplateValue = null | boolean | number | string | TemplateArray | TemplateObject
type TemplateArray = TemplateValue[]

interface TemplateObject {
  readonly entries: Array<[string, TemplateValue]>
}

type TemplateFrame =
  | { type: "{", container: TemplateObject, key: string | undefined }
  | { type: "[", container: TemplateArray }

interface LazyArray {
  readonly kind: "["
  readonly source: readonly TemplateValue[]
  readonly closedLen: number
  readonly hasActive: boolean
  readonly activeElem: PiJsonValue
  readonly activeLazy: LazyContainer | undefined
}

interface LazyObject {
  readonly kind: "{"
  readonly source: TemplateObject
  readonly closedLen: number
  readonly hasActive: boolean
  readonly activeKey: string
  readonly activeVal: PiJsonValue
  readonly activeLazy: LazyContainer | undefined
}

type LazyContainer = LazyArray | LazyObject

function isTemplateArray(value: TemplateValue): value is TemplateArray {
  return Array.isArray(value)
}

function defineLazyProperty(target: PiJsonObject, key: string, compute: () => PiJsonValue): void {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      const value = compute()
      Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
      return value
    },
    set(value: PiJsonValue) {
      Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
    },
  })
}

function defineLazyTemplateClone(target: PiJsonObject, key: string, source: TemplateObject | TemplateArray): void {
  defineLazyProperty(target, key, () => cloneTemplateJson(source))
}

function defineLazyContainer(target: PiJsonObject, key: string, lazy: LazyContainer): void {
  defineLazyProperty(target, key, () => materializeContainer(lazy))
}

function setOwnLazyContainer(target: PiJsonObject, key: string, lazy: LazyContainer): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value: materializeContainer(lazy), writable: true, enumerable: true, configurable: true })
  } else {
    defineLazyContainer(target, key, lazy)
  }
}

function copyTemplateSibling(out: PiJsonObject, key: string, value: TemplateValue): void {
  if (value !== null && typeof value === "object") {
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value: cloneTemplateJson(value), writable: true, enumerable: true, configurable: true })
    } else {
      defineLazyTemplateClone(out, key, value)
    }
  } else {
    setOwnPiProperty(out, key, value)
  }
}

function cloneTemplateArray(source: readonly TemplateValue[]): PiJsonValue[] {
  const len = source.length
  const out: PiJsonValue[] = []
  for (let i = 0; i < len; i++) {
    const item = source[i]!
    out.push(item !== null && typeof item === "object" ? cloneTemplateJson(item) : item)
  }
  return out
}

function materializeObjectEntries(source: TemplateObject, closedLen: number): PiJsonObject {
  const out: PiJsonObject = {}
  const entries = source.entries
  for (let i = 0; i < closedLen; i++) {
    const entry = entries[i]!
    copyTemplateSibling(out, entry[0], entry[1])
  }
  return out
}

function cloneTemplateObject(source: TemplateObject): PiJsonObject {
  return materializeObjectEntries(source, source.entries.length)
}

function cloneTemplateJson(value: TemplateValue): PiJsonValue {
  if (value === null || typeof value !== "object") return value
  return isTemplateArray(value) ? cloneTemplateArray(value) : cloneTemplateObject(value)
}

function materializeArray(lazy: LazyArray): PiJsonValue[] {
  const { source, closedLen, hasActive, activeElem, activeLazy } = lazy
  const out: PiJsonValue[] = []
  for (let i = 0; i < closedLen; i++) {
    const item = source[i]!
    out.push(item !== null && typeof item === "object" ? cloneTemplateJson(item) : item)
  }
  if (hasActive) {
    out.push(activeLazy !== undefined ? materializeContainer(activeLazy) : activeElem)
  }
  return out
}

function materializeObject(lazy: LazyObject): PiJsonObject {
  const out = materializeObjectEntries(lazy.source, lazy.closedLen)
  if (lazy.hasActive) {
    if (lazy.activeLazy !== undefined) setOwnLazyContainer(out, lazy.activeKey, lazy.activeLazy)
    else setOwnPiProperty(out, lazy.activeKey, lazy.activeVal)
  }
  return out
}

function materializeContainer(lazy: LazyContainer): PiJsonValue {
  return lazy.kind === "[" ? materializeArray(lazy) : materializeObject(lazy)
}

function copyPlainSibling(out: PiJsonObject, key: string, value: PiJsonValue): void {
  if (value !== null && typeof value === "object") {
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value: clonePlainJson(value), writable: true, enumerable: true, configurable: true })
    } else {
      defineLazyProperty(out, key, () => clonePlainJson(value))
    }
  } else {
    setOwnPiProperty(out, key, value)
  }
}

function clonePlainArray(source: readonly PiJsonValue[]): PiJsonValue[] {
  const len = source.length
  const out: PiJsonValue[] = []
  for (let i = 0; i < len; i++) {
    const item = source[i]!
    out.push(item !== null && typeof item === "object" ? clonePlainJson(item) : item)
  }
  return out
}

function clonePlainObject(source: PiJsonObject): PiJsonObject {
  const out: PiJsonObject = {}
  const keys = Object.keys(source)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    copyPlainSibling(out, k, source[k]!)
  }
  return out
}

function clonePlainJson(value: PiJsonValue): PiJsonValue {
  if (value === null || typeof value !== "object") return value
  return isPiArray(value) ? clonePlainArray(value) : clonePlainObject(value)
}

const S_ROOT = 0
const S_OBJ_START = 1
const S_OBJ_KEY = 2
const S_OBJ_COLON = 3
const S_OBJ_VAL = 4
const S_OBJ_AFTER = 5
const S_OBJ_NEXT_KEY = 6
const S_ARR_START = 7
const S_ARR_VAL = 8
const S_ARR_AFTER = 9
const S_VAL_STR = 10
const S_VAL_NUM = 11
const S_VAL_LIT = 12
const S_DONE = 13

const NUM_MINUS = 0
const NUM_ZERO = 1
const NUM_INT = 2
const NUM_DOT = 3
const NUM_FRAC = 4
const NUM_EXP = 5
const NUM_EXP_SIGN = 6
const NUM_EXP_DIG = 7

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
 * Incremental parser for streamed JSON tool arguments. Advances an internal
 * template tree in O(|delta|), clones siblings lazily on snapshots, and falls
 * back to `JSON.parse(cut + suffix)` on malformed JSON.
 */
export class PartialArguments {
  #source = ""
  #chunks: string[] = []
  #pending: string[] = []
  #dirty = false
  #cached: PiJsonObject = {}

  // Incremental JSON tree builder state.
  #state = S_ROOT
  #consumedLen = 0
  #templateRoot: TemplateObject | undefined
  #stack: TemplateFrame[] = []
  #strBuf = ""
  #strEsc = false
  #strUni = 0
  #strUniCode = 0
  #numBuf = ""
  #numState = NUM_INT
  #litTarget = ""
  #litPos = 0
  #litValue: boolean | null = null

  // Malformed JSON fallback lexer state (initialized lazily on first syntax error).
  #malformed = false
  #errorPos = -1
  #fbLength = 0
  #fbFrames: Array<"{" | "["> = []
  #fbCut = 0
  #fbInString = false
  #fbEscaped = false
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

  #attachContainer(value: TemplateObject | TemplateArray): void {
    const parent = this.#stack[this.#stack.length - 1]!
    if (parent.type === "{") parent.container.entries.push([parent.key!, value])
    else parent.container.push(value)
  }

  #commitValue(value: TemplateValue): void {
    const parent = this.#stack[this.#stack.length - 1]!
    if (parent.type === "{") {
      parent.container.entries.push([parent.key!, value])
      this.#state = S_OBJ_AFTER
    } else {
      parent.container.push(value)
      this.#state = S_ARR_AFTER
    }
  }

  #closeContainer(): void {
    this.#stack.pop()
    const parent = this.#stack[this.#stack.length - 1]
    if (!parent) this.#state = S_DONE
    else this.#state = parent.type === "{" ? S_OBJ_AFTER : S_ARR_AFTER
  }

  #startValue(code: number, chunk: string, index: number): boolean {
    if (code === 34 /* " */) {
      this.#strBuf = ""
      this.#strEsc = false
      this.#strUni = 0
      this.#state = S_VAL_STR
      return true
    }
    if (code === 123 /* { */) {
      const obj: TemplateObject = { entries: [] }
      this.#attachContainer(obj)
      this.#stack.push({ type: "{", container: obj, key: undefined })
      this.#state = S_OBJ_START
      return true
    }
    if (code === 91 /* [ */) {
      const arr: TemplateArray = []
      this.#attachContainer(arr)
      this.#stack.push({ type: "[", container: arr })
      this.#state = S_ARR_START
      return true
    }
    if (code === 45 /* - */) {
      this.#numBuf = "-"
      this.#numState = NUM_MINUS
      this.#state = S_VAL_NUM
      return true
    }
    if (code === 48 /* 0 */) {
      this.#numBuf = "0"
      this.#numState = NUM_ZERO
      this.#state = S_VAL_NUM
      return true
    }
    if (code >= 49 && code <= 57 /* 1-9 */) {
      this.#numBuf = chunk[index]!
      this.#numState = NUM_INT
      this.#state = S_VAL_NUM
      return true
    }
    if (code === 116 /* t */) {
      this.#litTarget = "true"
      this.#litPos = 1
      this.#litValue = true
      this.#state = S_VAL_LIT
      return true
    }
    if (code === 102 /* f */) {
      this.#litTarget = "false"
      this.#litPos = 1
      this.#litValue = false
      this.#state = S_VAL_LIT
      return true
    }
    if (code === 110 /* n */) {
      this.#litTarget = "null"
      this.#litPos = 1
      this.#litValue = null
      this.#state = S_VAL_LIT
      return true
    }
    return false
  }

  #feedChunk(chunk: string): number {
    const len = chunk.length
    for (let i = 0; i < len; i++) {
      if (this.#state === S_VAL_STR || this.#state === S_OBJ_KEY) {
        let segStart = i
        while (i < len) {
          const code = chunk.charCodeAt(i)
          if (this.#strUni > 0) {
            const h = hexDigit(code)
            if (h < 0) return i
            this.#strUniCode = (this.#strUniCode << 4) | h
            this.#strUni--
            if (this.#strUni === 0) this.#strBuf += String.fromCharCode(this.#strUniCode)
            i++
            segStart = i
            continue
          }
          if (this.#strEsc) {
            this.#strEsc = false
            switch (code) {
              case 34: this.#strBuf += "\""; break
              case 92: this.#strBuf += "\\"; break
              case 47: this.#strBuf += "/"; break
              case 98: this.#strBuf += "\b"; break
              case 102: this.#strBuf += "\f"; break
              case 110: this.#strBuf += "\n"; break
              case 114: this.#strBuf += "\r"; break
              case 116: this.#strBuf += "\t"; break
              case 117: {
                if (i + 4 < len) {
                  const h0 = hexDigit(chunk.charCodeAt(i + 1))
                  const h1 = hexDigit(chunk.charCodeAt(i + 2))
                  const h2 = hexDigit(chunk.charCodeAt(i + 3))
                  const h3 = hexDigit(chunk.charCodeAt(i + 4))
                  if (h0 < 0) return i + 1
                  if (h1 < 0) return i + 2
                  if (h2 < 0) return i + 3
                  if (h3 < 0) return i + 4
                  this.#strBuf += String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3)
                  i += 4
                } else {
                  this.#strUni = 4
                  this.#strUniCode = 0
                }
                break
              }
              default:
                return i
            }
            i++
            segStart = i
            continue
          }
          if (code === 34 /* " */) {
            if (i > segStart) this.#strBuf += chunk.slice(segStart, i)
            if (this.#state === S_OBJ_KEY) {
              const top = this.#stack[this.#stack.length - 1]
              if (!top || top.type !== "{") return i
              top.key = this.#strBuf
              this.#strBuf = ""
              this.#state = S_OBJ_COLON
            } else {
              this.#commitValue(this.#strBuf)
              this.#strBuf = ""
            }
            break
          }
          if (code === 92 /* \ */) {
            if (i > segStart) this.#strBuf += chunk.slice(segStart, i)
            this.#strEsc = true
            i++
            segStart = i
            continue
          }
          if (code < 0x20) return i
          i++
        }
        if (i >= len) {
          if (segStart < len) this.#strBuf += segStart === 0 ? chunk : chunk.slice(segStart)
          return -1
        }
        continue
      }

      if (this.#state === S_VAL_NUM) {
        const start = i
        while (i < len) {
          const code = chunk.charCodeAt(i)
          const ns = this.#numState
          if (ns === NUM_MINUS) {
            if (code === 48) this.#numState = NUM_ZERO
            else if (code >= 49 && code <= 57) this.#numState = NUM_INT
            else return i
          } else if (ns === NUM_ZERO) {
            if (code === 46) this.#numState = NUM_DOT
            else if (code === 101 || code === 69) this.#numState = NUM_EXP
            else if (isNumDelim(code)) {
              if (i > start) this.#numBuf += chunk.slice(start, i)
              this.#commitValue(Number(this.#numBuf))
              this.#numBuf = ""
              i--
              break
            } else return i
          } else if (ns === NUM_INT) {
            if (code >= 48 && code <= 57) {
              // continue digits
            } else if (code === 46) this.#numState = NUM_DOT
            else if (code === 101 || code === 69) this.#numState = NUM_EXP
            else if (isNumDelim(code)) {
              if (i > start) this.#numBuf += chunk.slice(start, i)
              this.#commitValue(Number(this.#numBuf))
              this.#numBuf = ""
              i--
              break
            } else return i
          } else if (ns === NUM_DOT) {
            if (code >= 48 && code <= 57) this.#numState = NUM_FRAC
            else return i
          } else if (ns === NUM_FRAC) {
            if (code >= 48 && code <= 57) {
              // continue fraction digits
            } else if (code === 101 || code === 69) this.#numState = NUM_EXP
            else if (isNumDelim(code)) {
              if (i > start) this.#numBuf += chunk.slice(start, i)
              this.#commitValue(Number(this.#numBuf))
              this.#numBuf = ""
              i--
              break
            } else return i
          } else if (ns === NUM_EXP) {
            if (code === 43 || code === 45) this.#numState = NUM_EXP_SIGN
            else if (code >= 48 && code <= 57) this.#numState = NUM_EXP_DIG
            else return i
          } else if (ns === NUM_EXP_SIGN) {
            if (code >= 48 && code <= 57) this.#numState = NUM_EXP_DIG
            else return i
          } else {
            if (code >= 48 && code <= 57) {
              // continue exponent digits
            } else if (isNumDelim(code)) {
              if (i > start) this.#numBuf += chunk.slice(start, i)
              this.#commitValue(Number(this.#numBuf))
              this.#numBuf = ""
              i--
              break
            } else return i
          }
          i++
        }
        if (i >= len) {
          if (start < len) this.#numBuf += start === 0 ? chunk : chunk.slice(start)
          return -1
        }
        continue
      }

      if (this.#state === S_VAL_LIT) {
        while (i < len) {
          if (chunk.charCodeAt(i) !== this.#litTarget.charCodeAt(this.#litPos)) return i
          this.#litPos++
          if (this.#litPos === this.#litTarget.length) {
            this.#commitValue(this.#litValue)
            break
          }
          i++
        }
        if (i >= len) return -1
        continue
      }

      const code = chunk.charCodeAt(i)
      if (isJsonWs(code)) continue
      switch (this.#state) {
        case S_ROOT:
          if (code !== 123 /* { */) return i
          this.#templateRoot = { entries: [] }
          this.#stack.push({ type: "{", container: this.#templateRoot, key: undefined })
          this.#state = S_OBJ_START
          break
        case S_OBJ_START:
          if (code === 34 /* " */) {
            this.#strBuf = ""
            this.#strEsc = false
            this.#strUni = 0
            this.#state = S_OBJ_KEY
          } else if (code === 125 /* } */) {
            this.#closeContainer()
          } else return i
          break
        case S_OBJ_NEXT_KEY:
          if (code !== 34 /* " */) return i
          this.#strBuf = ""
          this.#strEsc = false
          this.#strUni = 0
          this.#state = S_OBJ_KEY
          break
        case S_OBJ_COLON:
          if (code !== 58 /* : */) return i
          this.#state = S_OBJ_VAL
          break
        case S_OBJ_AFTER:
          if (code === 44 /* , */) {
            const top = this.#stack[this.#stack.length - 1]
            if (!top || top.type !== "{") return i
            top.key = undefined
            this.#state = S_OBJ_NEXT_KEY
          } else if (code === 125 /* } */) {
            this.#closeContainer()
          } else return i
          break
        case S_ARR_START:
          if (code === 93 /* ] */) {
            this.#closeContainer()
            break
          }
          if (!this.#startValue(code, chunk, i)) return i
          break
        case S_OBJ_VAL:
        case S_ARR_VAL:
          if (!this.#startValue(code, chunk, i)) return i
          break
        case S_ARR_AFTER:
          if (code === 44 /* , */) {
            this.#state = S_ARR_VAL
          } else if (code === 93 /* ] */) {
            this.#closeContainer()
          } else return i
          break
        case S_DONE:
          return i
        default:
          return i
      }
    }
    return -1
  }

  #buildSnapshot(): PiJsonObject {
    const root = this.#templateRoot
    if (!root) return {}
    const depth = this.#stack.length
    if (depth === 0) return cloneTemplateObject(root)

    let hasActiveLeaf = false
    let activeLeaf: PiJsonValue = null
    if (this.#state === S_VAL_STR) {
      if (this.#strUni === 0) {
        hasActiveLeaf = true
        activeLeaf = this.#strBuf
      }
    } else if (this.#state === S_VAL_NUM) {
      const ns = this.#numState
      if (ns === NUM_ZERO || ns === NUM_INT || ns === NUM_FRAC || ns === NUM_EXP_DIG) {
        hasActiveLeaf = true
        activeLeaf = Number(this.#numBuf)
      }
    }

    if (depth === 1) {
      const rootFrame = this.#stack[0]!
      if (rootFrame.type !== "{") return {}
      const out = materializeObjectEntries(rootFrame.container, rootFrame.container.entries.length)
      if (hasActiveLeaf) setOwnPiProperty(out, rootFrame.key!, activeLeaf)
      return out
    }

    let lazy: LazyContainer
    const inner = this.#stack[depth - 1]!
    if (inner.type === "{") {
      lazy = {
        kind: "{",
        source: inner.container,
        closedLen: inner.container.entries.length,
        hasActive: hasActiveLeaf,
        activeKey: hasActiveLeaf ? inner.key! : "",
        activeVal: activeLeaf,
        activeLazy: undefined,
      }
    } else {
      lazy = {
        kind: "[",
        source: inner.container,
        closedLen: inner.container.length,
        hasActive: hasActiveLeaf,
        activeElem: activeLeaf,
        activeLazy: undefined,
      }
    }

    for (let d = depth - 2; d >= 1; d--) {
      const frame = this.#stack[d]!
      if (frame.type === "{") {
        lazy = {
          kind: "{",
          source: frame.container,
          closedLen: frame.container.entries.length - 1,
          hasActive: true,
          activeKey: frame.key!,
          activeVal: null,
          activeLazy: lazy,
        }
      } else {
        lazy = {
          kind: "[",
          source: frame.container,
          closedLen: frame.container.length - 1,
          hasActive: true,
          activeElem: null,
          activeLazy: lazy,
        }
      }
    }

    const rootFrame = this.#stack[0]!
    if (rootFrame.type !== "{") return {}
    const out = materializeObjectEntries(rootFrame.container, rootFrame.container.entries.length - 1)
    setOwnLazyContainer(out, rootFrame.key!, lazy)
    return out
  }

  #scanFallback(chunk: string): void {
    const base = this.#fbLength
    const errPos = this.#errorPos
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i)
      if (this.#fbInString) {
        if (this.#fbEscaped) this.#fbEscaped = false
        else if (code === 92 /* \ */) this.#fbEscaped = true
        else if (code === 34 /* " */) this.#fbInString = false
        continue
      }
      if (code === 34 /* " */) {
        this.#fbInString = true
      } else if (code === 123 /* { */) {
        this.#fbFrames.push("{")
        this.#fbCut = base + i + 1
      } else if (code === 91 /* [ */) {
        this.#fbFrames.push("[")
        this.#fbCut = base + i + 1
      } else if (code === 125 /* } */ || code === 93 /* ] */) {
        this.#fbFrames.pop()
        this.#fbCut = base + i + 1
      } else if (code === 44 /* , */) {
        this.#fbCut = base + i
      }
      if (errPos >= 0 && this.#fbCut > errPos) break
    }
    this.#fbLength = base + chunk.length
  }

  #parseFallback(): PiJsonObject {
    if (this.#errorPos >= 0 && this.#fbCut > this.#errorPos) {
      const empty: PiJsonObject = {}
      this.#cached = empty
      return empty
    }
    let suffix = ""
    for (let i = this.#fbFrames.length - 1; i >= 0; i--) suffix += this.#fbFrames[i] === "{" ? "}" : "]"

    if (this.#fbCut === this.#lastCut && suffix === this.#lastCutSuffix) {
      const cloned = clonePlainObject(this.#lastCutValue)
      this.#cached = cloned
      return cloned
    }
    let fallback: PiJsonObject = {}
    if (this.#fbCut > 0) {
      try {
        const value: unknown = JSON.parse(this.source.slice(0, this.#fbCut) + suffix)
        if (isParsedJsonObject(value)) fallback = value
      } catch {
        // Unparseable prefix falls back to `{}`.
      }
    }
    this.#lastCut = this.#fbCut
    this.#lastCutSuffix = suffix
    this.#lastCutValue = fallback
    const cloned = clonePlainObject(fallback)
    this.#cached = cloned
    return cloned
  }

  parse(): PiJsonObject {
    if (!this.#dirty) return this.#cached
    this.#dirty = false

    if (this.#malformed) {
      for (let p = 0; p < this.#pending.length; p++) {
        const chunk = this.#pending[p]!
        if (this.#errorPos < 0 || this.#fbCut <= this.#errorPos) this.#scanFallback(chunk)
        this.#chunks.push(chunk)
      }
      this.#pending.length = 0
      return this.#parseFallback()
    }

    for (let p = 0; p < this.#pending.length; p++) {
      const chunk = this.#pending[p]!
      this.#chunks.push(chunk)
      const errIdx = this.#feedChunk(chunk)
      if (errIdx >= 0) {
        this.#errorPos = this.#consumedLen + errIdx
        for (let q = p + 1; q < this.#pending.length; q++) this.#chunks.push(this.#pending[q]!)
        this.#pending.length = 0
        this.#malformed = true
        this.#templateRoot = undefined
        this.#stack.length = 0
        this.#scanFallback(this.source)
        return this.#parseFallback()
      }
      this.#consumedLen += chunk.length
    }
    this.#pending.length = 0

    const snapshot = this.#buildSnapshot()
    this.#cached = snapshot
    return snapshot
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
