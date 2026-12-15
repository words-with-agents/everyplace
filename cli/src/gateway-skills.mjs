import { lstatSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isRecord, nameKey, segmentProblem } from "skillrc/io"
import { hash, MAX_BODY, SKILL_NAME } from "./files.mjs"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"
import { rankEntries, searchSkills } from "./shared.mjs"

const REVISION = /^[a-f0-9]{64}$/
const MAX_BODY_BIGINT = BigInt(MAX_BODY)
const RACY_MS = 100
const MAX_MANIFEST_CACHE = 16
const MAX_DIGEST_CACHE = 512
const MAX_STAT_CACHE = 2048
const MAX_TEXT_CACHE = 16
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const manifestCache = new Map()
const digestCache = new Map()
const statCache = new Map()
const textCache = new Map()

function lruGet(map, key) {
  const value = map.get(key)
  if (value === undefined) return
  map.delete(key)
  map.set(key, value)
  return value
}

function lruSet(map, key, value, max) {
  map.delete(key)
  if (map.size >= max) map.delete(map.keys().next().value)
  map.set(key, value)
}

function statMatches(cached, stat) {
  return cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs
}

function isSettled(stat, nowMs) {
  return nowMs - Number(stat.mtimeMs) >= RACY_MS && nowMs - Number(stat.ctimeMs) >= RACY_MS
}

