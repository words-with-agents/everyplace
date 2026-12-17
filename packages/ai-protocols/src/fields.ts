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
