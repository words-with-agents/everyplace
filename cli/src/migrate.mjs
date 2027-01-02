import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative, sep } from "node:path"
import { parseMcpFile } from "skillrc/definitions"
import { isRecord, isStringList, readTargetManifest, readText, withoutBom } from "skillrc/io"
import { loadState } from "skillrc/sync"
import { agentSkillDirs, hasDuplicateJsonKeys, hash, isPrivateBundleSkill, manifestFile, readLink, MAX_BODY, SKILL_NAME } from "./files.mjs"
import { attachmentDigest, inspectSidecars, isAttachment, isSidecarIndex } from "./sidecars.mjs"
import { antigravityServers, claudeServers, codexServers, doctorMcp } from "./doctor-mcp.mjs"
import { locations } from "./agent-files.mjs"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"

export { doctorMcp }

const requireHere = createRequire(import.meta.url)
let yamlMod
const loadYaml = () => (yamlMod ??= requireHere("yaml"))

const MAX_ENTRIES = 200
const MANIFEST = /^\.(.+)-manifest\.json$/
const SIMPLE_LINE = /^([A-Za-z0-9_-]+):[ \t]+(.+?)[ \t]*$/
const COMPLEX_VALUE = /^['"|>[\]{}&*!%@`?,:-]|['"|>[\]{}#]|:(?:\s|$)/
const NON_STRING_SCALAR = /^(?:null|true|false|~)$/i
const NUMERIC_START = /^[+-]?[\d.]/

function hasControlChar(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) return true
  }
  return false
}

/** Fast path for simple unquoted single-line YAML frontmatter; falls back to full YAML parsing on anything complex. */
export function parseSkillFrontmatter(front) {
  if (!front) return { valid: false, name: undefined }
  if (!hasControlChar(front)) {
    const seen = new Set()
    let name
    let description
    let fast = true
    const lines = front.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!line) continue
      const match = SIMPLE_LINE.exec(line)
      if (!match) {
        fast = false
        break
      }
      const key = match[1]
      const value = match[2]
      if (seen.has(key) || NON_STRING_SCALAR.test(key) || NUMERIC_START.test(key) || COMPLEX_VALUE.test(value)) {
        fast = false
        break
      }
      seen.add(key)
      if (key === "name" || key === "description") {
        if (NON_STRING_SCALAR.test(value) || NUMERIC_START.test(value)) {
          fast = false
          break
        }
        if (key === "name") name = value
        else description = value
      }
    }
    if (fast) {
      if (typeof description !== "string" || !description.trim()) return { valid: false, name: undefined }
      return { valid: true, name }
    }
  }
  const doc = loadYaml().parseDocument(front)
  const description = doc.get("description")
  if (doc.errors.length || typeof description !== "string" || !description.trim()) {
    return { valid: false, name: undefined }
  }
  return { valid: true, name: doc.get("name") }
}

function readProfiles(file, profile) {
  const text = withoutBom(readText(file) ?? "")
  const invalid = "Expected a JSON object with unique Executor profile names in --profiles."
  let root
  try {
    root = JSON.parse(text)
  } catch {
    throw new Error(invalid)
  }
  // Reject duplicate profile keys instead of letting the last assignment win.
  if (!isRecord(root) || hasDuplicateJsonKeys(text)) {
    throw new Error(invalid)
  }
  const owners = new Map()
  for (const [owner, names] of Object.entries(root)) {
    if (!owner.trim() || owner.trim() !== owner || owner.length > 60 || !isStringList(names) || names.some(name => name.length > 64 || !SKILL_NAME.test(name))) {
      throw new Error("Use Executor profile names of 1–60 characters and lists of skill names in --profiles.")
    }
    for (const name of names) {
      if (owners.has(name)) throw new Error(`${name} is listed more than once in --profiles.`)
      owners.set(name, owner)
    }
  }
  if (!Object.hasOwn(root, profile)) throw new Error(`Unknown Executor profile ${profile} in --profiles.`)
  return owners
}

