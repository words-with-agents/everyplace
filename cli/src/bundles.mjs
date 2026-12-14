import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { linkOnPath, lockFile, nameKey, segmentProblem, skillBudget } from "skillrc/io"
import { agentSkillDirs, hash, lexists, PRIVATE_BUNDLES, readLink, SKILL_NAME, writeFile } from "./files.mjs"
import { containsSecret, SENSITIVE_FILE } from "./redaction.mjs"
import { inspectSidecars } from "./sidecars.mjs"
import { validatePrivateSkill } from "./skill-folder.mjs"

const HELP = `everyplace bundles list
everyplace bundles adopt <name> <folder> [--snapshot] [--approve <digest>]
everyplace bundles identity
everyplace bundles allow|revoke <name> <receiving computer id>
everyplace bundles restore <name> <trusted SSH host> <source:revision>
everyplace bundles cancel <name>
Preview one skill or a directory of skills before saving a private copy on this computer.`

export function folderFiles(source) {
  const root = resolve(source)
  if (!lstatSync(root).isDirectory()) throw new Error("Choose a real directory.")
  const prefix = lexists(join(root, "SKILL.md")) ? basename(root) + "/" : ""
  const files = new Map()
  inspectSidecars(root, (path, stat) => {
    if (stat.isDirectory()) return
    if (!stat.isFile()) throw new Error("Only regular files can enter a bundle.")
    files.set(prefix + path, { bytes: readFileSync(join(root, path)), execute: stat.mode & 0o111 })
  })
  return files
}

export function inspect(files) {
  const budget = skillBudget()
  const paths = [...files.keys()].sort()
  const keys = new Map()
  const skills = new Set()
  const manifest = {}
  for (const path of paths) {
    const parts = path.split("/")
    const [name] = parts
    if (!SKILL_NAME.test(name) || parts.length < 2 || parts.some(p => segmentProblem(p) || SENSITIVE_FILE.test(p) || p === "node_modules"))
      throw new Error("Unsafe path or private file in the bundle.")
    let prefix = ""
    for (const part of parts) {
      prefix = prefix ? prefix + "/" + part : part
      const key = nameKey(prefix)
      if ((keys.has(key) && keys.get(key) !== prefix) || (prefix !== path && files.has(prefix)))
        throw new Error("Overlapping bundle paths.")
      keys.set(key, prefix)
    }
    const { bytes, execute } = files.get(path)
    budget.depth(path)
    budget.file(bytes.length)
    if (containsSecret(path) || containsSecret(bytes.toString("utf8"))) throw new Error("Remove private credentials before importing.")
    skills.add(name)
    manifest[path] = [hash(bytes), execute]
  }
  if (!skills.size) throw new Error("No skills found.")
  for (const name of skills) {
    const body = files.get(name + "/SKILL.md")
    if (!body) throw new Error("Missing SKILL.md in " + name)
    validatePrivateSkill(name, new TextDecoder("utf-8", { fatal: true }).decode(body.bytes))
  }
  return { files, manifest, skills, digest: hash(JSON.stringify(manifest)) }
}

export function install(dir, bundle, links) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const unlock = lockFile(join(dir, "current"))
  if (!unlock) throw new Error("Another bundle operation is running.")
  const added = []
  try {
    if (lexists(join(dir, "current"))) throw new Error("This bundle already exists.")
    const revision = mkdtempSync(join(dir, "revision-"))
    try {
      for (const [path, { bytes, execute }] of bundle.files)
        writeFile(join(revision, "files", path), bytes, 0o600 | execute)
      writeFile(join(revision, "baseline.json"), JSON.stringify(bundle.manifest))
      for (const [link, target] of links) {
        mkdirSync(dirname(link), { recursive: true })
        symlinkSync(target, link)
        added.push(link)
      }
      symlinkSync(basename(revision), join(dir, "current"))
    } catch (error) {
      for (const link of added) if (readLink(link) === links.get(link)) unlinkSync(link)
      rmSync(revision, { recursive: true, force: true })
      throw error
    }
  } finally {
    unlock()
  }
}

export function destinations(where, dir, bundle, log, applying, snapshot) {
  const links = new Map()
  for (const path of Object.keys(bundle.manifest)) log(path)
  for (const home of snapshot ? [] : agentSkillDirs(where.home)) {
    for (const skill of bundle.skills) {
      const link = join(home, skill)
      const occupied = lexists(link) || linkOnPath(where.home, relative(where.home, link))
      log((occupied ? "occupied " : "link ") + link)
      if (occupied && applying) throw new Error("Skill destination occupied: " + link)
      links.set(link, join(dir, "current/files", skill))
    }
  }
  return links
}

export function bundles(argv, where, io) {
  const { log } = io
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    approve: { type: "string" }, snapshot: { type: "boolean" }, help: { type: "boolean" },
  } })
  const [action, name, source] = positionals
  const root = resolve(where.data, PRIVATE_BUNDLES)
  if (!action || values.help) {
    log(HELP)
    return 0
  }
  if (linkOnPath(where.data, PRIVATE_BUNDLES)) throw new Error("Unsafe bundle store.")
  if (action === "list") {
    if (lexists(root)) for (const item of readdirSync(root, { withFileTypes: true })) {
      if (item.isDirectory() && readLink(join(root, item.name, "current"))) log(item.name)
    }
    return 0
  }
  if (["allow", "revoke", "restore", "identity", "serve", "cancel"].includes(action)) {
    if (values.snapshot !== undefined || values.approve !== undefined)
      throw new Error("Use --snapshot and --approve only with bundles adopt.")
    return import("./bundle-transfer.mjs").then(({ transfer }) => transfer(positionals, where, root, io))
  }
  if (action !== "adopt" || positionals.length !== 3 || !SKILL_NAME.test(name)) throw new Error(HELP)
  const dir = join(root, name)
  if (linkOnPath(root, name)) throw new Error("Unsafe bundle directory.")
  const bundle = inspect(folderFiles(source))
  const links = destinations(where, dir, bundle, log, Boolean(values.approve), values.snapshot)
  const approval = hash(JSON.stringify([dir, bundle.digest, [...links.keys()]]))
  if (!values.approve) {
    log("Review the files and destinations, then repeat with --approve " + approval)
    return 0
  }
  if (values.approve !== approval) throw new Error("The bundle changed. Preview it again.")
  install(dir, bundle, links)
  log("Saved private bundle " + name + " " + bundle.digest)
  return 0
}
