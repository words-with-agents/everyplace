import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join, relative, resolve } from "node:path"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { agentSkillDirs, hash, lexists, linkOnPath, PRIVATE_BUNDLES, readLink, regularFile, SKILL_NAME, writeFile } from "./files.mjs"

const requireHere = createRequire(import.meta.url)
let ioMod, sidecarsMod, bundleFilesMod
const loadIo = () => (ioMod ??= requireHere("skillrc/io"))
const loadSidecars = () => (sidecarsMod ??= requireHere("./sidecars.mjs"))
const loadBundleFiles = () => (bundleFilesMod ??= requireHere("./bundle-files.mjs"))

const HELP = `everyplace bundles list
everyplace bundles adopt <name> <folder-or-tar> [--snapshot] [--approve <digest>]
everyplace bundles update <name> <folder-or-tar> [--keep <path>] [--take <path>] [--approve <digest>]
everyplace bundles rollback <name> [--approve <digest>]
everyplace bundles identity
everyplace bundles allow|revoke <name> <receiving computer id>
everyplace bundles restore <name> <trusted SSH host> <source:revision>
everyplace bundles cancel <name>
Preview one skill or a directory of skills before saving a private copy on this computer.`

function currentMatches(dir, current) {
  const liveId = readLink(join(dir, "current"))
  if (liveId !== current.id || !/^revision-[a-zA-Z0-9]+$/.test(liveId) || !regularFile(dir, liveId + "/baseline.json"))
    return false
  const root = join(dir, liveId, "files")
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false
  const expected = current.manifest
  const expectedCount = Object.keys(expected).length
  let matched = 0
  let ok = true
  try {
    loadSidecars().inspectSidecars(root, (path, stat) => {
      if (!ok || stat.isDirectory()) return
      if (!stat.isFile()) {
        ok = false
        return
      }
      const entry = expected[path]
      if (!entry || (stat.mode & 0o111) !== entry[1] || hash(readFileSync(join(root, path))) !== entry[0]) {
        ok = false
        return
      }
      matched++
    })
  } catch {
    return false
  }
  return ok && matched === expectedCount
}

export function install(dir, bundle, links, current) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const unlock = loadIo().lockFile(join(dir, "current"))
  if (!unlock) throw new Error("Another bundle operation is running.")
  const active = join(dir, "current")
  const added = []
  const dropped = []
  try {
    if (!current && lexists(active)) throw new Error("This bundle already exists.")
    const revision = mkdtempSync(join(dir, "revision-"))
    try {
      for (const [path, { bytes, execute }] of bundle.files)
        writeFile(join(revision, "files", path), bytes, 0o600 | execute)
      writeFile(join(revision, "baseline.json"), JSON.stringify(bundle.manifest))
      const previous = current && !current.damaged ? { id: current.id, digest: current.digest } : undefined
      writeFile(join(revision, "history.json"), JSON.stringify({
        validationVersion: loadBundleFiles().VALIDATION_VERSION,
        previous,
        upstream: current ? bundle.upstream : bundle.manifest,
      }))
      if (current) {
        if (current.damaged) {
          const live = loadBundleFiles().saved(dir, undefined, { allowDamaged: true })
          if (live.id !== current.id || live.digest !== current.digest) throw new Error("The installation changed during review.")
        } else if (!currentMatches(dir, current)) {
          throw new Error("The installation changed during review.")
        }
      }
      for (const [link, target] of links) {
        if (current && readLink(link) === target) {
          if (!bundle.skills.has(basename(link))) {
            unlinkSync(link)
            dropped.push(link)
          }
          continue
        }
        mkdirSync(dirname(link), { recursive: true })
        symlinkSync(target, link)
        added.push(link)
      }
      if (current) {
        const pointer = join(revision, "next")
        symlinkSync(basename(revision), pointer)
        renameSync(pointer, active)
      } else symlinkSync(basename(revision), active)
    } catch (error) {
      for (const link of added) if (readLink(link) === links.get(link)) unlinkSync(link)
      for (const link of dropped) if (!lexists(link)) symlinkSync(links.get(link), link)
      rmSync(revision, { recursive: true, force: true })
      throw error
    }
  } finally {
    unlock()
  }
}

export function destinations(where, dir, bundle, log, applying, snapshot, current) {
  const links = new Map()
  if (!current) for (const path of Object.keys(bundle.manifest)) log(path)
  for (const home of snapshot ? [] : agentSkillDirs(where.home)) {
    const target = skill => join(dir, "current/files", skill)
    if (current && ![...current.skills].some(skill => readLink(join(home, skill)) === target(skill))) continue
    if (linkOnPath(where.home, relative(where.home, home))) throw new Error("Unsafe agent directory.")
    for (const skill of new Set([...bundle.skills, ...(current?.skills ?? [])])) {
      const link = join(home, skill)
      const owned = current?.skills.has(skill) && readLink(link) === target(skill)
      if (!owned && !bundle.skills.has(skill)) continue
      const occupied = !owned && lexists(link)
      if (!owned || !bundle.skills.has(skill)) log((occupied ? "occupied " : owned ? "unlink " : "link ") + link)
      if (occupied && applying) throw new Error("Skill destination occupied: " + link)
      links.set(link, target(skill))
    }
  }
  return links
}

export async function bundles(argv, where, io) {
  const { log } = io
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    keep: { type: "string", multiple: true }, take: { type: "string", multiple: true },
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
    const { transfer } = await import("./bundle-transfer.mjs")
    return transfer(positionals, where, root, io)
  }
  if (!["adopt", "update", "rollback"].includes(action) || !name || !SKILL_NAME.test(name)
    || positionals.length !== (action === "rollback" ? 2 : 3) || (values.snapshot && action !== "adopt")
    || ((values.keep || values.take) && action !== "update")) throw new Error(HELP)
  const dir = join(root, name)
  if (linkOnPath(root, name)) throw new Error("Unsafe bundle directory.")
  const { incoming, saved } = await import("./bundle-files.mjs")
  const bundleUpdate = action === "adopt" ? undefined : await import("./bundle-update.mjs")
  const current = action === "adopt" ? undefined : saved(dir, undefined, { allowDamaged: action === "rollback" })
  const bundle = action === "rollback" ? bundleUpdate.rollback(dir, current) : current ? bundleUpdate.update(current, source, values, log) : incoming(source)
  if (current?.damaged) {
    log("The active revision is damaged. Review the files to restore:")
    for (const path of bundle.files.keys()) log("restore " + path)
  } else if (current) bundleUpdate.changes(current, bundle, log)
  const links = destinations(where, dir, bundle, log, Boolean(values.approve), values.snapshot, current)
  if (action === "update" && current.digest === bundle.digest && isDeepStrictEqual(current.upstream, bundle.upstream)
    && [...links].every(([link, target]) => readLink(link) === target)) {
    log("Private bundle " + name + " is unchanged.")
    return 0
  }
  const approval = hash(JSON.stringify([dir, action, current?.id, current?.digest, bundle.upstream, bundle.digest, [...links.keys()]]))
  if (!values.approve) {
    log("Review the files and destinations, then repeat with --approve " + approval)
    return 0
  }
  if (values.approve !== approval) throw new Error("The bundle changed. Preview it again.")
  install(dir, bundle, links, current)
  log("Saved private bundle " + name + " " + bundle.digest)
  return 0
}
