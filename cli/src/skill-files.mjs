import { Buffer } from "node:buffer"
import { nameKey, segmentProblem } from "skillrc/io"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"

export const MAX_BODY = 256 * 1024
export const MAX_FOLDER = 512 * 1024

export const isAttachmentKey = key => !["__proto__", "prototype", "constructor"].includes(key)

export function checkPublishedName(name) {
  if (name.startsWith(".") || SENSITIVE_FILE.test(name) || containsSecret(name)) {
    throw new Error("Invalid skill file: remove private files and folders before publishing.")
  }
}

function checkContent(file, text) {
  if (/^<{7}( |$)/m.test(text)) throw new Error(`Resolve conflict markers in ${file} before publishing.`)
  if (containsSecret(text) || /<!--\s*private\b/i.test(text)) throw new Error(`Check ${file} for private content before publishing.`)
}

/** Check the whole tree before any of it reaches the network or the workspace. */
export function releaseFiles({ name, body, files }) {
  if (name) checkPublishedName(name)
  const entries = Object.entries(files)
  if (typeof body !== "string" || body.includes("\0") || !body.isWellFormed()) throw new Error("Expected UTF-8 text in SKILL.md.")
  let bytes = Buffer.byteLength(body)
  if (bytes > MAX_BODY || entries.length >= 64) throw new Error("A skill can have up to 64 files and a 256 KiB SKILL.md.")
  checkContent("SKILL.md", body)
  const paths = new Set(Object.keys(files).map(nameKey))
  if (paths.size !== entries.length) throw new Error("Invalid skill file: two paths have the same name.")
  for (const [path, text] of entries) {
    if (!isAttachmentKey(path)) throw new Error(`Invalid skill file: unsupported root attachment name ${path}.`)
    const parts = path.split("/")
    if (Buffer.byteLength(path) > 100 && !parts.some((_, index) => index > 0 &&
      Buffer.byteLength(parts.slice(0, index).join("/")) <= 155 && Buffer.byteLength(parts.slice(index).join("/")) <= 100,
    )) throw new Error(`Invalid skill file: ${path} does not fit the archive path limits.`)
    for (const part of parts) checkPublishedName(part)
    if (typeof text !== "string" || text.includes("\0") || !text.isWellFormed() || parts.some((part, i) =>
      segmentProblem(part) || ["node_modules", "skill.md"].includes(nameKey(part)) || (i && paths.has(nameKey(parts.slice(0, i).join("/")))),
    )) throw new Error(`Invalid skill file: ${path}`)
    bytes += Buffer.byteLength(text)
    if (bytes > MAX_FOLDER) throw new Error("The skill folder exceeds 512 KiB.")
    checkContent(path, text)
  }
  return entries
}
