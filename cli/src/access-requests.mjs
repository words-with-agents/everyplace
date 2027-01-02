// Access an agent asked for through the gateway's request_access tool. A request only records the ask;
// the owner decides with `everyplace connections grant`. The reason is agent-written text shown later in a
// terminal, so it is stored without control characters or terminal escapes.
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeSync } from "node:fs"
import { dirname, join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { containsSecret } from "./redaction.mjs"

const MAX_REQUESTS = 50
const MAX_REASON = 500
const MAX_PATH = 200
const PATH = /^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_-]+)?$/i
const isExecutor = path => typeof path === "string" && /^executor(\.|$)/i.test(path)
const isPath = path => typeof path === "string" && path.length <= MAX_PATH && PATH.test(path)
// After the terminal escapes are gone, every control, format, unassigned, private use or surrogate code
// point, every separator but the plain space, and the letters and symbols drawn as a blank (Hangul fillers,
// the empty Braille pattern), so no invisible character or line break can fake a row.
const INVISIBLE = /[^\P{C}]|[^\P{Z} ]|\p{Default_Ignorable_Code_Point}|\u2800/gu

export const requestsFile = data => join(data, "gateway", "requests.jsonl")
export const cleanText = text => stripVTControlCharacters(text).replace(INVISIBLE, " ").replace(/ {2,}/g, " ").trim()

export function readRequests(file) {
  let text
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw new Error("Cannot read the access requests.")
  }
  try {
    return text.split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => isPath(row?.path) && !isExecutor(row.path))
  } catch {
    throw new Error("The access requests file is malformed. Clear it with everyplace connections requests --clear.")
  }
}

/**
 * The requests to show the owner, cleaned again because a shell can write the file without the gateway:
 * at most 50, each reason capped, rows without a valid path skipped. `hidden` counts the rest.
 */
export function listedRequests(file) {
  const rows = readRequests(file)
  const shown = rows.slice(0, MAX_REQUESTS).map(({ at, path, reason }) => ({
    at: cleanText(String(at)).slice(0, 40), path, ...typeof reason === "string" && { reason: cleanText(reason).slice(0, MAX_REASON) },
  }))
  return { shown, hidden: rows.length - shown.length }
}

/** Appends one request unless its path already waits, and returns the reply for the agent. Never touches grants. */
export function recordRequest(file, { path, reason }) {
  if (isExecutor(path)) return "Not recorded, because Executor tools cannot be granted. Ask the owner to add the app itself under Connections."
  if (!isPath(path) || (reason !== undefined && typeof reason !== "string")) return
  const cleaned = reason === undefined ? undefined : cleanText(reason)
  if ([path, reason ?? "", cleaned ?? ""].some(containsSecret)) return "Not recorded, because the request looked like it held a secret. Ask again without it."
  const waiting = readRequests(file)
  if (waiting.some(row => row.path === path)) return `Not recorded again, because ${path} is already waiting for the owner.`
  if (waiting.length >= MAX_REQUESTS)
    return `Not recorded, because ${MAX_REQUESTS} requests are already waiting for the owner.`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try {
    writeSync(fd, JSON.stringify({ at: new Date().toISOString(), path, ...cleaned && { reason: cleaned.slice(0, MAX_REASON) } }) + "\n")
  } finally {
    closeSync(fd)
  }
  return "Requested. The owner decides with everyplace connections requests."
}
