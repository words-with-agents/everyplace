import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { decodeBase64 } from "../fields.ts"
import { isRecord, REDACTED_PREFIX, reportUnknown } from "./shared.ts"

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])
const PART_KEYS = new Set(["text", "thought", "thoughtSignature", "inlineData", "fileData", "functionCall", "functionResponse"])
// Hints about how Gemini should read media; Messages has no equivalent.
const MEDIA_HINTS = new Set(["videoMetadata", "mediaResolution", "mediaProcessing", "partMetadata"])
const KNOWN_PART_KEYS = new Set([...PART_KEYS, ...MEDIA_HINTS])
const FUNCTION_CALL_KEYS = new Set(["id", "name", "args"])
const UNSUPPORTED_PARTS = ["executableCode", "codeExecutionResult", "toolCall", "toolResponse"]

export interface PartContext {
  options: TranslateOptions
  // In a response, a thought or signature without a place in Messages still
  // has to reach the client so it can send it back; in a request it is dropped.
  response: boolean
  callId: (call: Payload, path: string) => string
  toolResult?: (response: Payload, path: string) => Payload
}

export interface Thought {
  text: string
  signature: string | undefined
}

/** Validates a part and returns it as a thought, or undefined when it is not one. */
export function readThought(part: Payload, path: string, role: "user" | "assistant", options: TranslateOptions): Thought | undefined {
  for (const key of UNSUPPORTED_PARTS) if (part[key] !== undefined) throw new UnsupportedFeatureError(`${path}.${key}`)
  if (options.onDropped) {
    for (const key of MEDIA_HINTS) if (part[key] !== undefined) options.onDropped(`${path}.${key}`)
    reportUnknown(part, KNOWN_PART_KEYS, path, options)
  }
  if (part.thought !== true) return undefined
  if (role !== "assistant") throw new UnsupportedFeatureError(`${path}.thought`)
  return { text: typeof part.text === "string" ? part.text : "", signature: signatureOf(part) }
}

function signatureOf(part: Payload): string | undefined {
  return typeof part.thoughtSignature === "string" && part.thoughtSignature ? part.thoughtSignature : undefined
}

/**
 * Converts a part that is not a thought into Messages blocks. In a response,
 * its signature travels as an empty thinking block placed first.
 */
export function partBlocks(part: Payload, path: string, role: "user" | "assistant", context: PartContext): Payload[] {
  const blocks: Payload[] = []
  const signature = signatureOf(part)
  if (signature) {
    if (role === "assistant" && context.response) blocks.push({ type: "thinking", thinking: "", signature })
    else context.options.onDropped?.(`${path}.thoughtSignature`)
  }
  if (typeof part.text === "string") {
    if (part.text) blocks.push({ type: "text", text: part.text })
  } else if (isRecord(part.functionCall)) {
    if (role !== "assistant") throw new UnsupportedFeatureError(`${path}.functionCall`)
    const call = part.functionCall
    const callPath = `${path}.functionCall`
    reportUnknown(call, FUNCTION_CALL_KEYS, callPath, context.options)
    if (typeof call.name !== "string" || !call.name) throw new UnsupportedFeatureError(`${callPath}.name`)
    if (call.args !== undefined && call.args !== null && !isRecord(call.args)) throw new UnsupportedFeatureError(`${callPath}.args`)
    blocks.push({ type: "tool_use", id: context.callId(call, callPath), name: call.name, input: call.args ?? {} })
  } else if (isRecord(part.functionResponse)) {
    if (role !== "user" || !context.toolResult) throw new UnsupportedFeatureError(`${path}.functionResponse`)
    blocks.push(context.toolResult(part.functionResponse, `${path}.functionResponse`))
  } else if (isRecord(part.inlineData) || isRecord(part.fileData)) {
    if (role !== "user") throw new UnsupportedFeatureError(path)
    blocks.push(mediaBlock(part, path))
  } else throw new UnsupportedFeatureError(path)
  return blocks
}

/**
 * Converts the parts of one Gemini content into Messages blocks.
 * Consecutive thought parts merge into one thinking block that ends with the
 * part carrying the signature.
 */
export function partsToBlocks(parts: readonly Payload[], path: string, role: "user" | "assistant", context: PartContext): Payload[] {
  const { options } = context
  const blocks: Payload[] = []
  const thoughtPaths = new Map<Payload, string>()
  let thinking: Payload | undefined

  parts.forEach((part, index) => {
    const partPath = `${path}.${index}`
    const thought = readThought(part, partPath, role, options)
    if (!thought) {
      thinking = undefined
      blocks.push(...partBlocks(part, partPath, role, context))
      return
    }
    if (!thinking) {
      thinking = { type: "thinking", thinking: "", signature: "" }
      thoughtPaths.set(thinking, partPath)
      blocks.push(thinking)
    }
    thinking.thinking += thought.text
    if (thought.signature) {
      thinking.signature = thought.signature
      thinking = undefined
    }
  })

  return context.response ? blocks : blocks.filter((block) => keepThinking(block, thoughtPaths.get(block) ?? path, options))
}

