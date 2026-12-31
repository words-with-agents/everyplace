#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

const aliasPattern = /^[a-z0-9][a-z0-9_-]{0,47}$/
const PROFILE_KEY = /(?:^|[\r\n])\uFEFF?[ \t]*['"]?profile['"]?[ \t]*=/

// Keep `from "..."` comment markers so `accounts.mjs` rewrites them in source checkouts;
// esbuild strips the comments while bundling the static dynamic imports for packed CLIs.
function resolveRewritten(marker) {
  const match = /from ("(?:[^"\\]|\\.)*")/.exec(marker.toString())
  if (!match) return undefined
  const spec = JSON.parse(match[1])
  return spec === "smol-toml" || spec.startsWith("../") ? undefined : spec
}
const loadToml = () => {
  const url = resolveRewritten(() => { /* from "smol-toml" */ return 0 })
  return url ? import(url) : import("smol-toml")
}
const loadShadow = () => {
  const url = resolveRewritten(() => { /* from "../../packages/ai-harnesses/src/codex-shadow.ts" */ return 0 })
  return url ? import(url) : import("../../packages/ai-harnesses/src/codex-shadow.ts")
}

/** The Codex shadow account this computer is fixed to in `selection.json`, or nothing for Auto. */
export function pinnedCodex(dir) {
  const file = join(dir, "selection.json")
  let alias
  try {
    alias = JSON.parse(readFileSync(file, "utf8"))?.codex
  } catch (error) {
    if (error.code && error.code !== "ENOENT")
      console.error(`Could not read ${file}, so Codex ignores any account chosen there and uses its default. Check the file's permissions.`)
    return
  }
  return typeof alias === "string" && alias !== "auto" && aliasPattern.test(alias) ? alias : undefined
}

export function codexEnvironment(shadow, env) {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (/^(OPENAI_BASE_URL|TELEPROXY_|EVERYPLACE_(POOL|TELEPROXY)_)/.test(key)) delete clean[key]
  }
  return { ...clean, CODEX_HOME: shadow }
}

function hasConfigOverride(args, key) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") break
    if ((arg === "-c" || arg === "--config") && args[i + 1]?.startsWith(key + "=")) return true
    if (arg.startsWith(`--config=${key}=`)) return true
  }
  return false
}

/** The profiles a launch may use: the one on the command line, or the shared config's default. */
async function profiles(home, args) {
  const named = []
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break
    if (arg === "-p" || arg === "--profile") named.push(args[i + 1])
    else if (arg.startsWith("--profile=")) named.push(arg.slice(10))
  }
  let top
  try {
    const config = readFileSync(join(home, "config.toml"), "utf8")
    if (PROFILE_KEY.test(config) || /\\[uUx]/.test(config)) {
      const { parse } = await loadToml()
      top = parse(config, { integersAsBigInt: "asNeeded" }).profile
    }
  } catch {}
  return [...new Set([...named, top].filter(name => typeof name === "string" && /^[\w-]+$/.test(name)))]
}

/** @returns {never} */
function execCodex(args, env) {
  if (!process.execve) throw new Error("Use Node.js 24 on Linux or macOS")
  return process.execve("/usr/bin/env", ["env", "codex", ...args], env)
}

export async function runPoolCodex(dir, args, env) {
  const pinned = pinnedCodex(dir)
  if (!pinned) return execCodex(args, env)
  const shadow = join(dir, "codex", pinned)
  const auth = lstatSync(join(shadow, "auth.json"), { throwIfNoEntry: false })
  if (!auth)
    throw new Error(`This computer is set to Codex account ${pinned}, which isn't signed in here. Run everyplace accounts use codex auto, or sign ${pinned} in again.`)
  if (!auth.isFile() || auth.nlink > 1) throw new Error("Codex shadow auth.json must be a private file")
  const base = env.HOME || homedir()
  const configured = env.CODEX_HOME ? resolve(env.CODEX_HOME) : ""
  const shared = configured && dirname(configured) !== resolve(dir, "codex") ? configured : join(base, ".codex")
  const { codexMarketplaceArg, linkSharedHome } = await loadShadow()
  await linkSharedHome(shared, shadow)
  const launch = [...args]
  launch.unshift("-c", 'cli_auth_credentials_store="file"')
  if (!hasConfigOverride(args, "model_provider")) {
    for (const name of await profiles(shared, args)) launch.unshift("-c", `profiles.${name}.model_provider="openai"`)
    // The shared config can redirect even the built-in provider to Teleproxy.
    if (!hasConfigOverride(args, "openai_base_url")) launch.unshift("-c", 'openai_base_url="https://chatgpt.com/backend-api/codex"')
    launch.unshift("-c", 'model_provider="openai"')
  }
  launch.unshift("-c", codexMarketplaceArg(shadow))
  return execCodex(launch, codexEnvironment(shadow, env))
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)) {
  try {
    await runPoolCodex(dirname(import.meta.dirname), process.argv.slice(2), process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
