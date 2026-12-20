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

function checkContent(file, text, { local = false } = {}) {
  const action = local ? "importing" : "publishing"
  if (/^<{7}( |$)/m.test(text)) throw new Error(`Resolve conflict markers in ${file} before ${action}.`)
  if (containsSecret(text) || (!local && /<!--\s*private\b/i.test(text))) throw new Error(`Check ${file} for private content before ${action}.`)
}

export function validateSkillBody(body, options) {
  if (typeof body !== "string" || body.includes("\0") || !body.isWellFormed()) throw new Error("Expected UTF-8 text in SKILL.md.")
  const bytes = Buffer.byteLength(body)
  if (bytes > MAX_BODY) throw new Error("A skill can have up to 64 files and a 256 KiB SKILL.md.")
  checkContent("SKILL.md", body, options)
  return bytes
}

/** A folder must have one spelling on every computer and cannot also be a file. */
export function pathConflicts(files) {
  const keys = new Map()
  return (path, parts) => {
    let prefix = ""
    for (const part of parts) {
      prefix = prefix ? prefix + "/" + part : part
      const key = nameKey(prefix)
      const previous = keys.get(key)
      if ((previous !== undefined && previous !== prefix) || (prefix !== path && files.has(prefix))) return true
      keys.set(key, prefix)
    }
    return false
  }
}

/** Check the whole tree before any of it reaches the network or the profile. */
export function releaseFiles({ name, body, files }) {
  if (name) checkPublishedName(name)
  const entries = Object.entries(files)
  if (entries.length >= 64) throw new Error("A skill can have up to 64 files and a 256 KiB SKILL.md.")
  let bytes = validateSkillBody(body)
  const conflicts = pathConflicts(new Map(entries))
  for (const [path, text] of entries) {
    if (!isAttachmentKey(path)) throw new Error(`Invalid skill file: unsupported root attachment name ${path}.`)
    const parts = path.split("/")
    if (Buffer.byteLength(path) > 100 && !parts.some((_, index) => index > 0 &&
      Buffer.byteLength(parts.slice(0, index).join("/")) <= 155 && Buffer.byteLength(parts.slice(index).join("/")) <= 100,
    )) throw new Error(`Invalid skill file: ${path} does not fit the archive path limits.`)
    for (const part of parts) checkPublishedName(part)
    if (typeof text !== "string" || text.includes("\0") || !text.isWellFormed() || parts.some(part =>
      segmentProblem(part) || ["node_modules", "skill.md"].includes(nameKey(part)),
    )) throw new Error(`Invalid skill file: ${path}`)
    if (conflicts(path, parts)) throw new Error("Invalid skill file: two paths have the same name.")
    bytes += Buffer.byteLength(text)
    if (bytes > MAX_FOLDER) throw new Error("The skill folder exceeds 512 KiB.")
    checkContent(path, text)
  }
  return entries
}