/** Lists local skills and configured MCP servers without changing agent files. */
export function inventory({ home, store, env = {}, withSidecars = false, profile, profiles }) {
  const owners = profiles && readProfiles(profiles, profile)
  const show = (path) => (path === home || path.startsWith(home + sep) ? join("~", relative(home, path)) : path)
  const stateHome = env.XDG_STATE_HOME?.startsWith("/") ? env.XDG_STATE_HOME : join(home, ".local", "state")
  const configHome = env.XDG_CONFIG_HOME?.startsWith("/") ? env.XDG_CONFIG_HOME : join(home, ".config")
  const places = (program) => Object.freeze({ program, state: join(stateHome, program), config: join(configHome, program) })
  const problems = []

  const everyplaceLinks = JSON.parse(readText(manifestFile(store)) ?? '{"links":{}}').links
  const states = new Map()
  const found = new Map()
  const dirCache = new Map()
  for (const dir of [...agentSkillDirs(home), join(home, ".codex", "skills")]) {
    if (!existsSync(dir)) continue
    const entries = readdirSync(dir, { withFileTypes: true })
    const managers = entries.flatMap((entry) => {
      const program = MANIFEST.exec(entry.name)?.[1]
      if (!program) return []
      const warnings = []
      const { links } = readTargetManifest(places(program), dir, warnings)
      if (!states.has(program)) states.set(program, loadState(places(program), { warnings }))
      problems.push(...warnings.map(() => `${show(join(dir, entry.name))} could not be read`))
      return [{ program, links }]
    })
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue
      const path = join(dir, entry.name)
      const at = { path: show(path), problems: [], sidecars: [], sensitive: [], manager: null }
      for (const { program, links } of managers) if (links[entry.name]) at.manager = { program, source: links[entry.name].source }
      if (everyplaceLinks[path] && readLink(path) === everyplaceLinks[path]) at.manager = { program: "everyplace" }
      readSkill(path, entry.name, at, states.get(at.manager?.program), dirCache)
      found.set(entry.name, [...(found.get(entry.name) ?? []), at])
    }
  }

  const skills = [...found].map(([name, locations]) => {
    const skill = { name, locations: locations.map((at) => at.path), manager: locations.find((at) => at.manager)?.manager ?? null }
    const problems = new Set(locations.flatMap((at) => at.problems))
    if (new Set(locations.map((at) => at.hash)).size > 1) problems.add(`SKILL.md differs between ${skill.locations.join(" and ")}`)
    skill.sidecars = [...new Set(locations.flatMap((at) => at.sidecars))]
    if (new Set(locations.map(at => attachmentDigest(at.sidecars))).size > 1) problems.add("local file lists differ between agents")
    skill.sensitive = [...new Set(locations.flatMap((at) => at.sensitive))]
    if (skill.sidecars.length && !withSidecars) problems.add("has sidecar files; see docs/skill-sidecars.md before importing")
    if (owners && !owners.has(name)) problems.add("not assigned to an Executor profile")
    else if (owners && owners.get(name) !== profile) problems.add("assigned to another Executor profile")
    skill.problems = [...problems]
    // The body never reaches the report, only a bundle the user asked for.
    Object.defineProperty(skill, "body", { value: locations[0].body, enumerable: false })
    return skill
  }).sort((a, b) => a.name.localeCompare(b.name))

  const isPortable = (name, server) => name in parseMcpFile({ program: "everyplace" }, JSON.stringify({ mcpServers: { [name]: server } })).servers
  const mcp = [
    ...claudeServers(home, show, problems, undefined, isPortable),
    ...codexServers(locations("codex", home).mcp.files[0], problems, isPortable),
    ...antigravityServers(home, show, problems, isPortable),
  ]
  return { skills, mcp, problems, profile }
}

function analyzeSkillDir(dir, cache) {
  if (cache?.has(dir)) return cache.get(dir)
  const analysis = { problems: [], sidecars: [], sensitive: [], frontmatterValid: false, frontmatterName: undefined }
  if (isPrivateBundleSkill(dir)) {
    analysis.privateBundle = true
  } else {
    const file = join(dir, "SKILL.md")
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > MAX_BODY) {
      analysis.missingOrLarge = stat?.isFile() ? "SKILL.md is over 256 KiB" : "needs a regular SKILL.md file"
    } else {
      const body = readText(file)
      analysis.body = body
      analysis.hash = hash(body)
      try {
        inspectSidecars(dir, (rel, entryStat) => {
          if (rel === "SKILL.md") return
          if (isSidecarIndex(rel) || (!entryStat.isDirectory() && !isAttachment(rel, entryStat))) {
            analysis.problems.push("has links, special files or reserved names that cannot be imported")
          }
          if (entryStat.isDirectory()) return
          if (SENSITIVE_FILE.test(rel.split("/").at(-1))) analysis.sensitive.push(rel)
          else analysis.sidecars.push(rel)
        })
      } catch (error) {
        analysis.problems.push(`cannot inventory local files: ${error.message}`)
      }
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)?.[1]
      const parsed = parseSkillFrontmatter(front)
      if (!parsed.valid) {
        analysis.problems.push("needs frontmatter with a name and description")
      } else {
        analysis.frontmatterValid = true
        analysis.frontmatterName = parsed.name
      }
      if (/<!--\s*private\b/i.test(body)) analysis.problems.push("SKILL.md is marked private")
      if (/^<{7}( |$)/m.test(body)) analysis.problems.push("has conflict markers")
      if (containsSecret(body)) analysis.problems.push("SKILL.md may hold a secret or account id")
      if (analysis.sensitive.length) analysis.problems.push("has a file that may hold a secret")
    }
  }
  cache?.set(dir, analysis)
  return analysis
}