// Messages rejects a thinking block without the signature it issued.
function keepThinking(block: Payload, path: string, options: TranslateOptions): boolean {
  if (block.type !== "thinking") return true
  const signature = block.signature as string
  if (signature.startsWith(REDACTED_PREFIX)) {
    block.type = "redacted_thinking"
    block.data = signature.slice(REDACTED_PREFIX.length)
    delete block.thinking
    delete block.signature
    return true
  }
  if (signature) return true
  options.onDropped?.(path)
  return false
}

export function mediaBlock(part: Payload, path: string): Payload {
  if (isRecord(part.inlineData)) {
    const blob = part.inlineData
    const mimeType = typeof blob.mimeType === "string" ? blob.mimeType.toLowerCase() : ""
    if (typeof blob.data !== "string") throw new UnsupportedFeatureError(`${path}.inlineData.data`)
    if (IMAGE_TYPES.has(mimeType)) return { type: "image", source: { type: "base64", media_type: mimeType, data: blob.data } }
    if (mimeType === "application/pdf") return { type: "document", source: { type: "base64", media_type: mimeType, data: blob.data } }
    if (mimeType === "text/plain") return { type: "document", source: { type: "text", media_type: mimeType, data: decodeBase64(blob.data) } }
    throw new UnsupportedFeatureError(`${path}.inlineData.mimeType`)
  }
  const file = part.fileData as Payload
  const uri = typeof file.fileUri === "string" ? file.fileUri : ""
  // Gemini Files API and gs:// URIs only resolve on Google's side.
  if (!/^https?:\/\//i.test(uri) || uri.startsWith("https://generativelanguage.googleapis.com/")) throw new UnsupportedFeatureError(`${path}.fileData.fileUri`)
  const mimeType = typeof file.mimeType === "string" ? file.mimeType.toLowerCase() : ""
  if (IMAGE_TYPES.has(mimeType)) return { type: "image", source: { type: "url", url: uri } }
  if (mimeType === "application/pdf") return { type: "document", source: { type: "url", url: uri } }
  throw new UnsupportedFeatureError(`${path}.fileData.mimeType`)
}

/**
 * Converts Messages assistant blocks into Gemini model parts. A thinking
 * block becomes a thought part. In a request bound for Gemini, an empty one
 * instead carries the signature of the part after it, as partsToBlocks wrote
 * it, and redacted thinking, which only Claude can read, is dropped.
 */
export function blocksToModelParts(blocks: readonly Payload[], path: string, options: TranslateOptions, target: "request" | "response", keepId: (id: string) => boolean): Payload[] {
  const parts: Payload[] = []
  let pending: string | undefined
  const push = (part: Payload) => {
    if (pending) part.thoughtSignature = pending
    pending = undefined
    parts.push(part)
  }
  blocks.forEach((block, index) => {
    const blockPath = `${path}.${index}`
    switch (block.type) {
      case "text":
        if (typeof block.text !== "string") throw new UnsupportedFeatureError(`${blockPath}.text`)
        if (Array.isArray(block.citations) && block.citations.length) options.onDropped?.(`${blockPath}.citations`)
        if (block.text) push({ text: block.text })
        return
      case "thinking": {
        const text = typeof block.thinking === "string" ? block.thinking : ""
        const signature = typeof block.signature === "string" ? block.signature : ""
        if (target === "request" && !text && signature) pending = signature
        else if (text || signature) parts.push(signature ? { text, thought: true, thoughtSignature: signature } : { text, thought: true })
        return
      }
      case "redacted_thinking":
        if (typeof block.data !== "string") throw new UnsupportedFeatureError(`${blockPath}.data`)
        if (target === "request") options.onDropped?.(blockPath)
        else parts.push(redactedPart(block.data))
        return
      case "tool_use": {
        if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError(blockPath)
        const call: Payload = { name: block.name, args: isRecord(block.input) ? block.input : {} }
        if (keepId(block.id)) call.id = block.id
        push({ functionCall: call })
        return
      }
      default:
        throw new UnsupportedFeatureError(`${blockPath}.type`)
    }
  })
  // A signature after the last part belongs to an empty closing text part.
  if (pending) parts.push({ text: "", thoughtSignature: pending })
  return parts
}

// Gemini has no redacted thought, so Messages redacted_thinking travels as a
// thought whose signature carries the r2m prefix.
export function redactedPart(data: string): Payload {
  return { text: "", thought: true, thoughtSignature: REDACTED_PREFIX + data }
}
