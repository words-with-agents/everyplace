import { readFileSync } from "node:fs"
import { join } from "node:path"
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

function claudeBaseUrl(home, env) {
  try {
    const url = JSON.parse(readText(join(home, ".claude", "settings.json"))).env?.ANTHROPIC_BASE_URL
    if (url) return url
  } catch {}
  return env.ANTHROPIC_BASE_URL
}

/** Reads only `model_provider` and that provider's `base_url` from Codex's config.toml. */
export function codexBaseUrl(toml) {
  const unquote = (text) => text.replace(/["']/g, "")
  let section = ""
  let provider
  const urls = {}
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
    else if (section.startsWith("model_providers.") && pair[1] === "base_url") urls[section.slice("model_providers.".length)] = value
  }
  return provider && urls[provider]
}

/** Skill counts per agent folder and model routing categories, sent with each sync. */
export function machineSetup(store, home, env) {
  const skills = Object.fromEntries(skillCounts(store, home).map(({ agent, mine, elsewhere }) => [agent, { everyplace: mine, elsewhere }]))
  return {
    skills,
    routing: {
      claude: routeOf(claudeBaseUrl(home, env)),
      codex: routeOf(codexBaseUrl(readText(join(home, ".codex", "config.toml")))),
    },
  }
}