function readSkill(path, name, at, state, cache) {
  let dir
  try {
    dir = realpathSync(path)
  } catch {
    at.problems.push("is a broken link")
    return
  }
  const analysis = analyzeSkillDir(dir, cache)
  if (analysis.privateBundle) {
    at.problems.push("installed from a private bundle")
    return
  }
  if (at.manager?.program === "everyplace") at.problems.push("already synced by Everyplace")
  if (state?.conflicts?.[name]) at.problems.push(`has a merge conflict in ${at.manager.program}`)
  if (analysis.missingOrLarge) {
    at.problems.push(analysis.missingOrLarge)
    return
  }
  at.body = analysis.body
  at.hash = analysis.hash
  at.sidecars.push(...analysis.sidecars)
  at.sensitive.push(...analysis.sensitive)
  at.problems.push(...analysis.problems)
  if (analysis.frontmatterValid && (analysis.frontmatterName !== name || name.length > 64 || !SKILL_NAME.test(name))) {
    at.problems.push("its frontmatter name must match a lowercase folder name")
  }
}

/** The import file for Everyplace's Import dialog: the selected skills' SKILL.md text, nothing else. */
export function writeBundle(report, selected, out) {
  const rows = [...new Set(selected)].map((name) => {
    const skill = report.skills.find((skill) => skill.name === name)
    if (!skill) throw new Error(`No skill named ${name} in ~/.claude/skills, ~/.agents/skills or ~/.codex/skills.`)
    if (skill.problems.length) throw new Error(`${name} can't be bundled: ${skill.problems.join("; ")}.`)
    return {
      kind: "skill", name, body: skill.body,
      ...(report.profile && { profile: report.profile }),
      ...(skill.sidecars.length && { localFiles: attachmentDigest(skill.sidecars) }),
    }
  })
  if (rows.length === 0) throw new Error("No skill is ready to bundle.")
  if (rows.length > MAX_ENTRIES) throw new Error(`Everyplace imports up to ${MAX_ENTRIES} entries per file. Choose fewer skills.`)
  const json = JSON.stringify(rows, null, 2) + "\n"
  if (Buffer.byteLength(json) > 1024 ** 2) throw new Error("Everyplace imports up to 1 MiB per file. Choose fewer skills.")
  if (existsSync(out)) throw new Error(`${out} exists. Choose a new file.`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, json, { flag: "wx", mode: 0o600 })
  return rows.length
}

export function describeInventory(report) {
  const lines = [`Skills (${report.skills.length})`]
  for (const skill of report.skills) {
    const from = skill.manager?.source ? ` from ${skill.manager.program} source ${skill.manager.source}` : skill.manager ? ` from ${skill.manager.program}` : ""
    lines.push(skill.problems.length
      ? `  blocked  ${skill.name}${from}: ${skill.problems.join("; ")}`
      : `  ready    ${skill.name}${from} (${skill.locations.join(", ")})`)
  }
  lines.push(`MCP servers (${report.mcp.length}). Everyplace saves only an HTTPS address; sign in again in each agent.`)
  for (const server of report.mcp) {
    const state = server.disabled ? " (disabled)" : ""
    const where = server.host ? ` ${server.host}` : ""
    const auth = server.auth.length ? `: ${server.auth.join(", ")}` : ""
    lines.push(`  ${server.agent} ${server.scope} ${server.name}${state} (${server.transport}${where})${auth}`)
  }
  for (const problem of report.problems) lines.push(problem)
  lines.push(report.profile
    ? `Nothing was changed. To bundle ready skills for the Executor profile ${report.profile}, repeat this command with --skill <name> --out <file>.`
    : "Nothing was changed. Bundle ready skills with: everyplace migrate --skill <name> --out <file>")
  return lines
}