export function skillsTool(attachments) {
  const description = "List synced skill names, search names and descriptions with query, or read one SKILL.md by name."
  const properties = {
    name: { type: "string" },
    query: { type: "string", minLength: 1, description: "Words to find together. Use without name or file arguments." },
  }
  if (!attachments) return { description, inputSchema: { type: "object", properties, additionalProperties: false } }
  return {
    description: description + " Pass the name, revision and a listed file to read that file as text from the same revision. Files are never run.",
    inputSchema: {
      type: "object",
      properties: {
        ...properties,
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

function loadManifest(manifest, store, nowMs) {
  const stat = lstatSync(manifest, { bigint: true })
  if (!stat.isFile() || !lstatSync(store).isDirectory()) return
  const cached = lruGet(manifestCache, manifest)
  if (cached && isSettled(stat, nowMs) && statMatches(cached, stat)) return cached.data
  const { files } = JSON.parse(readFileSync(manifest, "utf8"))
  if (!isRecord(files)) return
  const raw = new Map()
  for (const [key, digest] of Object.entries(files)) {
    const [dir, skill, ...rest] = key.split("/")
    if (dir !== "skills" || !SKILL_NAME.test(skill) || !rest.length || typeof digest !== "string") continue
    if (!raw.has(skill)) raw.set(skill, [])
    raw.get(skill).push([rest.join("/"), digest])
  }
  const skills = new Map()
  for (const [skill, entries] of raw) {
    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const entryMap = new Map(entries)
    const skillMdDigest = entryMap.get("SKILL.md")
    if (!skillMdDigest || containsSecret(skill)) continue
    skills.set(skill, { entries, entryMap, skillMdDigest, revision: undefined })
  }
  const data = { skills, names: [...skills.keys()].sort() }
  lruSet(manifestCache, manifest, {
    dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, data,
  }, MAX_MANIFEST_CACHE)
  return data
}

// Verify every directory segment under store is a real directory (not a symlink), once per directory per call.
function checkDirs(store, key, dirCache) {
  const lastSlash = key.lastIndexOf("/")
  if (lastSlash <= 0) return true
  const dirRel = key.slice(0, lastSlash)
  const cached = dirCache.get(dirRel)
  if (cached !== undefined) return cached
  let prefix = ""
  let full = store
  for (const part of dirRel.split("/")) {
    if (!part || part === "." || part === "..") {
      dirCache.set(dirRel, false)
      return false
    }
    prefix = prefix ? `${prefix}/${part}` : part
    full = join(full, part)
    const seen = dirCache.get(prefix)
    if (seen === false) {
      dirCache.set(dirRel, false)
      return false
    }
    if (seen === true) continue
    const ok = lstatSync(full, { throwIfNoEntry: false })?.isDirectory() === true
    dirCache.set(prefix, ok)
    if (!ok) {
      dirCache.set(dirRel, false)
      return false
    }
  }
  return true
}

function verifyFile(store, key, digest, dirCache, nowMs, { needText = false, needDescription = false } = {}) {
  if (!checkDirs(store, key, dirCache)) return
  const fullPath = join(store, key)
  const stat = lstatSync(fullPath, { throwIfNoEntry: false, bigint: true })
  if (!stat?.isFile() || stat.size > MAX_BODY_BIGINT) return

  const statKey = `${store}\0${key}\0${digest}`
  const cachedStat = lruGet(statCache, statKey)
  const settled = isSettled(stat, nowMs)
  const statHit = cachedStat !== undefined && settled && statMatches(cachedStat, stat)

  let meta = lruGet(digestCache, digest)
  let text = needText ? lruGet(textCache, digest) : undefined

  if (statHit && meta) {
    if (!meta.valid) return
    const hasDesc = !needDescription || meta.description !== undefined
    const hasText = !needText || text !== undefined
    if (hasDesc && hasText) return needText ? { text, meta } : { meta }
  }

  const bytes = readFileSync(fullPath)
  if (bytes.length > MAX_BODY || hash(bytes) !== digest) {
    statCache.delete(statKey)
    return
  }

  if (!meta) {
    if (bytes.includes(0)) {
      meta = { valid: false }
    } else {
      let decoded
      try {
        decoded = decoder.decode(bytes)
      } catch {
        meta = { valid: false }
      }
      if (!meta) {
        if (containsSecret(decoded)) {
          meta = { valid: false }
        } else {
          text = decoded
          meta = { valid: true, description: undefined, descriptionSafe: undefined }
        }
      }
    }
    lruSet(digestCache, digest, meta, MAX_DIGEST_CACHE)
  }

  if (settled) {
    lruSet(statCache, statKey, {
      dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
    }, MAX_STAT_CACHE)
  } else {
    statCache.delete(statKey)
  }

  if (!meta.valid) return

  if (text === undefined && (needText || (needDescription && meta.description === undefined))) {
    text = decoder.decode(bytes)
  }
  if (needDescription && meta.description === undefined) {
    const description = searchSkills([{ name: "", body: text }], "")[0]?.description ?? ""
    meta.description = description
    meta.descriptionSafe = !containsSecret(description)
  }
  if (text !== undefined) lruSet(textCache, digest, text, MAX_TEXT_CACHE)
  return needText ? { text, meta } : { meta }
}

/**
 * Serves `skills` from the files a sync recorded in `manifest`. Attachments need the `attachments`
 * opt-in and are read only at the revision the caller got with SKILL.md.
 */
export function profileSkills(manifest, args, { attachments = false } = {}) {
  const invalid = { error: { code: -32602, message: "Invalid gateway arguments." } }
  const failure = text => ({ result: { isError: true, content: [{ type: "text", text }] } })
  const json = value => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } })
  const { name, query, file, revision } = args
  if (query !== undefined && (typeof query !== "string" || !query.trim() || name !== undefined)) return invalid
  if (name !== undefined && (typeof name !== "string" || !SKILL_NAME.test(name))) return invalid
  if (file !== undefined || revision !== undefined) {
    if (!attachments || typeof file !== "string" || typeof revision !== "string" || !REVISION.test(revision) || name === undefined) return invalid
  }
  const store = dirname(manifest)
  const unavailable = failure("Could not read the selected profile skills. Check sync status.")
  try {
    const nowMs = Date.now()
    const data = loadManifest(manifest, store, nowMs)
    if (!data) return unavailable
    const dirCache = new Map()
    const check = (skill, rel, digest, opts) => verifyFile(store, `skills/${skill}/${rel}`, digest, dirCache, nowMs, opts)

    if (name === undefined) {
      if (query === undefined) {
        return json(data.names.filter(skill => check(skill, "SKILL.md", data.skills.get(skill).skillMdDigest)))
      }
      const entries = []
      for (const skill of data.names) {
        const checked = check(skill, "SKILL.md", data.skills.get(skill).skillMdDigest, { needDescription: true })
        if (!checked || !checked.meta.descriptionSafe) continue
        const { description } = checked.meta
        entries.push({ label: skill, description, summary: description ? { name: skill, description } : { name: skill } })
      }
      return json(rankEntries(entries, query).map(entry => entry.summary))
    }

    const record = data.skills.get(name)
    if (!record) return unavailable
    const needSkillText = !attachments || file === undefined || file === "SKILL.md"
    const skillChecked = check(name, "SKILL.md", record.skillMdDigest, { needText: needSkillText })
    if (!skillChecked) return unavailable
    if (!attachments) return json({ name, body: skillChecked.text })

    const now = record.revision ??= revisionOf(name, record.entries)
    if (file === undefined) {
      const listed = record.entries.filter(([rel, digest]) => rel === "SKILL.md" || (safePath(rel) && check(name, rel, digest)))
      return json({ name, revision: now, body: skillChecked.text, files: listed.map(([rel]) => rel) })
    }
    if (revision !== now) return failure("The skill changed since that revision. Read its SKILL.md again before reading its files.")
    if (file === "SKILL.md") return json({ name, revision: now, file, content: skillChecked.text })
    const fileDigest = record.entryMap.get(file)
    const content = fileDigest !== undefined && safePath(file) ? check(name, file, fileDigest, { needText: true })?.text : undefined
    if (content === undefined) return failure("That file is not available as text at this revision. Pick one from the files list.")
    return json({ name, revision: now, file, content })
  } catch {
    return unavailable
  }
}
