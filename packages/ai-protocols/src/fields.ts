import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "./contract.ts"

export function isRecord(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function records(value: unknown, path: string): readonly Payload[] {
  if (!Array.isArray(value)) throw new UnsupportedFeatureError(path)
  if (value.every(isRecord)) return value
  throw new UnsupportedFeatureError(`${path}.${value.findIndex(entry => !isRecord(entry))}`)
}

export function reportUnknown(source: Payload, known: ReadonlySet<string> | readonly string[], path: string, options?: TranslateOptions): void {
  if (!options?.onDropped) return
  for (const key in source) {
    if (!Object.hasOwn(source, key) || ("has" in known ? known.has(key) : known.includes(key))) continue
    const value = source[key]
    if (value !== undefined) options.onDropped(path ? `${path}.${key}` : key)
  }
}

interface NodeBufferInstance extends Uint8Array {
  toString(encoding?: "utf8" | "base64"): string
  subarray(start?: number, end?: number): NodeBufferInstance
}

interface NodeBuffer {
  from(input: string, encoding: "utf8" | "latin1" | "base64"): NodeBufferInstance
}

function isNodeBuffer(value: unknown): value is NodeBuffer {
  return typeof value === "function" && "from" in value
}

const rawBuffer: unknown = Reflect.get(globalThis, "Buffer")
const nodeBuffer = isNodeBuffer(rawBuffer) ? rawBuffer : undefined
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()
const NON_LATIN1 = /[\u0100-\uffff]/

export function encodeBase64(text: string): string {
  if (nodeBuffer) return nodeBuffer.from(text, "utf8").toString("base64")
  const bytes: Uint8Array & { toBase64?(): string } = textEncoder.encode(text)
  if (typeof bytes.toBase64 === "function") return bytes.toBase64()
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)))
  }
  return btoa(chunks.join(""))
}

export function decodeBase64(data: string): string {
  const len = data.length
  if (len === 0) return ""
  if (nodeBuffer && (len & 3) === 0 && !NON_LATIN1.test(data) && !data.includes("-") && !data.includes("_")) {
    const pad = data.charCodeAt(len - 1) === 61 /* = */ ? (data.charCodeAt(len - 2) === 61 /* = */ ? 2 : 1) : 0
    const expected = (len >>> 2) * 3 - pad
    const buf = nodeBuffer.from(data, "base64")
    if (buf.length === expected) {
      return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
        ? buf.subarray(3).toString("utf8")
        : buf.toString("utf8")
    }
  }
  const binary = atob(data)
  if (nodeBuffer) return textDecoder.decode(nodeBuffer.from(binary, "latin1"))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return textDecoder.decode(bytes)
}
