import { readFileSync } from "node:fs"
import { join } from "node:path"
import { readToml } from "skillrc/io"
import { locations } from "./agent-files.mjs"
import { skillCounts } from "./apply.mjs"

const TELEPROXY_PORT = "8318"
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/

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

function claudeBaseUrl(file, env) {
  try {
    const url = JSON.parse(readText(file)).env?.ANTHROPIC_BASE_URL
    if (url) return url
  } catch {}
  return env.ANTHROPIC_BASE_URL
}

/** Reads the selected provider and its base URL override from Codex's config.toml. */
export function codexBaseUrl(toml) {
  try {
    return codexRoutes(readToml(toml)).base
  } catch {
    return undefined
  }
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

/** Skill counts per agent folder and model routing categories, sent with each sync. */
export function machineSetup(store, home, env) {
  const claudeHome = locations("claude", home, env).home
  const codex = locations("codex", home, env)
  return {
    skills: installedSkills(store, home, claudeHome, codex),
    routing: {
      claude: routeOf(claudeBaseUrl(join(claudeHome, "settings.json"), env)),
      codex: routeOf(codexBaseUrl(readText(codex.mcp.files[0]))),
    },
  }
}
