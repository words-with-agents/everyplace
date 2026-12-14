import { lstatSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isRecord, linkOnPath, nameKey, segmentProblem } from "skillrc/io"
import { hash, MAX_BODY, SKILL_NAME } from "./files.mjs"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"

const REVISION = /^[a-f0-9]{64}$/
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export function skillsTool(attachments) {
  const name = { type: "string" }
  if (!attachments) {
    return { description: "List synced skill names or read one skill's instructions by name.", inputSchema: {
      type: "object", properties: { name }, additionalProperties: false,
    } }
  }
  return {
    description: "List synced skill names, or read one skill's SKILL.md with its revision and files. Pass that name, revision and a listed file to read the file as text from the same revision. Files are never run.",
    inputSchema: {
      type: "object",
      properties: {
        name,
        file: { type: "string", description: "A path from the files list of the same skill." },
        revision: { type: "string", pattern: REVISION.source, description: "The revision returned with SKILL.md." },
      },
      additionalProperties: false,
    },
  }
}

// A path the manifest may list, relative to the skill folder: no dot folders, links out or private names.
const safePath = rel => typeof rel === "string" && rel.length <= 1024 && !containsSecret(rel) &&
  rel.split("/").every(part => !segmentProblem(part) && nameKey(part) !== "node_modules" && !SENSITIVE_FILE.test(part))

// The revision covers every file the manifest records for the skill, so any change to one of them changes it.
const revisionOf = (name, entries) => hash(JSON.stringify([name, entries]))

function readVerified(store, key, digest) {
  if (linkOnPath(store, key)) return
  const stat = lstatSync(join(store, key), { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > MAX_BODY) return
  const bytes = readFileSync(join(store, key))
  if (hash(bytes) !== digest || bytes.includes(0)) return
  let text
  try {
    text = decoder.decode(bytes)
  } catch {
    return
  }
  return containsSecret(text) ? undefined : text
}

/**
 * Serves `skills` from the files a sync recorded in `manifest`. Attachments need the `attachments`
 * opt-in and are read only at the revision the caller got with SKILL.md.
 */
export function profileSkills(manifest, args, { attachments = false } = {}) {
  const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
  const failure = text => ({ result: { isError: true, content: [{ type: "text", text }] } })
  const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
  const { name, file, revision } = args
  if (name !== undefined && (typeof name !== "string" || !SKILL_NAME.test(name))) return invalid
  if (file !== undefined || revision !== undefined) {
    if (!attachments || typeof file !== "string" || typeof revision !== "string" || !REVISION.test(revision) || name === undefined) return invalid
  }
  const store = dirname(manifest)
  const unavailable = failure("Could not read the selected profile skills. Check sync status.")
  try {
    if (!lstatSync(manifest).isFile() || !lstatSync(store).isDirectory()) return unavailable
    const { files } = JSON.parse(readFileSync(manifest, "utf8"))
    if (!isRecord(files)) return unavailable
    const skills = new Map()
    for (const [key, digest] of Object.entries(files)) {
      const [dir, skill, ...rest] = key.split("/")
      if (dir !== "skills" || !SKILL_NAME.test(skill) || !rest.length || typeof digest !== "string") continue
      if (!skills.has(skill)) skills.set(skill, [])
      skills.get(skill).push([rest.join("/"), digest])
    }
    const read = (skill, rel, digest) => readVerified(store, `skills/${skill}/${rel}`, digest)
    const instructions = skill => {
      const entries = skills.get(skill)
      const digest = entries?.find(([rel]) => rel === "SKILL.md")?.[1]
      if (!digest || containsSecret(skill)) return
      const body = read(skill, "SKILL.md", digest)
      return body === undefined ? undefined : { body, entries: entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) }
    }
    if (name === undefined) return json([...skills.keys()].filter(skill => instructions(skill)).sort())
    const current = instructions(name)
    if (!current) return unavailable
    if (!attachments) return json({ name, body: current.body })
    const now = revisionOf(name, current.entries)
    if (file === undefined) {
      const listed = current.entries.filter(([rel, digest]) => rel === "SKILL.md" || (safePath(rel) && read(name, rel, digest) !== undefined))
      return json({ name, revision: now, body: current.body, files: listed.map(([rel]) => rel) })
    }
    if (revision !== now) return failure("The skill changed since that revision. Read its SKILL.md again before reading its files.")
    const entry = current.entries.find(([rel]) => rel === file)
    const content = entry && safePath(file) ? read(name, file, entry[1]) : undefined
    if (content === undefined) return failure("That file is not available as text at this revision. Pick one from the files list.")
    return json({ name, revision: now, file, content })
  } catch {
    return unavailable
  }
}
