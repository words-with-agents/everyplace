import { isMap, isNode, isScalar, parseDocument, Scalar } from "yaml"

export const FRONT = /^\uFEFF?---\r?\n([\s\S]*?\n)?---(?:\r?\n|$)/
const OPEN_FRONT = /^\uFEFF?---\r?\n/
const MAX_FIELD_CACHE = 512
const MAX_CACHED_HEADER = 4096

type Field = "name" | "description"
type ParsedFields = { name: string; description: string; editable: { name: boolean; description: boolean } }

const fieldCache = new Map<string, { header: string; fields: ParsedFields }>()

function draftHeader(body: string, front: RegExpMatchArray | null) {
  if (!front && OPEN_FRONT.test(body)) return
  const doc = parseDocument(front?.[1] ?? "", { logLevel: "silent" })
  if (!doc.errors.length && (!doc.contents || isMap(doc.contents))) return doc
}

function canEditField(doc: ReturnType<typeof draftHeader>, key: Field) {
  if (!doc) return false
  const field = doc.get(key, true)
  return !isNode(field) || (!field.anchor && (!field.tag || field.tag === "tag:yaml.org,2002:str"))
}

function parseFrontmatter(header: string): ParsedFields {
  const cached = fieldCache.get(header)
  if (cached) {
    fieldCache.delete(header)
    fieldCache.set(cached.header, cached)
    return cached.fields
  }
  if (header.length <= MAX_CACHED_HEADER) header = header.split("").join("")
  const doc = parseDocument(header, { logLevel: "silent" })
  const valid = !doc.errors.length && (!doc.contents || isMap(doc.contents)) ? doc : undefined
  const editable = { name: canEditField(valid, "name"), description: canEditField(valid, "description") }
  let name = ""
  let description = ""
  if (valid?.contents) {
    try {
      const data = valid.toJS()
      if (data && typeof data === "object" && !Array.isArray(data)) {
        if (typeof data.name === "string") name = data.name
        if (typeof data.description === "string") description = data.description
      }
    } catch {
      // Malformed or excessive alias expansion falls back to empty fields.
    }
  }
  const result: ParsedFields = { name, description, editable }
  if (header.length <= MAX_CACHED_HEADER) {
    if (fieldCache.size >= MAX_FIELD_CACHE) fieldCache.delete(fieldCache.keys().next().value!)
    fieldCache.set(header, { header, fields: result })
  }
  return result
}

export function skillFields(body: string): ParsedFields {
  if (!body.startsWith("---") && !body.startsWith("\uFEFF---")) {
    return { name: "", description: "", editable: { name: true, description: true } }
  }
  const front = body.match(FRONT)
  if (!front) {
    const blocked = OPEN_FRONT.test(body)
    return { name: "", description: "", editable: { name: !blocked, description: !blocked } }
  }
  const { name, description, editable } = parseFrontmatter(front[1] ?? "")
  return { name, description, editable: { name: editable.name, description: editable.description } }
}

export function skillDescription(body: string): string {
  if (!body.startsWith("---") && !body.startsWith("\uFEFF---")) return ""
  const front = body.match(FRONT)
  if (!front) return ""
  return parseFrontmatter(front[1] ?? "").description
}

export function withField(body: string, key: Field, value: string) {
  const front = body.match(FRONT)
  const doc = draftHeader(body, front)
  if (!doc || !canEditField(doc, key) || doc.get(key) === value) return body
  doc.set(key, value)
  const field = doc.get(key, true)
  // Quote descriptions so YAML block chomping cannot drop typed line breaks.
  if (key === "description" && isScalar(field)) field.type = Scalar.QUOTE_DOUBLE
  const newline = body.includes("\r\n") ? "\r\n" : "\n"
  const header = doc.toString({ lineWidth: 0 }).replaceAll("\n", newline)
  const bom = body.startsWith("\uFEFF") ? "\uFEFF" : ""
  const rest = front ? body.slice(front[0].length) : newline + body.slice(bom.length)
  return `${bom}---${newline}${header}---${newline}${rest}`
}
