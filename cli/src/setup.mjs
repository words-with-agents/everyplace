import { existsSync, lstatSync, readdirSync, statSync, readFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { readToml } from "skillrc/io"
import { locations } from "./agent-files.mjs"
import { skillCounts } from "./apply.mjs"
import { manifestFile } from "./files.mjs"

const TELEPROXY_PORT = "8318"
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/
const RACY_MS = 20
const MAX_CACHE_ENTRIES = 64
const claudeUrlCache = new Map()
const codexUrlCache = new Map()

const realNow = () => performance.timeOrigin + performance.now()

function fileStamp(file) {
  const entry = statSync(file, { bigint: true, throwIfNoEntry: false })
  if (!entry) return { stamp: "missing", settled: true }
  const now = realNow()
  const settled = now - Number(entry.mtimeNs) / 1e6 > RACY_MS && now - Number(entry.ctimeNs) / 1e6 > RACY_MS
  return {
    stamp: `${entry.dev}:${entry.ino}:${entry.mode}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`,
    settled,
  }
}

/** Where an agent sends model requests, as a category only. The URL never leaves this computer. */
export function routeOf(url) {
  if (!url) return "default"
  if (!URL.canParse(url)) return "remote-proxy"
  const { hostname, port } = new URL(url)
  if (!LOOPBACK.test(hostname)) return "remote-proxy"
  return port === TELEPROXY_PORT ? "teleproxy" : "local-proxy"
}

const readText = (file) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

function cachedUrl(cache, file, parse) {
  const { stamp, settled } = fileStamp(file)
  if (stamp === "missing") return undefined
  const hit = cache.get(file)
  if (hit && hit.stamp === stamp) return hit.value
  const value = parse(readText(file))
  if (settled) {
    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear()
    cache.set(file, { stamp, value })
  } else {
    cache.delete(file)
  }
  return value
}

function claudeBaseUrl(file, env) {
  const url = cachedUrl(claudeUrlCache, file, text => {
    try {
      return JSON.parse(text).env?.ANTHROPIC_BASE_URL || undefined
    } catch {
      return undefined
    }
  })
  return url || env.ANTHROPIC_BASE_URL
}

/** Reads the selected provider and its base URL override from Codex's config.toml. */
export function codexBaseUrl(toml) {
  try {
    return codexRoutes(readToml(toml)).base
  } catch {
    return undefined
  }
}

function codexBaseUrlFromFile(file) {
  return cachedUrl(codexUrlCache, file, codexBaseUrl)
}

export function codexRoutes(config) {
  const profile = config.profile && config.profiles?.[config.profile]
  const provider = profile?.model_provider ?? config.model_provider ?? "openai"
  const selected = config.model_providers?.[provider]
  return {
    base: provider === "openai" ? config.openai_base_url : selected?.base_url,
    custom: provider !== "openai",
    catalog: selected?.model_catalog_url,
  }
}

export function installedSkills(store, home, claudeHome, codex) {
  return Object.fromEntries(skillCounts(store, home, { installedOnly: true, claudeHome, codexSkillDirs: codex.skills.also }).map(({ agent, mine, elsewhere }) => [agent, { everyplace: mine, elsewhere }]))
}

/** Combined racy-safe stamp across the manifest and top-level skill root directories. */
export function skillRootsStamp(store, home, env) {
  const claudeHome = locations("claude", home, env).home
  const codex = locations("codex", home, env)
  const paths = [
    manifestFile(store),
    join(claudeHome, "skills"),
    join(home, ".agents", "skills"),
    ...codex.skills.also,
    join(home, ".gemini"),
    join(home, ".gemini", "config", "skills"),
  ]
  const stamps = paths.map(fileStamp)
  return {
    stamp: stamps.map(entry => entry.stamp).join("|"),
    settled: stamps.every(entry => entry.settled),
  }
}

/** The Teleproxy account folder on this computer: the one the environment names, or the default place. */
export const claudePool = (home, env) => env.TELEPROXY_POOL_DIR || join(home, ".local", "share", "everyplace", "accounts")

/** Aliases of the Claude accounts signed in to the pool, or nothing when this computer has no Claude pool. */
export function poolAccounts(poolDir) {
  const dir = join(poolDir, "claude")
  if (!existsSync(dir)) return
  return readdirSync(dir).filter(alias => /^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias) && existsSync(join(dir, alias, "launch.mjs"))).sort().slice(0, 50)
}

/** Aliases of the manual Codex shadow-home accounts signed in on this computer. */
export function codexPoolAccounts(poolDir) {
  const dir = join(poolDir, "codex")
  if (!existsSync(dir)) return
  const accounts = readdirSync(dir).filter(alias => {
    if (alias === "auto" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(alias)) return false
    const auth = lstatSync(join(dir, alias, "auth.json"), { throwIfNoEntry: false })
    return Boolean(auth?.isFile() && auth.nlink === 1)
  }).sort().slice(0, 50)
  return accounts.length ? accounts : undefined
}

function activeQuotaWindow(window, now) {
  if (window && Number.isFinite(window.left) && window.left >= 0 && window.left <= 100
    && Number.isSafeInteger(window.renews) && window.renews > now) {
    return { left: window.left, renews: window.renews }
  }
}

/** Local status-line quota snapshots per Claude account, read without the Teleproxy service. */
export function poolQuotas(poolDir, aliases = poolAccounts(poolDir), now = Date.now()) {
  if (!aliases?.length) return
  const quotas = []
  for (const alias of aliases) {
    if (alias === "auto") continue
    const file = join(poolDir, "claude", alias, "everyplace-quota.json")
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
    try {
      const { checked, session, week } = JSON.parse(readFileSync(file, "utf8"))
      if (!Number.isSafeInteger(checked) || checked <= 0 || checked > now) continue
      const activeSession = activeQuotaWindow(session, now)
      const activeWeek = activeQuotaWindow(week, now)
      if (activeSession || activeWeek) {
        quotas.push({ alias, ...(activeSession && { session: activeSession }), ...(activeWeek && { week: activeWeek }) })
      }
    } catch {
      // Ignore unreadable or partially written local snapshots.
    }
  }
  return quotas.length ? quotas : undefined
}

/** Whether the Teleproxy service answers on this computer. A fixed account runs without it. */
export function teleproxyService(poolDir) {
  return new Promise(resolve => {
    const socket = connect(join(poolDir, "control.sock"))
    const done = answered => {
      socket.destroy()
      resolve(answered)
    }
    socket.setTimeout(500, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}

/** Skill counts per agent folder and model routing categories, sent with each sync. */
export function machineSetup(store, home, env, cachedSkills) {
  const claudeHome = locations("claude", home, env).home
  const codex = locations("codex", home, env)
  const pool = claudePool(home, env)
  const claudeAccounts = poolAccounts(pool)
  const claudeQuotas = poolQuotas(pool, claudeAccounts)
  const codexAccounts = codexPoolAccounts(pool)
  return {
    ...(claudeAccounts && { claudeAccounts }),
    ...(claudeQuotas && { claudeQuotas }),
    ...(codexAccounts && { codexAccounts }),
    skills: cachedSkills ?? installedSkills(store, home, claudeHome, codex),
    routing: {
      claude: routeOf(claudeBaseUrl(join(claudeHome, "settings.json"), env)),
      codex: routeOf(codexBaseUrlFromFile(codex.mcp.files[0])),
    },
  }
}
