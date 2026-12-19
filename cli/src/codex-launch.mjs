#!/usr/bin/env node
// Copied to <pool>/codex/launch.mjs, so it imports Node built-ins only.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"

// Same layout as ai-harnesses' Codex shadow home: sessions, config and skills are shared, the sign-in is not.
const sharedDirectories = [
  "sessions", "archived_sessions", "sqlite", "shell_snapshots", "worktrees", "skills",
  "plugins", "cache", "logs", "mcp-oauth-locks", "thread-writer-locks",
]
const local = new Set(["auth.json", "auth.lock", "models_cache.json", "log", "memories", "tmp", ".DS_Store"])
const alias = /^[a-z0-9][a-z0-9_-]{0,47}$/

/** The Codex home every account shares: `CODEX_HOME` or `~/.codex`. */
export const sharedCodexHome = env => resolve(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"))

/** Links everything but the sign-in and model cache from the shared Codex home into one account's home. */
export function linkSharedHome(home, shadow) {
  for (const dir of [home, shadow]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const [shared, target] = [realpathSync(home), realpathSync(shadow)]
  if (shared === target) throw new Error("A Codex account home must be different from the shared Codex home")
  const auth = lstatSync(join(target, "auth.json"), { throwIfNoEntry: false })
  if (auth && (!auth.isFile() || auth.nlink > 1)) throw new Error("A Codex account's auth.json must be a private file")
  for (const name of ["models_cache.json", "auth.lock"]) {
    if (lstatSync(join(target, name), { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(join(target, name))
  }
  for (const name of sharedDirectories) mkdirSync(join(shared, name), { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(shared, { withFileTypes: true })) {
    const from = join(shared, entry.name)
    if (local.has(entry.name) || from === target) continue
    const to = join(target, entry.name)
    const existing = lstatSync(to, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isSymbolicLink()) throw new Error("Conflicting entry in a Codex account home: " + entry.name)
      if (resolve(target, readlinkSync(to)) === from) continue
      unlinkSync(to)
    }
    symlinkSync(from, to, entry.isDirectory() ? "junction" : "file")
  }
}

function pinnedCodex(pool) {
  try {
    const picked = JSON.parse(readFileSync(join(pool, "selection.json"), "utf8"))?.codex
    return typeof picked === "string" && picked !== "auto" && alias.test(picked) ? picked : undefined
  } catch {
    return undefined
  }
}

/** The profiles a launch may use: the one on the command line, or the shared config's default. */
function profiles(home, args) {
  const named = []
  for (const [i, arg] of args.entries()) {
    if (arg === "-p" || arg === "--profile") named.push(args[i + 1])
    else if (arg.startsWith("--profile=")) named.push(arg.slice(10))
  }
  let config = ""
  try {
    config = readFileSync(join(home, "config.toml"), "utf8")
  } catch {}
  const top = config.split(/^\s*\[/m)[0].match(/^\s*profile\s*=\s*"([^"]+)"/m)?.[1]
  return [...new Set([...named, top].filter(name => name && /^[\w-]+$/.test(name)))]
}

const toml = value => JSON.stringify(value)

/**
 * What `codex` runs with on this computer. With a fixed account, Codex uses that account's home and goes
 * straight to ChatGPT, even when the shared config sends Codex through a proxy. Otherwise nothing changes.
 */
export function codexCommand(pool, args, env) {
  const picked = pinnedCodex(pool)
  if (!picked) return { args, env }
  const home = join(pool, "codex", picked)
  if (!lstatSync(join(home, "auth.json"), { throwIfNoEntry: false })?.isFile())
    throw new Error(`This computer is set to Codex account ${picked}, which isn't signed in here. Run everyplace accounts use codex auto, or everyplace accounts login codex ${picked}.`)
  // A Codex started from a fixed account's session inherits that account's home, not the shared one.
  const shared = sharedCodexHome(env).startsWith(join(pool, "codex") + sep) ? sharedCodexHome({ HOME: env.HOME }) : sharedCodexHome(env)
  linkSharedHome(shared, home)
  const direct = ["model_provider=\"openai\"", "openai_base_url=" + toml("https://chatgpt.com/backend-api/codex"), "cli_auth_credentials_store=\"file\""]
  for (const name of profiles(shared, args)) direct.push(`profiles.${name}.model_provider="openai"`)
  const marketplace = "marketplaces.openai-bundled.source=" + toml(join(home, ".tmp", "bundled-marketplaces", "openai-bundled"))
  const clean = { ...env, CODEX_HOME: home }
  delete clean.OPENAI_BASE_URL
  return { args: [...[marketplace, ...direct].flatMap(value => ["-c", value]), ...args], env: clean }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    if (!process.execve) throw new Error("Use Node.js 24 on Linux or macOS")
    const { args, env } = codexCommand(dirname(import.meta.dirname), process.argv.slice(2), process.env)
    process.execve("/usr/bin/env", ["env", "codex", ...args], env)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
