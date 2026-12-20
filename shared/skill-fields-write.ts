import { isMap, isNode, isScalar, parseDocument, Scalar } from "yaml"
import { FRONT, OPEN_FRONT, type Field, type ParsedFields } from "./skill-fields.ts"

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

export function editorFields(body: string): ParsedFields {
  const doc = draftHeader(body, body.match(FRONT))
  const editable = { name: canEditField(doc, "name"), description: canEditField(doc, "description") }
  try {
    const data = doc?.toJS()
    return {
      name: typeof data?.name === "string" ? data.name : "",
      description: typeof data?.description === "string" ? data.description : "",
      editable,
    }
  } catch {
    // Unresolved or excessive aliases cannot safely be edited visually.
    return { name: "", description: "", editable: { name: false, description: false } }
  }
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
