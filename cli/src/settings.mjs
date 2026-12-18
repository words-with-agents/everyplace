import { lstatSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { standardPlaces } from "fleethosts/places"
import { editJsonText, isRecord, linkOnPath, lockFile, readText, readToml, replaceIfUnchanged } from "skillrc/io"
import { parseDocument } from "yaml"
import { locations } from "./agent-files.mjs"
import { hash, manifestFile, pairingKey, regularFile, writeFile } from "./files.mjs"
import { AGENT_SETTINGS, editable, pinned } from "./shared.mjs"

const places = standardPlaces("everyplace")
const template = "scripts/" + AGENT_SETTINGS
function check(ok) {
  if (!ok) throw new Error("Review agent settings")
}

function update(section, current, previous, desired) {
  check(isRecord(current) && isRecord(desired) && isDeepStrictEqual(Object.keys(previous).sort(), Object.keys(desired).sort()))
  for (const [key, value] of Object.entries(desired)) {
    check(Object.hasOwn(current, key))
    if (section === "claude" && key === "env") {
      update("env", current.env, previous.env, value)
      continue
    }
    check(["string", "boolean", "number"].includes(typeof value))
    check(pinned[section].includes(key) || (Object.hasOwn(editable[section], key) && editable[section][key](value)))
    const old = previous[key]
    check(current[key] === old || current[key] === value)
    if (old !== value) {
      check(!pinned[section].includes(key) && typeof old === typeof value)
      current[key] = value
    }
  }
}

function readSettings(text) {
  const values = JSON.parse(text)
  check(isRecord(values) && !parseDocument(text, { schema: "json", logLevel: "silent" }).errors.length)
  return values
}

function cloneRecord(value) {
  if (Array.isArray(value)) return value.map(cloneRecord)
  if (value && typeof value === "object") {
    if (value instanceof Date) return new Date(value.getTime())
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
    for (const [key, item] of Object.entries(value)) copy[key] = cloneRecord(item)
    return copy
  }
  return value
}

function editTomlScalar(text, doc, key, value) {
  const expected = Object.assign(Object.create(null), doc, { [key]: value })
  const assignments = /^[ \t]*([\w-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*')[ \t]*=[ \t]*/gm
  const scalar = /(?:"""(?:\\[\s\S]|[^"\\]|"{1,2}(?!"))*?"{3,5}|'''[\s\S]*?'{3,5}|"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'|[^\s#"']+)(?=[ \t]*(?:#|\r?$))/my
  for (const match of text.matchAll(assignments)) {
    try {
      const spelling = match[1]
      if (spelling !== key && (!(spelling.startsWith('"') || spelling.startsWith("'")) || !Object.hasOwn(readToml(spelling + " = 0"), key))) continue
      const start = match.index + match[0].length
      scalar.lastIndex = start
      if (!scalar.test(text)) continue
      const edited = text.slice(0, start) + JSON.stringify(value) + text.slice(scalar.lastIndex)
      const parsed = readToml(edited)
      if (isDeepStrictEqual(parsed, expected)) return { text: edited, doc: parsed }
    } catch {
      continue
    }
  }
  check(false)
}

function plan(file, agent, previous, desired, enrolling) {
  check(lstatSync(file).isFile())
  const before = readFileSync(file, "utf8")
  const parse = agent === "codex" ? readToml : readSettings
  const current = parse(before)
  const next = agent === "codex" ? cloneRecord(current) : structuredClone(current)
  update(agent, next, previous, desired)
  if (agent === "codex" && enrolling) {
    for (const [key, value] of Object.entries(desired)) {
      if (Object.hasOwn(editable.codex, key)) editTomlScalar(before, current, key, typeof value === "string" ? "" : 0)
    }
  }
  if (isDeepStrictEqual(current, next)) return
  let after = before
  if (agent === "claude") {
    after = editJsonText(before, current, next)
    check(after && isDeepStrictEqual(readSettings(after), next))
  } else {
    let updated = current
    for (const [key, value] of Object.entries(desired)) {
      if (current[key] === value) continue
      const result = editTomlScalar(after, updated, key, value)
      after = result.text
      updated = result.doc
    }
    check(after && isDeepStrictEqual(updated, next))
  }
  return { file, before, after, agent }
}

export function syncSettings({ data, store, home, agentEnv }, config, mode = "sync", profile) {
  const receipt = join(data, "agent-settings-local.json")
  const releases = []
  try {
    const pairing = pairingKey(config)
    if (mode === "disable") {
      rmSync(receipt, { force: true })
      return "off"
    }
    const saved = JSON.parse(readText(receipt) ?? "null")
    if (!profile && saved?.pairing !== pairing) return "off"
    const key = profile ?? saved.key
    check(regularFile(store, template))
    const text = readFileSync(join(store, template), "utf8")
    check(JSON.parse(readFileSync(manifestFile(store), "utf8")).files[template] === hash(text))
    const profiles = readSettings(text)
    check(Object.hasOwn(profiles, key))
    const desired = profiles[key]
    check(isRecord(desired))
    const agents = ["codex", "claude"].filter(agent => Object.hasOwn(desired, agent))
    check(agents.length > 0 && agents.length === Object.keys(desired).length)
    const paths = Object.fromEntries(agents.map(agent => {
      const at = locations(agent, home, agentEnv)
      return [agent, agent === "codex" ? at.mcp.files[0] : join(at.home, "settings.json")]
    }))
    const previous = profile ? desired : saved.values
    check(profile || isDeepStrictEqual(paths, saved.paths))
    const edits = []
    for (const [agent, file] of Object.entries(paths)) {
      check(lstatSync(dirname(file)).isDirectory())
      if (mode !== "check") {
        const release = lockFile(file)
        check(release)
        releases.push(release)
      }
      const edit = plan(file, agent, previous[agent], desired[agent], Boolean(profile))
      if (edit) edits.push(edit)
    }
    if (mode === "check") return edits.length ? "pending" : "synced"
    for (const { file, before, after, agent } of edits) {
      check(!linkOnPath(data, "private/settings-backups"))
      writeFile(join(data, "private", "settings-backups", agent + "-" + hash(before)), before)
      check(lstatSync(file).isFile() && replaceIfUnchanged(places, file, before, after, 0o600))
    }
    if (profile || !isDeepStrictEqual(previous, desired))
      writeFile(receipt, JSON.stringify({ pairing, key, paths, values: desired }))
    return "synced"
  } catch {
    return "conflict"
  } finally {
    for (const release of releases) release()
  }
}
