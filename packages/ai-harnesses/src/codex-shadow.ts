/**
 * A shadow home shares Codex sessions, configuration and skills with the
 * main home. The shadow account and model cache remain private. Never
 * overwrite an existing regular file or alias the two account directories.
 */
import { lstat, mkdir, readdir, readlink, realpath, symlink, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"

const sharedDirectories = [
  "sessions", "archived_sessions", "sqlite", "shell_snapshots", "worktrees", "skills",
  "plugins", "cache", "logs", "mcp-oauth-locks", "thread-writer-locks",
]
const local = new Set(["auth.json", "auth.lock", "models_cache.json", "log", "memories", "tmp", ".DS_Store"])

function missing(error: unknown) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
}

async function ensureSymlink(target: string, name: string, from: string, to: string, isDir: boolean, hasLink: boolean) {
  if (hasLink) {
    const current = await readlink(to).catch(missing)
    if (current !== undefined) {
      if (resolve(target, current) === from) return
      await unlink(to).catch(missing)
    }
  }
  try {
    await symlink(from, to, isDir ? "junction" : "file")
  }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
    const raced = await lstat(to).catch(missing)
    if (raced && !raced.isSymbolicLink()) throw new Error("Conflicting Codex shadow home entry: " + name)
    if (!raced || resolve(target, await readlink(to)) !== from) throw error
  }
}

export async function linkSharedHome(home: string, shadow: string) {
  const create = (path: string) => mkdir(path, { recursive: true, mode: 0o700 })
  await Promise.all([create(home), create(shadow)])
  const [shared, target] = await Promise.all([realpath(home), realpath(shadow)])
  if (shared === target) throw new Error("Codex shadow home must be different from the shared home")
  const [auth, sharedEntries, targetEntries] = await Promise.all([
    lstat(join(target, "auth.json")).catch(missing),
    readdir(shared, { withFileTypes: true }),
    readdir(target, { withFileTypes: true }),
  ])
  if (auth && (!auth.isFile() || auth.nlink > 1)) throw new Error("Codex shadow auth.json must be a private file")

  const sharedMap = new Map<string, boolean>()
  for (const entry of sharedEntries) sharedMap.set(entry.name, entry.isDirectory())
  const targetMap = new Map<string, typeof targetEntries[number]>()
  for (const entry of targetEntries) targetMap.set(entry.name, entry)

  const setup: Array<() => Promise<unknown>> = []
  for (const name of ["models_cache.json", "auth.lock"]) {
    if (targetMap.get(name)?.isSymbolicLink()) setup.push(() => unlink(join(target, name)).catch(missing))
  }
  for (const name of sharedDirectories) {
    if (!sharedMap.get(name)) {
      sharedMap.set(name, true)
      setup.push(() => create(join(shared, name)))
    }
  }

  const work: Array<{ name: string, from: string, to: string, isDir: boolean, hasLink: boolean }> = []
  for (const [name, isDir] of sharedMap) {
    const from = join(shared, name)
    if (local.has(name) || from === target) continue
    const existing = targetMap.get(name)
    if (existing && !existing.isSymbolicLink()) throw new Error("Conflicting Codex shadow home entry: " + name)
    work.push({ name, from, to: join(target, name), isDir, hasLink: Boolean(existing) })
  }

  if (setup.length > 0) await Promise.all(setup.map(run => run()))
  if (work.length > 0) {
    await Promise.all(work.map(item => ensureSymlink(target, item.name, item.from, item.to, item.isDir, item.hasLink)))
  }
}

export function codexMarketplaceArg(shadow: string) {
  return "marketplaces.openai-bundled.source=" + JSON.stringify(join(shadow, ".tmp", "bundled-marketplaces", "openai-bundled"))
}
