import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Where agents look for user skills. Loadout links its copy into each one that has no skill by that name. */
export const agentSkillDirs = (home) => [join(home, ".claude", "skills"), join(home, ".agents", "skills")]

const hash = (text) => createHash("sha256").update(text).digest("hex")
const readOrNull = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null)
const lexists = (path) => {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.loadout-${randomUUID()}`)
  // Scripts land as plain files: never executable, never run.
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 })
  renameSync(tmp, path)
}

/** The files and links a workspace's items become, relative to the store. Unsafe names are skipped. */
export function plan(items) {
  const files = new Map()
  const skills = []
  const skipped = []
  const connections = []
  for (const item of items) {
    if (item.kind === "skill" && SKILL_NAME.test(item.name)) {
      files.set(`skills/${item.name}/SKILL.md`, item.body)
      skills.push(item.name)
    } else if ((item.kind === "script" || item.kind === "instruction") && FILE_NAME.test(item.name) && !item.name.includes("..")) {
      files.set(`${item.kind}s/${item.name}`, item.body)
    } else if (item.kind === "connection") {
      connections.push({ name: item.name, url: item.body.trim(), source: item.source })
    } else {
      skipped.push(item.name)
    }
  }
  files.set("connections.json", JSON.stringify(connections, null, 2) + "\n")
  return { files, skills, skipped }
}

/**
 * Writes items into `store` and links skills into the agents' folders under `home`. It only replaces
 * or removes a file it wrote and nobody changed since; anything else is kept and reported.
 */
export function apply({ items, store, home, project }) {
  const manifestPath = join(store, ".loadout-manifest.json")
  const manifest = JSON.parse(readOrNull(manifestPath) ?? '{"files":{},"links":{}}')
  const { files, skills, skipped } = plan(items)
  const report = { written: [], removed: [], kept: [], linked: [], skipped }
  const links = agentSkillDirs(home).flatMap(dir =>
    skills.map(name => [join(dir, name), join(store, "skills", name)]),
  )
  if (project) {
    // Only the local watcher chooses a project. No path or command comes from the website.
    const instructions = [...files].filter(([path]) => path.startsWith("instructions/")).map(([, text]) => text)
    const servers = items.filter(item => item.kind === "connection").map(({ name, body, id }) => ({
      // Catalog display names can contain spaces. Keep each client key stable across syncs.
      name: /^[A-Za-z0-9_-]+$/.test(name) ? name : name.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32) + "-" + id,
      body,
    }))
    const add = (name, body) => {
      files.set(`project/${name}`, body)
      links.push([join(project, name), join(store, "project", name)])
    }
    if (instructions.length) {
      add("AGENTS.md", instructions.join("\n\n"))
      add("CLAUDE.md", instructions.join("\n\n"))
    }
    if (servers.length) {
      const mcpServers = Object.fromEntries(servers.map(({ name, body }) => [name, { type: "http", url: body.trim() }]))
      add(".mcp.json", JSON.stringify({ mcpServers }, null, 2) + "\n")
      const toml = servers.map(({ name, body }) =>
        `[mcp_servers.${JSON.stringify(name)}]\nurl = ${JSON.stringify(body.trim())}\n`,
      )
      const codex = join(project, ".codex")
      if (lexists(codex) && !lstatSync(codex).isDirectory()) report.kept.push(codex)
      else add(".codex/config.toml", toml.join("\n"))
    }
  }
  const nextFiles = {}

  for (const [rel, text] of files) {
    const path = join(store, rel)
    const onDisk = readOrNull(path)
    const ours = manifest.files[rel]
    if (onDisk !== null && hash(onDisk) === hash(text)) {
      nextFiles[rel] = hash(text)
    } else if (onDisk !== null && (!ours || hash(onDisk) !== ours)) {
      report.kept.push(path)
      if (ours) nextFiles[rel] = ours
    } else {
      writeFile(path, text)
      nextFiles[rel] = hash(text)
      report.written.push(path)
    }
  }
  for (const [rel, ours] of Object.entries(manifest.files)) {
    if (files.has(rel)) continue
    const path = join(store, rel)
    const onDisk = readOrNull(path)
    if (onDisk === null) continue
    if (hash(onDisk) !== ours) {
      report.kept.push(path)
      continue
    }
    rmSync(path)
    report.removed.push(path)
    if (rel.startsWith("skills/")) {
      try {
        rmdirSync(dirname(path))
      } catch {}
    }
  }

  const nextLinks = {}
  for (const [link, target] of links) {
    if (lexists(link)) {
      if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) nextLinks[link] = target
      else report.kept.push(link)
      continue
    }
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(target, link, lstatSync(target).isDirectory() ? "dir" : "file")
    nextLinks[link] = target
    report.linked.push(link)
  }
  removeLinks(manifest.links, nextLinks, report.removed)
  writeFile(manifestPath, JSON.stringify({ files: nextFiles, links: nextLinks }, null, 2) + "\n")
  return report
}

export function detach(store) {
  const manifest = readOrNull(join(store, ".loadout-manifest.json"))
  if (manifest) removeLinks(JSON.parse(manifest).links, {}, [])
}

function removeLinks(links, nextLinks, removed) {
  for (const [link, target] of Object.entries(links)) {
    if (nextLinks[link]) continue
    if (lexists(link) && lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) {
      rmSync(link)
      removed.push(link)
    }
  }
}

export function describe(report, store, home) {
  const show = (path) => (path.startsWith(store) ? relative(store, path) : "~/" + relative(home, path))
  const lines = []
  for (const path of report.written) lines.push(`wrote ${show(path)}`)
  for (const path of report.linked) lines.push(`linked ${show(path)}`)
  for (const path of report.removed) lines.push(`removed ${show(path)}`)
  for (const path of report.kept) lines.push(`kept ${show(path)}: it was changed on this computer or is not Loadout's`)
  for (const name of report.skipped) lines.push(`skipped ${name}: its name is not a safe file name`)
  return lines
}
