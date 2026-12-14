import { readFileSync } from "node:fs"
import { join } from "node:path"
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
  const unquote = (text) => text.replace(/["']/g, "")
  let section = ""
  let provider = "openai"
  let openaiBaseUrl
  const urls = new Map()
  for (const line of toml.split("\n")) {
    const header = line.match(/^\s*\[([^\]]+)\]/)
    if (header) {
      section = unquote(header[1].trim())
      continue
    }
    const pair = line.match(/^\s*([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/)
    if (!pair) continue
    const value = pair[2] ?? pair[3]
    if (section === "" && pair[1] === "model_provider") provider = value
    else if (section === "" && pair[1] === "openai_base_url") openaiBaseUrl = value
    else if (section.startsWith("model_providers.") && pair[1] === "base_url") urls.set(section.slice("model_providers.".length), value)
  }
  return provider === "openai" ? openaiBaseUrl : urls.get(provider)
}

/** Skill counts per agent folder and model routing categories, sent with each sync. */
export function machineSetup(store, home, env) {
  const claudeHome = locations("claude", home, env).home
  const codex = locations("codex", home, env)
  const skills = Object.fromEntries(skillCounts(store, home, { installedOnly: true, claudeHome, codexSkillDirs: codex.skills.also }).map(({ agent, mine, elsewhere }) => [agent, { everyplace: mine, elsewhere }]))
  return {
    skills,
    routing: {
      claude: routeOf(claudeBaseUrl(join(claudeHome, "settings.json"), env)),
      codex: routeOf(codexBaseUrl(readText(codex.mcp.files[0]))),
    },
  }
}
