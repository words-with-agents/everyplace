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

interface NodeBuffer {
  from(input: string, encoding: "utf8"): { toString(encoding: "base64"): string }
  from(input: string, encoding: "latin1"): Uint8Array
}

const nodeBuffer = (globalThis as { Buffer?: NodeBuffer }).Buffer
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeBase64(text: string): string {
  if (nodeBuffer) return nodeBuffer.from(text, "utf8").toString("base64")
  const bytes = textEncoder.encode(text)
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)))
  }
  return btoa(chunks.join(""))
}

export function decodeBase64(data: string): string {
  const binary = atob(data)
  if (nodeBuffer) return textDecoder.decode(nodeBuffer.from(binary, "latin1"))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return textDecoder.decode(bytes)
}
