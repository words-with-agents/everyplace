import { isRecord } from "skillrc/io"

// A later read in an execute batch may copy single values, such as a next cursor or an id,
// from an earlier result into top-level input fields. The plan is data: no expressions run.
const FIELD = /^[A-Za-z][\w-]{0,63}$/
const MAX_FIELDS = 8
const MAX_POINTER = 256
const MAX_VALUE = 1024

export const use = {
  type: "object",
  description: "Input fields to fill from an earlier result: {\"cursor\":{\"from\":0,\"select\":\"/structuredContent/nextCursor\"}}. "
    + "`from` is the earlier read's position and `select` a JSON Pointer to one string, number or boolean.",
  minProperties: 1,
  maxProperties: MAX_FIELDS,
  additionalProperties: {
    type: "object",
    properties: { from: { type: "integer", minimum: 0 }, select: { type: "string", maxLength: MAX_POINTER } },
    required: ["from", "select"], additionalProperties: false,
  },
}

function tokens(pointer) {
  if (typeof pointer !== "string" || pointer.length > MAX_POINTER || !pointer.startsWith("/")) return
  const parts = pointer.slice(1).split("/")
  if (parts.some(part => /~(?![01])/.test(part))) return
  return parts.map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"))
}

export function validUse(value, position, input = {}) {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  return entries.length > 0 && entries.length <= MAX_FIELDS && entries.every(([field, source]) =>
    FIELD.test(field) && !Object.hasOwn(input, field) && isRecord(source)
      && Object.keys(source).every(key => key === "from" || key === "select")
      && Number.isInteger(source.from) && source.from >= 0 && source.from < position
      && tokens(source.select) !== undefined)
}

function select(result, pointer) {
  let value = result
  for (const token of tokens(pointer)) {
    if (Array.isArray(value) ? !/^(0|[1-9]\d*)$/.test(token) : !isRecord(value)) return
    if (!Object.hasOwn(value, token)) return
    value = value[token]
  }
  const scalar = typeof value === "number" ? Number.isFinite(value) : typeof value === "boolean"
    || (typeof value === "string" && value.length > 0 && value.length <= MAX_VALUE)
  return scalar ? value : undefined
}

// Returns the input for this read, or undefined when a selected value is missing or not a single value.
export function plannedInput(call, results) {
  const input = call.input ?? {}
  if (call.use === undefined) return input
  const selected = Object.entries(call.use).map(([field, { from, select: pointer }]) => [field, select(results[from], pointer)])
  if (selected.some(([, value]) => value === undefined)) return
  return { ...input, ...Object.fromEntries(selected) }
}
