import { defineSkill } from "vite-hub/skills"
import { isMap, isNode, isScalar, parseDocument, Scalar } from "yaml"

export const FRONT = /^\uFEFF?---\r?\n([\s\S]*?\n)?---(?:\r?\n|$)/
type Field = "name" | "description"

function draftHeader(body: string, front: RegExpMatchArray | null) {
  if (!front && /^\uFEFF?---\r?\n/.test(body)) return
  const doc = parseDocument(front?.[1] ?? "", { logLevel: "silent" })
  if (!doc.errors.length && (!doc.contents || isMap(doc.contents))) return doc
}

function canEditField(doc: ReturnType<typeof draftHeader>, key: Field) {
  if (!doc) return false
  const field = doc.get(key, true)
  return !isNode(field) || (!field.anchor && (!field.tag || field.tag === "tag:yaml.org,2002:str"))
}

export function skillFields(body: string) {
  const front = body.match(FRONT)
  const doc = draftHeader(body, front)
  const editable = { name: canEditField(doc, "name"), description: canEditField(doc, "description") }
  if (front) {
    try {
      const { name, description } = defineSkill({ "SKILL.md": front[0] })
      return { name, description, editable }
    } catch {
      // A draft may have only one of the two required fields.
    }
  }
  const name = doc?.get("name")
  const description = doc?.get("description")
  return {
    name: typeof name === "string" ? name : "",
    description: typeof description === "string" ? description : "",
    editable,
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
